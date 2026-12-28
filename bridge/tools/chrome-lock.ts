#!/usr/bin/env bun
// Chrome のツールの PreToolUse フック（.claude/settings.json）。ほかのセッションが同じサイトを使っていたら空くまで待つ。
// ロックは bridge が持つ（core/chrome.ts）。bridge の外（BRIDGE_URL などが無い）では何もしない。

const { BRIDGE_URL, BRIDGE_TOKEN, THREAD_KEY } = process.env
if (!BRIDGE_URL || !BRIDGE_TOKEN || !THREAD_KEY) process.exit(0)

// navigate なら行き先の URL を渡す（ロックはサイトごと。core/chrome.ts）
let url: string | undefined
try {
  const input = JSON.parse(await Bun.stdin.text()) as { tool_name?: string; tool_input?: { url?: unknown } }
  if (input.tool_name?.endsWith('__navigate') && typeof input.tool_input?.url === 'string') url = input.tool_input.url
} catch {}

let ok = true
try {
  const res = await fetch(`${BRIDGE_URL}/chrome-lock`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${BRIDGE_TOKEN}` },
    body: JSON.stringify({ key: THREAD_KEY, url }),
    timeout: false, // Chrome が空くまで bridge が返さない
  } as RequestInit)
  // 止めるのは「待ちきれなかった」と返ったときだけ
  if (res.ok) ok = ((await res.json()) as { ok?: boolean }).ok !== false
} catch (e) {
  // bridge に届かなければ、ロックなしで続ける
  console.error(`[chrome-lock] bridge error, continuing without the lock: ${e}`)
  process.exit(0)
}

if (!ok) {
  console.error(
    'Chrome のこのサイトを別のセッションが2時間以上使っていて空きませんでした。Chrome の操作はやめ、ここまでの状態を残して、ユーザーに報告してください。',
  )
  process.exit(2)
}
