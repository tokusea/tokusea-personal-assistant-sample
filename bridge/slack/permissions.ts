// セッションのツールの実行許可を、スレッドの「許可・拒否」ボタン（または `yes <id>` / `no <id>` の返信）で聞く。
// PERM_TIMEOUT_MS までに答えがなければ拒否。

import { randomBytes } from 'node:crypto'
import { ALLOWED_USERS } from '../config.ts'
import { parseKey } from '../core/thread-key.ts'
import { slack } from './app.ts'

const PERM_TIMEOUT_MS = 60 * 60 * 1000
export const PERMISSION_REPLY_RE = /^\s*(y|yes|n|no)\s+([a-km-z]{5})\s*$/i

/** 返事待ち：id → 結果を渡す関数 */
const pending = new Map<string, (allow: boolean) => void>()

function newPermId(): string {
  const abc = 'abcdefghijkmnopqrstuvwxyz'
  let id = ''
  for (const b of randomBytes(5)) id += abc[b % abc.length]
  return id
}

function permissionBlocks(id: string, title: string, preview: string) {
  return [
    { type: 'section', text: { type: 'mrkdwn', text: title } },
    { type: 'section', text: { type: 'mrkdwn', text: `\`\`\`${preview.slice(0, 2500).replace(/```/g, "'''")}\`\`\`` } },
    {
      type: 'actions',
      block_id: `perm_${id}`,
      elements: [
        {
          type: 'button',
          text: { type: 'plain_text', text: '許可' },
          style: 'primary',
          action_id: 'perm_allow',
          value: id,
        },
        {
          type: 'button',
          text: { type: 'plain_text', text: '拒否' },
          style: 'danger',
          action_id: 'perm_deny',
          value: id,
        },
      ],
    },
    { type: 'context', elements: [{ type: 'mrkdwn', text: `または \`yes ${id}\` / \`no ${id}\` と返信` }] },
  ]
}

export function deliverVerdict(id: string, allow: boolean) {
  const resolve = pending.get(id.toLowerCase())
  if (!resolve) return
  pending.delete(id.toLowerCase())
  resolve(allow)
}

/** ツールを動かしてよいか、セッションのスレッドで聞く */
export async function requestApproval(key: string, toolName: string, input: unknown): Promise<boolean> {
  const id = newPermId()
  const { chat_id, thread_ts } = parseKey(key)
  const title = `🔐 *${toolName}* の実行許可`
  const verdict = new Promise<boolean>(res => {
    pending.set(id, res)
    setTimeout(() => {
      if (pending.delete(id)) res(false)
    }, PERM_TIMEOUT_MS)
  })
  await slack.client.chat.postMessage({
    channel: chat_id,
    thread_ts,
    text: title,
    blocks: permissionBlocks(id, title, JSON.stringify(input ?? {}, null, 2)),
  })
  return verdict
}

for (const [action, allow] of [
  ['perm_allow', true],
  ['perm_deny', false],
] as const) {
  slack.action(action, async ({ ack, body, action: a, respond }) => {
    await ack()
    if (!ALLOWED_USERS.has(body.user.id)) return
    const id = (a as { value?: string }).value
    if (!id) return
    deliverVerdict(id, allow)
    await respond({
      replace_original: true,
      text: `${allow ? '✅ 許可' : '⛔ 拒否'}しました (\`${id}\`)`,
    })
  })
}
