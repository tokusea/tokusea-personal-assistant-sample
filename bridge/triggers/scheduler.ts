/**
 * 定期実行。loops/ の loop.yml と、1回だけの予定の loops/oneshot/schedule.json（jobs.ts）を tick ごとに読み直すので、変えるのはコミットだけでよい。
 *
 * - prompt のジョブ：毎日、時間帯（window）の中のランダムな時刻に、新しいスレッドで動かす。1つずつ順番に（前のジョブが Chrome のロック待ちに入ったら次へ進む。queue.ts）
 *   - thread があればそのスレッドの続き、daily が同じものはその日の1つのスレッドを共有する
 *   - top なら親投稿を立てずに仮のキーで動かし、返答があるときだけチャンネルに直接投稿する（その投稿がスレッドになる）
 *     top と daily を両方付けると、その日はじめて返答が出た回の投稿が、その日のスレッドになる
 *     title があれば、その一行を親にして返答はスレッドに出す。head なら返答の1行目を親にして、2行目からをスレッドに出す
 * - command のジョブ：Claude を使わずにルートでコマンドを動かす（投稿は自分でする）。失敗だけ知らせる
 *   - timeout（分、既定 180。0 なら無し）を過ぎたら止めて、失敗として知らせる
 *   - every（分）があれば繰り返す。同時に2つは動かさず、失敗し始めたときだけ知らせる
 * - 日付が変わったら、1回だけの予定（loops/oneshot/schedule.json）から日付の過ぎたものを消す（loops/oneshot/prune.ts。失敗だけ知らせる）
 * - 動けなかった回（bridge が止まっていた、Mac が寝ていた）は、時間帯の中なら遅れて動き、過ぎたら飛ばす
 * - bridge の再起動で途切れた回と、列で待っていた回は、起動したときに1回だけやり直して知らせる（recover）
 *   - prompt のジョブは同じセッションの続きから、command のジョブは最初から。もう一度途切れたら、やり直さずに知らせるだけ
 * - 定期実行のスレッドは、親の投稿のスタンプで状態を見せる：👀 実行中 → ✅ 完了（確認待ちで止めたものも含む）／❌ 失敗
 *   - 人の依頼と同じ決まり（slack/status.ts）。daily は回ごとに付け替え、あとから人が続けたターンでも付け替わる
 */

import { writeFileSync } from 'node:fs'
import { ROOT_DIR, readJson } from '../config.ts'
import {
  forgetThread,
  hasSession,
  markScheduled,
  moveThread,
  send,
  setPoster,
  type TurnResult,
} from '../core/sessions.ts'
import { parseKey, threadKey } from '../core/thread-key.ts'
import { dropUploads, flushUploads, holdUploads, postText, postTop } from '../slack/app.ts'
import { trackTurn } from '../slack/status.ts'
import {
  expand,
  type Job,
  type JobsConfig,
  loadConfig,
  loadJobs,
  RESULTS_FILE,
  type Result,
  STATE_FILE,
} from './jobs.ts'
import { enqueue } from './queue.ts'

const TICK_MS = 30_000
const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

// planned：ジョブ名 → 予定時刻（epoch ms）、done：今日もう動かした（飛ばした）もの、threads：daily → 今日のスレッド、queued：列に入れて、まだ始まっていないもの
type State = {
  date: string
  planned: Record<string, number>
  done: string[]
  threads?: Record<string, string>
  queued?: string[]
}

let state: State = { date: '', planned: {}, done: [], threads: {} }
// every のジョブ：前回の開始時刻、動いているもの、前回失敗したもの
const lastStart: Record<string, number> = {}
const running = new Set<string>()
const failing = new Set<string>()
let lastErrors = ''

const localDate = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`

function at(d: Date, hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number)
  const t = new Date(d)
  t.setHours(h!, m ?? 0, 0, 0)
  return t.getTime()
}

function record(name: string, r: Result) {
  const all = readJson<Record<string, Result>>(RESULTS_FILE, {})
  all[name] = r
  writeFileSync(RESULTS_FILE, JSON.stringify(all, null, 2))
}

const loadState = () => {
  state = readJson(STATE_FILE, state)
}
const saveState = () => writeFileSync(STATE_FILE, JSON.stringify(state, null, 2))

function tick() {
  const conf = loadConfig()
  if (!conf) return
  const { jobs, errors } = loadJobs()
  if (errors.join('\n') !== lastErrors) {
    // 書き間違いは、変わったときに1回だけ知らせる（読めたジョブは動かす）
    lastErrors = errors.join('\n')
    if (lastErrors) postTop(conf.channel, `⚠️ 定期実行の設定に問題があります\n\`\`\`${lastErrors}\`\`\``).catch(() => {})
  }
  const now = new Date()
  const today = localDate(now)
  if (state.date !== today) {
    state = { date: today, planned: {}, done: [], threads: {}, queued: state.queued }
    saveState()
    pruneOneshot(conf).catch(e => console.error('[scheduler] oneshot prune failed', e))
  }

  for (const job of expand(jobs)) {
    if (!runsToday(job, now)) continue
    if (job.every && job.command) {
      tickEvery(conf, job, now)
      continue
    }
    if (!job.window) continue
    if (state.done.includes(job.name)) continue
    const start = at(now, job.window[0])
    const end = at(now, job.window[1])

    if (!(job.name in state.planned)) {
      const from = Math.max(start, now.getTime())
      // 見回りは TICK_MS ごとなので、終わりぎりぎりに置くと次の見回りが時間帯の外になって飛ぶ。余白を取って置く
      const last = Math.max(from, end - TICK_MS * 2)
      if (from >= end) continue // 時間帯がもう終わっている
      state.planned[job.name] = from + Math.floor(Math.random() * (last - from))
      console.error(`[scheduler] ${job.name}: planned at ${new Date(state.planned[job.name]!).toLocaleTimeString()}`)
      saveState()
    }

    const planned = state.planned[job.name]!
    if (planned > now.getTime()) continue
    state.done.push(job.name)
    saveState()
    if (now.getTime() >= end) {
      console.error(`[scheduler] ${job.name}: missed its window, skipped`)
      continue
    }
    if (job.command) {
      runCommand(conf, job).catch(e => console.error(`[scheduler] ${job.name} failed`, e))
      continue
    }
    queueJob(conf, job)
  }
}

/** prompt のジョブを列に入れる。again：再起動で途切れた回のやり直し */
function queueJob(conf: JobsConfig, job: Job, again?: Again) {
  state.queued = [...new Set([...(state.queued ?? []), job.name])]
  saveState()
  enqueue(job.name, async onKey => {
    state.queued = state.queued?.filter(n => n !== job.name)
    saveState()
    await runJob(conf, job, onKey, again)
  })
}

/** key：途切れたセッション（あれば続きから動かす） */
type Again = { key?: string }
const RECOVER_MAX_MS = 24 * 3600_000 // これより前に途切れたものは、もう古いのでやり直さない
const restartText = (prompt = '') =>
  `（bridge の再起動で途切れたので、自動で続けました）まず、どこまで済んだかを記録や送信先で確かめてください。済んだ送信・投稿・マージ・登録は繰り返さず、途切れたところから続けてください。もう全部終わっていれば、本来の返答を返してください。\n\n途切れた依頼：${prompt}`

/** 起動したとき：前の bridge と一緒に途切れた回と、列で待っていた回をやり直して、1つの投稿で知らせる */
function recover(conf: JobsConfig) {
  const now = Date.now()
  const jobs = new Map(expand(loadJobs().jobs).map(j => [j.name, j]))
  const lines: string[] = []
  const waiting = state.queued ?? []
  state.queued = []
  saveState()
  for (const [name, r] of Object.entries(readJson<Record<string, Result>>(RESULTS_FILE, {}))) {
    if (r.end !== undefined) continue
    record(name, { ...r, end: now, ok: false, reason: 'bridge の再起動で中断' })
    const job = jobs.get(name)
    if (now - r.start > RECOVER_MAX_MS || job?.every) continue // every は次の回がすぐ来る
    if (!job || job.enabled === false) lines.push(`${name}：途切れました（いまは予定にないので、やり直しません）`)
    else if (r.again) lines.push(`${name}：やり直しも途切れたので、止めました（要れば名前で頼んでください）`)
    else if (job.command) {
      lines.push(`${name}：最初からやり直します`)
      runCommand(conf, job, true).catch(e => console.error(`[scheduler] ${name} failed`, e))
    } else {
      const key = r.key && hasSession(r.key) ? r.key : undefined
      lines.push(`${name}：${key ? '続きから' : '最初から'}やり直します`)
      queueJob(conf, job, { key })
    }
  }
  for (const name of waiting) {
    const job = jobs.get(name)
    if (!job || job.enabled === false) continue
    lines.push(`${name}：順番を待っていたので、これから動かします`)
    queueJob(conf, job, {})
  }
  if (!lines.length) return
  postTop(
    conf.channel,
    `🔁 bridge の再起動で途切れた定期実行：${lines.length}件\n${lines.map(l => `- ${l}`).join('\n')}`,
  ).catch(e => console.error('[scheduler] recover report failed', e))
}

/** 日付の過ぎた1回だけの予定を消す（コミット・push は prune.ts がする） */
async function pruneOneshot(conf: JobsConfig) {
  const proc = Bun.spawn(['bun', 'loops/oneshot/prune.ts'], { cwd: ROOT_DIR, stdout: 'pipe', stderr: 'pipe' })
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (out.trim()) console.error(`[scheduler] oneshot prune: ${out.trim()}`)
  if (code !== 0)
    await postTop(
      conf.channel,
      `❌ 1回だけの予定の掃除（loops/oneshot/prune.ts）が失敗しました\n\`\`\`${(err || out).trim().slice(-1500)}\`\`\``,
    )
}

function runsToday(job: Job, now: Date) {
  if (job.enabled === false) return false
  if (job.days && !job.days.includes(DAY_NAMES[now.getDay()]!)) return false
  if (job.months && !job.months.includes(now.getMonth() + 1)) return false
  if (job.monthdays && !job.monthdays.includes(now.getDate())) return false
  return !job.dates || job.dates.includes(localDate(now))
}

function tickEvery(conf: JobsConfig, job: Job, now: Date) {
  if (running.has(job.name)) return
  if (job.window && (now.getTime() < at(now, job.window[0]) || now.getTime() >= at(now, job.window[1]))) return
  if (now.getTime() - (lastStart[job.name] ?? 0) < job.every! * 60_000) return
  lastStart[job.name] = now.getTime()
  running.add(job.name)
  runCommand(conf, job)
    .catch(e => console.error(`[scheduler] ${job.name} failed`, e))
    .finally(() => running.delete(job.name))
}

async function runJob(conf: JobsConfig, job: Job, onKey: (key: string) => void, again?: Again) {
  console.error(`[scheduler] ${job.name}: start`)
  const started = Date.now()
  // 途中で bridge が止まっても続きから動かせるよう、始める前にキーを残す
  const begin = (key: string) => record(job.name, { start: started, key, again: !!again })
  const prompt = again?.key ? restartText(job.prompt) : (job.prompt ?? '')
  const todays = job.daily ? state.threads?.[job.daily] : undefined
  const resumeTop = !!again?.key && isTopKey(again.key)
  if (resumeTop || (job.top && !job.thread && !todays && !again?.key)) {
    const channel = job.channel ?? conf.channel
    const tmp = resumeTop ? again!.key! : threadKey(channel, `${TOP_PREFIX}${started}`)
    begin(tmp)
    return runTop(channel, job, prompt, started, tmp, onKey)
  }
  const thread = again?.key ?? job.thread ?? todays
  let key: string
  if (thread) {
    key = thread
  } else {
    const channel = job.channel ?? conf.channel
    const ts = await postTop(channel, `⏰ 定期実行: ${prompt}`)
    key = threadKey(channel, ts)
    if (job.daily) {
      // daily のその日最初の回。スレッドを先に state に残し、後の回はそこへ続ける
      state.threads = { ...state.threads, [job.daily]: key }
      saveState()
    }
  }
  begin(key)
  markScheduled(key)
  onKey(key)
  const onEnd = trackTurn(key, parseKey(key).thread_ts)
  const r = await new Promise<TurnResult>(res =>
    send(key, thread && !again?.key ? `⏰ 予定していた続き: ${prompt}` : prompt, r => {
      onEnd(r)
      res(r)
    }),
  )
  // （返信なし）で終わった回は「やることがなかった」なので完了（スタンプの ✅ と揃える）
  const ok = r.status === 'ok' || r.status === 'silent'
  record(job.name, { start: started, end: Date.now(), ok, reason: ok ? undefined : r.status })
  console.error(`[scheduler] ${job.name}: done`)
}

/** 投稿する前の top のジョブの仮のキー */
const TOP_PREFIX = 'top-'
const isTopKey = (key: string) => parseKey(key).thread_ts.startsWith(TOP_PREFIX)

/** top のジョブ：仮のキーで動かし、返答が出たらチャンネルに直接投稿して、その投稿をスレッドにする */
async function runTop(
  channel: string,
  job: Job,
  text: string,
  started: number,
  tmp: string,
  onKey: (key: string) => void,
) {
  let real: string | undefined
  markScheduled(tmp)
  onKey(tmp)
  holdUploads(tmp)
  setPoster(tmp, async whole => {
    // 「（スレッドへ）」だけの行で区切ると、最初の部分を親に、残りを1つずつスレッドに出す
    const [body = '', ...extra] = whole
      .split(/^（スレッドへ）[ \t]*$/m)
      .map(s => s.trim())
      .filter(Boolean)
    await postFirst(body)
    // send_file で渡されたファイルは、親投稿のすぐあと（「（スレッドへ）」の続きより前）に出す
    await flushUploads(tmp, real!).catch(e =>
      postText(channel, `⚠️ ファイルを上げられませんでした: ${String(e)}`, parseKey(real!).thread_ts),
    )
    for (const part of extra) {
      await postText(channel, part, parseKey(real!).thread_ts)
    }
  })
  const postFirst = async (body: string) => {
    if (real) return postText(channel, body, parseKey(real).thread_ts)
    if (job.title) {
      // 決まった一行を親にして、返答はそのスレッドに出す
      const now = new Date()
      const ts = await postTop(channel, job.title.replaceAll('{date}', `${now.getMonth() + 1}/${now.getDate()}`))
      real = threadKey(channel, ts)
      return postText(channel, body, ts)
    }
    if (job.head) {
      // 1行目を親にして、残りはそのスレッドに出す
      const [first = '', ...more] = body.split('\n')
      const ts = await postTop(channel, first)
      real = threadKey(channel, ts)
      const rest = more.join('\n').trim()
      if (rest) await postText(channel, rest, ts)
      return
    }
    // 長ければ、頭をチャンネルに、残りをそのスレッドに出す
    const nl = body.lastIndexOf('\n', 3800)
    const cut = body.length <= 3800 ? body.length : nl > 1900 ? nl : 3800
    const ts = await postTop(channel, body.slice(0, cut), job.card)
    real = threadKey(channel, ts)
    const rest = body.slice(cut).replace(/^\n/, '')
    if (rest) await postText(channel, rest, ts)
  }
  const r = await new Promise<TurnResult>(res => send(tmp, text, res))
  // 返答の投稿でスレッドができたら、続きの返事がそのセッションに届くよう、キーを移す
  if (real) moveThread(tmp, real)
  if (real) await flushUploads(tmp, real).catch(e => console.error(`[scheduler] ${job.name}: upload failed`, e))
  dropUploads(tmp)
  forgetThread(tmp)
  if (real && job.daily) {
    // その日の後の回は、このスレッドへ続ける
    state.threads = { ...state.threads, [job.daily]: real }
    saveState()
  }
  const ok = r.status === 'ok' || r.status === 'silent'
  record(job.name, { start: started, end: Date.now(), ok, reason: ok ? undefined : r.status })
  console.error(`[scheduler] ${job.name}: done (${real ? 'posted' : 'nothing to post'})`)
}

const LOG_TAIL = 1500
const DEFAULT_TIMEOUT_MIN = 180

async function runCommand(conf: JobsConfig, job: Job, again = false) {
  console.error(`[scheduler] ${job.name}: start ${job.command!.join(' ')}`)
  const started = Date.now()
  record(job.name, { start: started, again })
  const proc = Bun.spawn(job.command!, { cwd: ROOT_DIR, stdout: 'pipe', stderr: 'pipe' })
  const limit = job.timeout ?? DEFAULT_TIMEOUT_MIN
  let timedOut = false
  const timer = limit
    ? setTimeout(() => {
        timedOut = true
        proc.kill()
      }, limit * 60_000)
    : undefined
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  clearTimeout(timer)
  const log = `${out}${err}${timedOut ? `\n（${limit}分を過ぎたので止めた。長くかかるジョブは schedule の timeout を延ばす）` : ''}`
  record(job.name, {
    start: started,
    end: Date.now(),
    ok: code === 0,
    code,
    reason: timedOut ? `${limit}分で打ち切り` : undefined,
  })
  console.error(`[scheduler] ${job.name}: exit ${code}\n${log.slice(-LOG_TAIL)}`)
  if (job.every) {
    // 失敗し始めたときだけ知らせる
    if (code === 0) {
      failing.delete(job.name)
      return
    }
    if (failing.has(job.name)) return
    failing.add(job.name)
  }
  if (code !== 0) {
    await postTop(
      job.channel ?? conf.channel,
      `⚠️ 定期実行 ${job.name} が失敗しました（exit ${code}）\n\`\`\`${log.slice(-LOG_TAIL)}\`\`\``,
    )
  }
}

export function startScheduler() {
  loadState()
  const conf = loadConfig()
  if (conf) recover(conf)
  tick()
  setInterval(tick, TICK_MS)
}
