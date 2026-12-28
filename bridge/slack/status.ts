// 投稿のスタンプで、ボットの作業の状態を見せる：👀 実行中 → ✅ 完了 ／ ❌ 失敗。
// 人の依頼はその投稿に、定期実行はボットの親の投稿に付ける。定期実行のスレッドに人が続きを頼んだら、親の投稿も付け替える。
// 👀 を付けた投稿はファイルに残し、bridge が途中で止まって付けっぱなしになったものは、次に起動したとき ❌ にする。

import { join } from 'node:path'
import { RUN_DIR, readJson } from '../config.ts'
import { isScheduled, type TurnResult } from '../core/sessions.ts'
import { parseKey } from '../core/thread-key.ts'
import { slack } from './app.ts'

const EMOJI = { running: 'eyes', ok: 'white_check_mark', failed: 'x' } as const
/** none：スタンプを外す（止めた・取り消した・他の人宛てで返さなかったとき） */
type Status = keyof typeof EMOJI | 'none'

const RUNNING_FILE = join(RUN_DIR, 'running-stamps.json')
const runningStamps = new Set<string>(readJson<string[]>(RUNNING_FILE, []))
const saveRunning = () => Bun.write(RUNNING_FILE, JSON.stringify([...runningStamps]))

/** 投稿のスタンプを status のものだけにする */
async function setStatus(channel: string, ts: string, status: Status) {
  const id = `${channel}:${ts}`
  if (status === 'running') runningStamps.add(id)
  else runningStamps.delete(id)
  await saveRunning()
  for (const [s, name] of Object.entries(EMOJI)) {
    if (s === status) continue
    await slack.client.reactions.remove({ channel, timestamp: ts, name }).catch(() => {})
  }
  if (status === 'none') return
  await slack.client.reactions.add({ channel, timestamp: ts, name: EMOJI[status] }).catch(e => {
    if (!String(e).includes('already_reacted')) console.error(`[status] reaction failed: ${String(e)}`)
  })
}

/**
 * スレッド key の1件の作業の始まりに、投稿 ts へ 👀 を付ける。返す関数に結果を渡すと ✅・❌ に付け替える
 * （send の onEnd にそのまま渡す）
 */
export function trackTurn(key: string, ts: string): (r: TurnResult) => void {
  const { chat_id, thread_ts } = parseKey(key)
  setStatus(chat_id, ts, 'running').catch(() => {})
  return r => {
    // 定期実行が自分の投稿で（返信なし）を返したのは「やることがなかった」なので ✅
    const quietRun = r.status === 'silent' && ts === thread_ts && isScheduled(key)
    const status = r.status === 'ok' || r.status === 'failed' ? r.status : quietRun ? 'ok' : 'none'
    setStatus(chat_id, ts, status).catch(() => {})
    if (status !== 'none' && ts !== thread_ts && isScheduled(key)) setStatus(chat_id, thread_ts, status).catch(() => {})
  }
}

/** 起動したとき、前の bridge が 👀 を付けたまま止まった投稿を ❌ にする */
export async function failStaleStamps() {
  for (const id of [...runningStamps]) {
    const i = id.lastIndexOf(':')
    await setStatus(id.slice(0, i), id.slice(i + 1), 'failed')
  }
}
