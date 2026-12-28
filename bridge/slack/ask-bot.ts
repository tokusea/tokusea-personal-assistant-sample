/**
 * セッションから、同じワークスペースにいる別の Slack ボット（社内の AI エージェントなど）に頼む。
 * セッションのスレッドにそのボットへのメンションを付けて投稿し、そのあとの相手の投稿が落ち着く（編集が止まる）まで待って、本文を返す。
 * 相手は ASK_BOT_USER_ID（.env）。相手のボットが、ほかのボットからのメンションに反応する設定になっている必要がある。
 */

import { ASK_BOT_USER_ID } from '../config.ts'
import { parseKey } from '../core/thread-key.ts'
import { slack } from './app.ts'

const POLL_MS = 5_000
/** 最後の変化からこれだけ動きがなければ、返事が終わったとみなす */
const SETTLE_MS = 60_000
/** 最初の返事が来るまで待つ上限 */
const FIRST_REPLY_MS = 3 * 60_000
const TOTAL_MS = 20 * 60_000

export type BotAnswer = { done: boolean; replies: string[]; note?: string }

type Msg = { ts?: string; user?: string; text?: string; edited?: { ts?: string } }

export async function askBot(key: string, text: string): Promise<BotAnswer> {
  if (!ASK_BOT_USER_ID) return { done: false, replies: [], note: 'ASK_BOT_USER_ID が設定されていません（bridge/.env）' }
  const { chat_id, thread_ts } = parseKey(key)
  if (!chat_id.startsWith('C') && !chat_id.startsWith('G')) {
    return {
      done: false,
      replies: [],
      note: 'DM では相手のボットを呼べません。相手のボットのいるチャンネルのスレッドで頼んでください',
    }
  }
  const posted = await slack.client.chat.postMessage({
    channel: chat_id,
    thread_ts,
    text: `<@${ASK_BOT_USER_ID}> ${text}`,
  })
  if (!posted.ts) throw new Error(`chat.postMessage returned no ts: ${posted.error ?? ''}`)
  const root = thread_ts ?? posted.ts
  const since = Number(posted.ts)

  const start = Date.now()
  let lastSig = ''
  let lastChange = start
  let replies: Msg[] = []
  while (Date.now() - start < TOTAL_MS) {
    await Bun.sleep(POLL_MS)
    replies = await fetchReplies(chat_id, root, since)
    const sig = replies.map(m => `${m.ts}:${m.edited?.ts ?? ''}:${m.text?.length ?? 0}`).join('|')
    if (sig !== lastSig) {
      lastSig = sig
      lastChange = Date.now()
      continue
    }
    if (replies.length === 0 && Date.now() - start > FIRST_REPLY_MS) {
      return {
        done: false,
        replies: [],
        note: '相手のボットから返事がありません（このチャンネルにいない、またはボットからのメンションに反応しない設定）',
      }
    }
    if (replies.length > 0 && Date.now() - lastChange >= SETTLE_MS) {
      return { done: true, replies: replies.map(m => m.text ?? '') }
    }
  }
  return {
    done: false,
    replies: replies.map(m => m.text ?? ''),
    note: '待ち時間の上限に達しました。返事は途中かもしれません',
  }
}

async function fetchReplies(channel: string, ts: string, since: number): Promise<Msg[]> {
  const out: Msg[] = []
  let cursor: string | undefined
  do {
    const r = await slack.client.conversations.replies({ channel, ts, cursor, limit: 200 })
    for (const m of (r.messages ?? []) as Msg[]) {
      if (m.user === ASK_BOT_USER_ID && Number(m.ts) > since) out.push(m)
    }
    cursor = r.response_metadata?.next_cursor || undefined
  } while (cursor)
  return out
}
