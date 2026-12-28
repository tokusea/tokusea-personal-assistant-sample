/**
 * Slack のスレッド1つに Claude Code のセッション1つ。
 *
 * メッセージ1件ごとに `claude -p` を1回動かす（新しいスレッドは --session-id、続きは --resume）。
 * 最後の返答をスレッドに投稿する。場所はリポジトリのルートで、workspaces.json にあるチャンネルはその dir。
 * スレッド同士は並行、同じスレッドの中は1件ずつ。ターンが終わったら Chrome のロック（サイトごと）を離す。
 * 利用上限で止まったターンは、空いている別のアカウント（accounts.ts）ですぐ続ける。どれも空いていなければ、リセットのあとに同じセッションで自動で続ける（.run/resume.json。bridge を再起動しても残る）。
 * Slack は知らない：始める側（slack/inbound.ts、triggers/）が send() を呼び、返答は hooks.post（setPoster で差し替えたキーはそちら）で出す。
 */

import { type ChildProcess, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { BRIDGE_DIR, ROOT_DIR, RUN_DIR, readJson, THREADS_FILE, workspaceFor } from '../config.ts'
import { ACCOUNTS, type Account, accountEnv, linkedAccount, noteLimit, pickAccount } from './accounts.ts'
import { CHROME_HOOK_TIMEOUT_S, releaseChrome } from './chrome.ts'
import { parseKey } from './thread-key.ts'
import { type LimitInfo, recordLimit, recordTurn, resetText, windowLabel, windowsOf } from './usage.ts'

const KEEP_DAYS = 365 // .claude/settings.json の cleanupPeriodDays と揃える

// ---------------------------------------------------------------------------
// スレッドとセッションの対応表
// ---------------------------------------------------------------------------

// cwd：workspaces.json のチャンネルのスレッドだけ。--resume で同じ場所を使うため、スレッドの間は変えない
// scheduled：定期実行のスレッド（親の投稿のスタンプを、印で終わったターンで付け替える）
// account：最後に動かした Claude のアカウント（accounts.json の name）
type ThreadEntry = {
  session_id: string
  started: boolean
  updated: string
  cwd?: string
  scheduled?: boolean
  account?: string
}
const threads: Record<string, ThreadEntry> = readJson(THREADS_FILE, {})
{
  const cutoff = Date.now() - KEEP_DAYS * 86400_000
  for (const [k, v] of Object.entries(threads)) if (Date.parse(v.updated) < cutoff) delete threads[k]
}
const saveThreads = () => writeFileSync(THREADS_FILE, JSON.stringify(threads, null, 2))

export const isKnownThread = (key: string) => key in threads
export const isScheduled = (key: string) => !!threads[key]?.scheduled
/** 定期実行のスレッドとして覚える（send の前に呼ぶ） */
export function markScheduled(key: string) {
  ensureThread(key)
  threads[key]!.scheduled = true
  saveThreads()
}
/** スレッドのキーを付け替える（チャンネルに直接投稿した定期実行：仮のキーで動かし、投稿の ts が決まったら移す） */
export function moveThread(from: string, to: string) {
  moveResume(from, to)
  if (!threads[from]) return
  threads[to] = threads[from]!
  delete threads[from]
  saveThreads()
}
/** 仮のキーのまま投稿しなかったスレッドを消す */
export function forgetThread(key: string) {
  posters.delete(key)
  cancelResume(key)
  if (!threads[key]) return
  delete threads[key]
  saveThreads()
}
function ensureThread(key: string) {
  if (threads[key]) return
  const ws = workspaceFor(parseKey(key).chat_id)
  threads[key] = { session_id: randomUUID(), started: false, updated: new Date().toISOString(), cwd: ws?.dir }
  saveThreads()
}

// ---------------------------------------------------------------------------
// 実行
// ---------------------------------------------------------------------------

export type SessionHooks = {
  post: (key: string, text: string) => Promise<void>
  bridgeUrl: string
  bridgeToken: string
}

const queues = new Map<string, Promise<void>>() // スレッド → 実行待ちの列の最後
const running = new Map<string, ChildProcess>() // スレッド → 動いている `claude -p`
const generation = new Map<string, number>() // stop() で増やす。古い世代で並んだ分は飛ばす
const waiting = new Map<string, number>() // スレッド → まだ始まっていない件数
const stopped = new Set<string>() // stop() で止めたスレッド（返答は投稿しない）
let hooks: SessionHooks
const posters = new Map<string, (text: string) => Promise<void>>() // 返答の出し方をスレッドごとに差し替える（setPoster）
/** このキーの返答を、スレッドへの投稿の代わりに fn で出す（返答なしの回は呼ばない） */
export function setPoster(key: string, fn: (text: string) => Promise<void>) {
  posters.set(key, fn)
}
const post = (key: string, text: string) => (posters.get(key) ?? (t => hooks.post(key, t)))(text)
const MCP_CONFIG = join(RUN_DIR, 'worker-mcp.json')
const WORKSPACE_SETTINGS = join(RUN_DIR, 'workspace-settings.json')

export function initSessions(h: SessionHooks) {
  hooks = h
  mkdirSync(RUN_DIR, { recursive: true })
  writeFileSync(
    MCP_CONFIG,
    JSON.stringify({
      mcpServers: { slack: { command: process.execPath, args: ['run', join(BRIDGE_DIR, 'tools', 'worker-mcp.ts')] } },
    }),
  )
  writeFileSync(WORKSPACE_SETTINGS, JSON.stringify(workspaceSettings()))
  setInterval(resumeDue, 60_000)
  resumeDue()
}

// ---------------------------------------------------------------------------
// 利用上限のリセット後の自動再開
// ---------------------------------------------------------------------------

const RESUME_FILE = join(RUN_DIR, 'resume.json')
const RESUME_DELAY_MS = 2 * 60_000 // リセットちょうどだと弾かれることがあるので少し待つ
const RESUME_MAX = 3 // 続けて上限に当たったら、ここで諦める
const RESUME_TEXT =
  '（利用上限のリセットを待って、bridge が自動で再開しました）上限で止まったところから続けてください。止まる前の依頼がもう終わっていれば、その旨を短く返してください。'
const SWITCH_TEXT =
  '（利用上限に当たったので、bridge が別の Claude アカウントに切り替えて自動で続けました）上限で止まったところから続けてください。止まる前の依頼がもう終わっていれば、その旨を短く返してください。'
const HANDOFF_TEXT =
  '（連携の使える Claude アカウントに、bridge が切り替えて自動で続けました）Gmail・カレンダー・ドライブなどの連携が使えます。直前の依頼を、止まったところから続けてください。'
type Resume = { at: number; resetsAt: number; tries: number }
const loadResumes = () => readJson<Record<string, Resume>>(RESUME_FILE, {})
const saveResumes = (r: Record<string, Resume>) => writeFileSync(RESUME_FILE, JSON.stringify(r, null, 2))

/** 上限に当たったターンのイベントから、止まっている枠とリセット時刻（いちばん遅いもの）を取る */
function rejectedWindow(info: LimitInfo): { name: string; resetsAt?: number } | undefined {
  let hit: { name: string; resetsAt?: number } | undefined
  for (const [name, w] of Object.entries(windowsOf(info))) {
    if (w.status !== 'rejected') continue
    if (!hit || (w.resetsAt ?? 0) > (hit.resetsAt ?? 0)) hit = { name, resetsAt: w.resetsAt }
  }
  if (!hit && info.status === 'rejected') hit = { name: info.rateLimitType ?? '利用上限', resetsAt: info.resetsAt }
  return hit
}

/** 再開を予約する。予約できたら回数を返す（上限の回数を超えた・リセット時刻が分からないときは undefined） */
function scheduleResume(key: string, resetsAt: number | undefined, tries: number): number | undefined {
  if (!resetsAt || tries > RESUME_MAX) return undefined
  const r = loadResumes()
  r[key] = { at: resetsAt * 1000 + RESUME_DELAY_MS, resetsAt, tries }
  saveResumes(r)
  return tries
}
function cancelResume(key: string) {
  const r = loadResumes()
  if (!r[key]) return
  delete r[key]
  saveResumes(r)
}
function moveResume(from: string, to: string) {
  const r = loadResumes()
  if (!r[from]) return
  r[to] = r[from]!
  delete r[from]
  saveResumes(r)
}
const resumeTries = new Map<string, number>() // 自動再開で動かしているターンの回数（続けて当たったら数える）
function resumeDue() {
  const r = loadResumes()
  const now = Date.now()
  const due = Object.entries(r).filter(([, v]) => v.at <= now)
  if (!due.length) return
  for (const [key] of due) delete r[key]
  saveResumes(r)
  for (const [key, v] of due) {
    if (!threads[key]) continue
    console.error(`[sessions] resume ${key} after limit reset (try ${v.tries})`)
    resumeTries.set(key, v.tries)
    send(key, RESUME_TEXT, undefined, true)
  }
}

/** スレッドのセッションでメッセージを動かす。前の件が動いていれば 'queued'。onEnd：その件の結果（取り消されたときも呼ぶ） */
export function send(key: string, text: string, onEnd?: (r: TurnResult) => void, resume = false): 'started' | 'queued' {
  ensureThread(key)
  // 新しい依頼が来たら、予約していた自動再開はやめる（その依頼が上限に当たれば、また予約される）
  if (!resume) {
    cancelResume(key)
    resumeTries.delete(key)
  }
  const gen = generation.get(key) ?? 0
  waiting.set(key, (waiting.get(key) ?? 0) + 1)
  const prev = queues.get(key)
  const job = (prev ?? Promise.resolve())
    .then(() => {
      waiting.set(key, Math.max(0, (waiting.get(key) ?? 1) - 1))
      if ((generation.get(key) ?? 0) !== gen) return { status: 'dropped' } as TurnResult // stop() で取り消された
      return runOnce(key, text)
    })
    .catch((e): TurnResult => {
      console.error('[sessions] job failed', e)
      return { status: 'failed' }
    })
    .then(r => {
      try {
        onEnd?.(r)
      } catch (e) {
        console.error('[sessions] onEnd failed', e)
      }
    })
  queues.set(key, job)
  job.finally(() => {
    if (queues.get(key) === job) {
      queues.delete(key)
      waiting.delete(key)
    }
  })
  return prev ? 'queued' : 'started'
}

/** 動いているターンを止め、待っている分を捨てる。セッションは残り、次のメッセージで再開する */
export function stop(key: string): { running: boolean; dropped: number } {
  const dropped = waiting.get(key) ?? 0
  generation.set(key, (generation.get(key) ?? 0) + 1)
  const p = running.get(key)
  if (p && p.exitCode === null) {
    stopped.add(key)
    p.kill('SIGTERM')
    setTimeout(() => {
      if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL')
    }, 10_000)
  }
  console.error(`[sessions] stop ${key}: running=${!!p} dropped=${dropped}`)
  return { running: !!p, dropped }
}

/** スレッドに動いている件も待っている件もなくなったら解決する */
export function whenIdle(key: string): Promise<void> {
  return queues.get(key) ?? Promise.resolve()
}

function sessionEnv(key: string, account: Account): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) {
    // Slack のトークンと、外側の Claude Code の印は渡さない
    if (k === 'CLAUDECODE' || k.startsWith('CLAUDE_CODE_') || k === 'CLAUDE_PID' || k.startsWith('SLACK_')) continue
    env[k] = v
  }
  env.BRIDGE_URL = hooks.bridgeUrl
  env.BRIDGE_TOKEN = hooks.bridgeToken
  env.THREAD_KEY = key
  return accountEnv(account, env)
}

const noConnectorsRule = () =>
  `このセッションは今、claude.ai の連携（Gmail・カレンダー・ドライブ・スプレッドシートなど、名前が mcp__claude_ai_ で始まるツール）のない Claude アカウントで動いている。依頼にそれが要ると分かったら、Chrome などほかの手段で代わりをせず、使えないと説明もせず、すぐ返答を \`${HANDOFF_MARK}\` の一行だけにして終える（bridge が連携のあるアカウントに切り替え、同じ会話の続きから動かす）。要らない依頼は、ふつうに進める`

function systemPrompt(key: string, workspace: boolean, account: Account): string {
  const base = basePrompt(key, workspace)
  return account.connectors ? base : `${base}\n\n${noConnectorsRule()}`
}

function basePrompt(key: string, workspace: boolean): string {
  const { chat_id, thread_ts } = parseKey(key)
  // Slack での決まりは CLAUDE.md にある。ここではスレッドの識別と、結果の印の決まりだけ足す
  const id =
    chat_id === 'line'
      ? `${RESULT_RULE}\n\n${LINE_RULE}${/^[CR]/.test(thread_ts) ? `\n\n${LINE_GROUP_RULE}` : ''}`
      : `${RESULT_RULE}\n\n(Slack thread: chat_id=${chat_id} thread_ts=${thread_ts})`
  if (!workspace) return id
  // workspace にはこのリポジトリの CLAUDE.md が無いので、prompt のファイルで決まりを渡す
  const file = workspaceFor(chat_id)?.prompt
  let rules = ''
  try {
    if (file) rules = readFileSync(file, 'utf8')
  } catch (e) {
    console.error(`[sessions] cannot read workspace prompt ${file}: ${String(e)}`)
  }
  return rules ? `${rules}\n\n${id}` : id
}

/**
 * workspace のセッションの設定：Chrome のロックのフック（workspace の設定には無い）と、
 * このリポジトリとほかのセッションのログを読ませない deny。Bash で回り道されたら防げない。
 */
function workspaceSettings() {
  const hidden = [`/${ROOT_DIR}/**`, '~/.claude/projects/**', '~/.claude-2/projects/**']
  return {
    hooks: {
      PreToolUse: [
        {
          matcher: 'mcp__claude-in-chrome__.*',
          hooks: [
            {
              type: 'command',
              command: `"${process.execPath}" "${join(BRIDGE_DIR, 'tools', 'chrome-lock.ts')}"`,
              timeout: CHROME_HOOK_TIMEOUT_S,
            },
          ],
        },
      ],
    },
    permissions: {
      deny: [
        ...hidden.flatMap(p => [`Read(${p})`, `Edit(${p})`]),
        `Bash(*${ROOT_DIR}*)`,
        'Bash(*.claude/projects*)',
        'Bash(*.claude-2*)',
      ],
    },
  }
}

// 新しいスレッドがいくつ同時に始まっても、pull は1つずつ
let pullChain: Promise<void> = Promise.resolve()

/** 新しいスレッドの前に pull する。失敗してもログだけ残して続ける */
function pull(dir: string): Promise<void> {
  pullChain = pullChain.then(async () => {
    const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' }
    const { code, stdout, stderr } = await run('git', ['pull', '--rebase'], { cwd: dir, env, timeoutMs: 60_000 })
    const out = (stderr || stdout).trim().split('\n').slice(-5).join('\n')
    if (code === 0) console.error(`[sessions] git pull ${dir}: ${stdout.trim().split('\n').pop() ?? 'ok'}`)
    else console.error(`[sessions] git pull failed (exit ${code}); continuing with the current tree\n${out}`)
  })
  return pullChain
}

async function runOnce(key: string, text: string): Promise<TurnResult> {
  try {
    return await runTurn(key, text)
  } finally {
    releaseChrome(key)
  }
}

async function runTurn(key: string, text: string): Promise<TurnResult> {
  const entry = threads[key]!
  const cwd = entry.cwd ?? ROOT_DIR
  if (!entry.started) await pull(cwd)
  // どれも上限なら今のアカウントで動かし、上限の返事を受けて再開を予約する
  const account =
    pickAccount(entry.account ?? (entry.started ? ACCOUNTS[0]!.name : undefined)) ??
    ACCOUNTS.find(a => a.name === entry.account) ??
    ACCOUNTS[0]!
  entry.account = account.name

  const args = [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--mcp-config',
    MCP_CONFIG,
    '--permission-mode',
    'auto',
    '--permission-prompt-tool',
    'mcp__slack__approve',
    '--append-system-prompt',
    systemPrompt(key, !!entry.cwd, account),
    ...(entry.cwd ? ['--settings', WORKSPACE_SETTINGS] : []),
    ...(entry.started ? ['--resume', entry.session_id] : ['--session-id', entry.session_id]),
    '--chrome',
    // 起き直しの予約はプロセスを開けたままにし、あとのターンの result で返答を上書きしてしまう（bridge は result ごとに1回だけ投稿する）
    '--disallowedTools',
    'ScheduleWakeup,CronCreate,CronDelete,CronList',
    // 本文は `--` の後ろに置く（`-` で始まる本文がオプションと読まれて落ちたため）
    '--',
    text,
  ]

  console.error(
    `[sessions] run ${key} (${entry.started ? 'resume' : 'new'} ${entry.session_id}) in ${cwd} [${account.name}]`,
  )
  // stream-json のうち、利用上限のイベント（usage.ts）と result だけ使う。
  // 1つのプロセスで result が2回以上出たら（バックグラウンドの作業の通知で続いたときなど）、前の result はその場で投稿し、最後の result をこのあと扱う
  let result: any
  let limitHit: { name: string; resetsAt?: number } | undefined
  let earlier: Promise<void> = Promise.resolve()
  let handoff = false // 連携が要ると返した
  stopped.delete(key)
  const { code, stdout, stderr } = await run('claude', args, {
    cwd,
    env: sessionEnv(key, account),
    onLine: line => {
      let ev: any
      try {
        ev = JSON.parse(line)
      } catch {
        return false
      }
      if (ev?.type === 'rate_limit_event' && ev.rate_limit_info) {
        recordLimit(key, ev.rate_limit_info, account)
        noteLimit(account.name, ev.rate_limit_info)
        limitHit = rejectedWindow(ev.rate_limit_info) ?? limitHit
      } else if (ev?.type === 'result') {
        const prev = result
        result = ev
        if (prev && !prev.is_error && typeof prev.result === 'string') {
          const body = prev.result.trim()
          const last = lastLine(body)
          if (last === HANDOFF_MARK) {
            handoff = true
            return true
          }
          const text = last === FAIL_MARK ? body.split('\n').slice(0, -1).join('\n') : body
          // 止めたターンの分と、日本語のない独り言（裏の作業を待つあいだの "Waiting." など）は投稿しない
          if (text.trim() && !isNoReply(text) && !stopped.has(key) && JAPANESE_RE.test(text))
            earlier = earlier
              .then(() => (stopped.has(key) ? undefined : post(key, text)))
              .catch(e => console.error(`[sessions] post failed: ${e}`))
        }
      }
      return true
    },
    onSpawn: p => running.set(key, p),
  }).finally(() => running.delete(key))
  await earlier
  if (result) recordTurn(key, result, account.name)

  // セッションのログができてから --resume に切り替える（止めたターンは result なしでログだけ残ることがある）
  if (result?.session_id || sessionFileExists(cwd, entry.session_id)) entry.started = true
  entry.updated = new Date().toISOString()
  saveThreads()

  // 失敗の印（FAIL_MARK）は外して投稿する。印・エラー・返答なしは失敗、それ以外は完了
  let failed = !result || result.is_error || typeof result.result !== 'string'
  if (!failed && lastLine(result.result) === FAIL_MARK) {
    failed = true
    result.result = result.result.trim().split('\n').slice(0, -1).join('\n')
  }
  if (!failed && !result.result.trim()) failed = true
  if (stopped.delete(key)) return { status: 'stopped' } // 止めたことは stop() の側で伝えている

  // 利用上限で止まった：返答の代わりに知らせ、リセットのあとに自動で続ける
  if (limitHit && (failed || !result)) {
    // 当たったアカウントは noteLimit で候補から外れているので、残りがあればすぐ続ける（なくなれば下へ抜ける）
    const next = pickAccount()
    if (next && next.name !== account.name) {
      console.error(`[sessions] ${key}: ${account.name} hit the limit, continuing on ${next.name}`)
      return runTurn(key, entry.started ? SWITCH_TEXT : text)
    }
    const tries = scheduleResume(key, limitHit.resetsAt, (resumeTries.get(key) ?? 0) + 1)
    resumeTries.delete(key)
    const label = `${windowLabel(limitHit.name)}の利用上限`
    await post(
      key,
      tries
        ? `🛑 ${label}に達して止まりました。リセット（${resetText(limitHit.resetsAt)}）のあと、自動でここから続けます`
        : `🛑 ${label}に達して止まりました。${limitHit.resetsAt ? `自動の再開は${RESUME_MAX}回続けて上限に当たったのでやめました` : 'リセット時刻が分からないので自動では再開しません'}。リセットのあと、このスレッドに「続けて」と書いてください`,
    )
    return { status: 'failed' }
  }

  // 連携のないアカウントで、連携が要ると分かった：返答は出さず、連携のあるアカウントで続ける（上限ならリセットを待つ）
  if (!failed && lastLine(result.result) === HANDOFF_MARK) handoff = true
  const linked = handoff && !account.connectors ? linkedAccount() : undefined
  if (linked) {
    entry.account = linked.account.name
    saveThreads()
    if (!linked.waitUntil) {
      console.error(`[sessions] ${key}: needs connectors, continuing on ${linked.account.name}`)
      return runTurn(key, HANDOFF_TEXT)
    }
    const resetsAt = linked.waitUntil / 1000
    const tries = scheduleResume(key, resetsAt, (resumeTries.get(key) ?? 0) + 1)
    resumeTries.delete(key)
    const why = `🛑 Gmail やカレンダーなどの連携が要りますが、使えるアカウント（${linked.account.label}）が利用上限です。`
    await post(
      key,
      why +
        (tries
          ? `リセット（${resetText(resetsAt)}）のあと、自動でここから続けます`
          : `リセット（${resetText(resetsAt)}）のあと、このスレッドに「続けて」と書いてください`),
    )
    return { status: 'failed' }
  }
  resumeTries.delete(key)

  if (!result?.is_error && typeof result?.result === 'string' && isNoReply(result.result)) {
    console.error(`[sessions] ${key}: no reply (addressed to someone else)`)
    return { status: 'silent' }
  }
  if (result && typeof result.result === 'string' && result.result.trim()) {
    const prefix = result.is_error ? '⚠️ セッションがエラーで終わりました:\n' : ''
    await post(key, prefix + result.result)
  } else {
    const tail = (stderr || stdout).trim().split('\n').slice(-15).join('\n')
    await post(
      key,
      `⚠️ セッションが返答なしで終わりました（exit ${code}）\n\`\`\`${tail.slice(-2500) || '(出力なし)'}\`\`\``,
    )
  }
  return { status: failed ? 'failed' : 'ok' }
}

/** 他の人宛てのメッセージへの返答（CLAUDE.md）。返答全体か最後の行がこれなら投稿しない */
export const NO_REPLY = '（返信なし）'
const JAPANESE_RE = /[\u3040-\u30ff\u4e00-\u9fff]/
const lastLine = (text: string) => text.trim().split('\n').pop()!.trim()
const isNoReply = (text: string) => lastLine(text) === NO_REPLY

/** 失敗の印。最後の行がこれなら外して投稿し、失敗とみなす（RESULT_RULE でどのセッションにも頼む） */
export const FAIL_MARK = '（失敗）'
/** 連携が要る印（NO_CONNECTORS_RULE）。返答は投稿せず、連携のあるアカウントで続ける */
const HANDOFF_MARK = '（連携が要る）'
const RESULT_RULE = `頼まれたことをエラー・ログイン切れ・権限がないなどで進められなかったときは、返答の最後の行に \`${FAIL_MARK}\` とだけ書く（bridge が外し、依頼の投稿のスタンプを ❌ にする。それ以外は ✅ になる。確認待ちで止めたとき・送る相手がいなかったときは書かない）\n\n裏の作業（サブエージェント・バックグラウンドのコマンド）の通知で続きが始まり、ユーザーに伝えることがまだないときは、返答を \`${NO_REPLY}\` の一行にする（途中の結果も、そのたびにスレッドに投稿される）`
/** LINE のグループ・複数人トーク。ほかの人も読む */
const LINE_GROUP_RULE =
  'このトークは LINE のグループ（複数人）で、オーナー以外の人も返答を読む。動くのは、オーナー（グループによってはメンバーの誰か）がこのアカウントをメンションしたときだけ。オーナー以外からの依頼は、そのグループの話題（旅行の計画など）の範囲で答え、オーナーの仕事や private・memory の中身は出さない。グループの投稿は全員分（写真も）記録していて、前回からの投稿は本文の [LINE グループの記録] に付く。それより前の話は、そこに書いてある記録のファイルを読む。社外秘・個人情報・社内の人の評価は、グループに出してよいとオーナーが言ったときだけ書く'

/** LINE のトークから来たセッション（line/app.ts）。CLAUDE.md の Slack 向けの決まりのうち、ここだけ違う */
const LINE_RULE =
  'このセッションは Slack ではなく、オーナーの LINE 公式アカウントのトークから来ている。最後の返答はそのまま LINE に送られる。LINE はスマホで読むので、Slack 以上に短く書き、mrkdwn の記号（` や <url|text>）は使わずプレーンテキストにする。mcp__slack__reply は LINE に届く（途中経過）。mcp__slack__send_file も LINE に届く（jpg・png は画像として、ほかは7日間有効のリンクで）。写真やファイルが届くと、保存した場所が本文に付く。mcp__slack__ask_bot は使えない。ツールの許可ボタンは出せない（許可が要る操作は断られる）。LINE の別のトーク（1対1とグループ）は別のセッション。前の話が見当たらないときは、bridge/threads.json のキーが line: で始まるセッションの会話ログを、bridge/tools/README.md の手順で読んでから答える'
/** 1件の結果。ok 完了（確認待ちで止めたものも含む）・failed 失敗・stopped 止めた・dropped 取り消した・silent 他の人宛てで返さなかった */
export type TurnResult = { status: 'ok' | 'failed' | 'stopped' | 'dropped' | 'silent' }

/** セッションのログは ~/.claude/projects/<cwd の / と . を - にしたもの>/<id>.jsonl */
function sessionFileExists(cwd: string, id: string): boolean {
  return existsSync(join(homedir(), '.claude', 'projects', cwd.replace(/[/.]/g, '-'), `${id}.jsonl`))
}

type RunOptions = {
  cwd: string
  env: NodeJS.ProcessEnv
  timeoutMs?: number
  /** stdout を1行ずつ渡す。false を返した行（JSON でないエラー文など）だけ stdout に残す */
  onLine?: (line: string) => boolean
  onSpawn?: (p: ChildProcess) => void
}

function run(cmd: string, args: string[], o: RunOptions) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>(res => {
    const p = spawn(cmd, args, { cwd: o.cwd, env: o.env, stdio: ['ignore', 'pipe', 'pipe'], timeout: o.timeoutMs })
    o.onSpawn?.(p)
    let stdout = ''
    let stderr = ''
    let partial = ''
    const onLine = o.onLine
    if (onLine) p.stdout.setEncoding('utf8') // チャンクの境目で文字が割れないように
    const take = (line: string) => {
      if (line.trim() && !onLine!(line)) stdout += `${line}\n`
    }
    p.stdout.on('data', d => {
      if (!onLine) {
        stdout += d
        return
      }
      const lines = (partial + d).split('\n')
      partial = lines.pop() ?? ''
      for (const l of lines) take(l)
    })
    p.stdout.on('end', () => {
      if (onLine && partial) take(partial)
      partial = ''
    })
    p.stderr.on('data', d => (stderr += d))
    p.on('error', e => res({ code: -1, stdout, stderr: stderr + String(e) }))
    p.on('close', code => res({ code, stdout, stderr }))
  })
}
