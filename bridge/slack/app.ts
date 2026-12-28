// Slack アプリ（Socket Mode）と、bridge から Slack への投稿。

import { homedir } from 'node:os'
import { basename, resolve, sep } from 'node:path'
import { App, type Logger, LogLevel } from '@slack/bolt'
import { ROOT_DIR, SLACK_APP_TOKEN, SLACK_BOT_TOKEN, workspaceFor } from '../config.ts'
import { parseKey } from '../core/thread-key.ts'
import { MAX_FILE_BYTES } from './files.ts'

const stderrLogger: Logger = {
  debug: () => {},
  info: (...m) => console.error('[slack:info]', ...m),
  warn: (...m) => console.error('[slack:warn]', ...m),
  error: (...m) => console.error('[slack:error]', ...m),
  setLevel: () => {},
  getLevel: () => LogLevel.INFO,
  setName: () => {},
}

export const slack = new App({
  token: SLACK_BOT_TOKEN,
  appToken: SLACK_APP_TOKEN,
  socketMode: true,
  logger: stderrLogger,
  ignoreSelf: false, // ボット自身の投稿も記録する（セッションを動かすかは inbound.ts が決める）
})

/** ボットのユーザー ID（connect() のあと） */
export let botUserId: string | undefined
/** ワークスペースの URL（https://<domain>.slack.com/、connect() のあと） */
let teamUrl: string | undefined

export async function connect() {
  await slack.start()
  const auth = await slack.client.auth.test()
  botUserId = auth.user_id as string | undefined
  teamUrl = auth.url as string | undefined
  return botUserId
}

/** スレッドのキーを Slack のリンク（mrkdwn）にする。URL が分からなければキーのまま */
export function threadLink(key: string, label = 'スレッド'): string {
  const { chat_id, thread_ts } = parseKey(key)
  if (!teamUrl || !thread_ts) return key
  const base = teamUrl.endsWith('/') ? teamUrl : `${teamUrl}/`
  return `<${base}archives/${chat_id}/p${thread_ts.replace('.', '')}|${label}>`
}

const SLACK_TEXT_LIMIT = 3800

function chunk(text: string): string[] {
  if (text.length <= SLACK_TEXT_LIMIT) return [text]
  const parts: string[] = []
  let rest = text
  while (rest.length > SLACK_TEXT_LIMIT) {
    let cut = rest.lastIndexOf('\n', SLACK_TEXT_LIMIT)
    if (cut < SLACK_TEXT_LIMIT / 2) cut = SLACK_TEXT_LIMIT
    parts.push(rest.slice(0, cut))
    rest = rest.slice(cut).replace(/^\n/, '')
  }
  if (rest) parts.push(rest)
  return parts
}

export async function postText(channel: string, text: string, thread_ts?: string) {
  for (const part of chunk(text)) {
    await slack.client.chat.postMessage({ channel, text: part, thread_ts })
  }
}

/** セッションのスレッドに投稿する（長ければ分ける） */
export async function postToThread(key: string, text: string) {
  const { chat_id, thread_ts } = parseKey(key)
  await postText(chat_id, text, thread_ts)
}

const unescapeHtml = (s: string) =>
  s.replace(/&(amp|lt|gt|quot|#x27|#39);/g, (_, n) => ({ amp: '&', lt: '<', gt: '>', quot: '"' })[n as string] ?? "'")

/**
 * 本文の最初の URL の OGP を読んで、カード（大きな画像つき）にする。読めなければ undefined（カードなしで投稿する）。
 * ボットの投稿は unfurl_links を付けても Slack がカードを出さなかったので、自分で付ける。
 */
export async function ogpCard(text: string) {
  const url = text.match(/https?:\/\/[^\s<>|]+/)?.[0]
  if (!url) return
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const og: Record<string, string> = {}
    await new HTMLRewriter()
      .on('meta[property^="og:"]', {
        element(el) {
          og[el.getAttribute('property')!.slice(3)] ??= unescapeHtml(el.getAttribute('content') ?? '')
        },
      })
      .transform(res)
      .text()
    if (!og.title || !og.image) return
    return {
      fallback: og.title,
      title: og.title,
      title_link: url,
      text: og.description,
      image_url: og.image,
      footer: og.site_name,
    }
  } catch (e) {
    console.error(`[slack] ogp card failed: ${url}: ${String(e)}`)
  }
}

/** チャンネルに投稿し、その ts（新しいスレッドの親）を返す。card なら、本文の URL をカード（OGP）で見せる */
export async function postTop(channel: string, text: string, card = false): Promise<string> {
  const og = card ? await ogpCard(text) : undefined
  const r = await slack.client.chat.postMessage({
    channel,
    text,
    ...(og ? { attachments: [og], unfurl_links: false } : {}),
  })
  if (!r.ts) throw new Error(`chat.postMessage returned no ts: ${r.error ?? ''}`)
  return r.ts
}

const inside = (p: string, dir: string) => p === dir || p.startsWith(dir + sep)

/** top のジョブの、親投稿がまだないスレッドに上げようとしたファイル。親ができたら flushUploads で出す */
const heldUploads = new Map<string, { paths: string[]; text: string }[]>()
export const holdUploads = (key: string) => heldUploads.set(key, [])
export async function flushUploads(from: string, to: string) {
  const held = heldUploads.get(from)?.splice(0) ?? []
  for (const u of held) await uploadToThread(to, u.paths, u.text)
}
export const dropUploads = (key: string) => heldUploads.delete(key)

/**
 * ファイル（絶対パス）をセッションのスレッドに上げる（files:write が要る）。
 * bridge/.env は送らない。workspace のセッションは、deny と同じ場所（このリポジトリ・セッションのログ）から送れない。
 */
export async function uploadToThread(key: string, paths: string[], text: string) {
  const { chat_id, thread_ts } = parseKey(key)
  if (!paths.length) throw new Error('files が空です')
  const workspace = !!workspaceFor(chat_id)
  const uploads = []
  for (const raw of paths) {
    const p = resolve(raw)
    if (basename(p) === '.env' && inside(p, ROOT_DIR)) throw new Error(`送れないファイルです: ${raw}`)
    if (workspace && (inside(p, ROOT_DIR) || inside(p, resolve(homedir(), '.claude', 'projects')))) {
      throw new Error(`このスレッドからは送れない場所です: ${raw}`)
    }
    const f = Bun.file(p)
    if (!(await f.exists())) throw new Error(`ファイルがありません: ${raw}`)
    if (f.size > MAX_FILE_BYTES) throw new Error(`大きすぎます（${f.size} bytes、上限 ${MAX_FILE_BYTES}）: ${raw}`)
    uploads.push({ file: Buffer.from(await f.arrayBuffer()), filename: basename(p) })
  }
  const held = heldUploads.get(key)
  if (held) {
    held.push({ paths, text })
    return
  }
  try {
    await slack.client.files.uploadV2({
      channel_id: chat_id,
      thread_ts,
      initial_comment: text || undefined,
      file_uploads: uploads,
    })
  } catch (e: any) {
    if (e?.data?.error === 'missing_scope') {
      throw new Error('Slack アプリに files:write の権限がありません（manifest に足してアプリを入れ直す）')
    }
    throw e
  }
}
