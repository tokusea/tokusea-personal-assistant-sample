#!/usr/bin/env bun

/**
 * bridge の入口。tmux の中で常駐し（start.sh）、Slack のスレッドごとに Claude Code のセッションを動かす。
 *
 *   config.ts   パスと .env の設定
 *   core/       セッション（スレッドごとの `claude -p`）、Chrome の順番待ち、利用上限、セッション向けのローカル API
 *   slack/      Slack アプリ：受信、投稿、許可ボタン、チャンネルの記録、添付ファイル
 *   line/       LINE 公式アカウントからの入口（webhook と ngrok。キーが `line:` のセッションの返答は LINE へ）
 *   triggers/   人の投稿以外で始まる仕事（定期実行）
 *   tools/      セッションや定期実行が使う道具（MCP サーバー、フック、CLI）。bridge 本体は読み込まない
 */

import { ALLOWED_USERS, notifyChannel, SLACK_APP_TOKEN, SLACK_BOT_TOKEN } from './config.ts'
import { startLocalApi } from './core/local-api.ts'
import { initSessions } from './core/sessions.ts'
import { setUsageAlert } from './core/usage.ts'
import { isLineKey, pushFiles, pushText, startLine } from './line/app.ts'
import { connect, postTop, postToThread, threadLink, uploadToThread } from './slack/app.ts'
import { askBot } from './slack/ask-bot.ts'
import { channelLog } from './slack/inbound.ts'
import { requestApproval } from './slack/permissions.ts'
import { failStaleStamps } from './slack/status.ts'
import { startScheduler } from './triggers/scheduler.ts'

if (!SLACK_BOT_TOKEN || !SLACK_APP_TOKEN) {
  console.error('[bridge] SLACK_BOT_TOKEN and SLACK_APP_TOKEN are required')
  process.exit(1)
}
if (ALLOWED_USERS.size === 0) {
  console.error('[bridge] SLACK_ALLOWED_USERS is empty — all messages will be dropped')
}

// キーが `line:` のセッション（LINE のトーク）は LINE に返す（ファイルも）。許可ボタン・ask_bot は Slack だけ
const post = (key: string, text: string) => (isLineKey(key) ? pushText(key, text) : postToThread(key, text))
const api = startLocalApi({
  post,
  upload: (key, paths, text) => (isLineKey(key) ? pushFiles(key, paths, text) : uploadToThread(key, paths, text)),
  approve: (key, tool, input) => (isLineKey(key) ? Promise.resolve(false) : requestApproval(key, tool, input)),
  askBot: (key, text) =>
    isLineKey(key)
      ? Promise.resolve({ done: false, replies: [], note: 'LINE のトークからは ask_bot を使えません' })
      : askBot(key, text),
  link: threadLink,
})
initSessions({ post, bridgeUrl: api.url, bridgeToken: api.token })
startLine()
setUsageAlert(async text => {
  const channel = notifyChannel()
  if (channel) await postTop(channel, text)
})

const botUserId = await connect()
// 途切れた定期実行のやり直しが付ける 👀 を消さないよう、終わるのを待つ
await failStaleStamps().catch(e => console.error(`[status] cleanup failed: ${String(e)}`))
startScheduler()
channelLog.backfillAll().catch(e => console.error(`[channels] backfill failed: ${e?.data?.error ?? e}`))
console.error(`[bridge] connected as ${botUserId}; allowed users: ${[...ALLOWED_USERS].join(', ') || '(none)'}`)
