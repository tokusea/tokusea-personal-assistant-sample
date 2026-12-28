#!/usr/bin/env bun
// セッション（`claude -p`）に読み込む MCP サーバー。bridge のローカル API（core/local-api.ts）を通して、
// スレッドへの途中経過・ファイルの投稿、別のボット（ASK_BOT_USER_ID）への依頼と、ツールの実行許可のボタンを出す。env の BRIDGE_URL・BRIDGE_TOKEN・THREAD_KEY は bridge が渡す。

console.log = console.error

import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const { BRIDGE_URL, BRIDGE_TOKEN, THREAD_KEY } = process.env
if (!BRIDGE_URL || !BRIDGE_TOKEN || !THREAD_KEY) {
  console.error('[worker-mcp] BRIDGE_URL, BRIDGE_TOKEN and THREAD_KEY are required')
  process.exit(1)
}

async function call(path: string, body: unknown): Promise<any> {
  const res = await fetch(`${BRIDGE_URL}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${BRIDGE_TOKEN}` },
    body: JSON.stringify({ key: THREAD_KEY, ...(body as object) }),
  })
  if (!res.ok) throw new Error(`bridge ${path}: ${res.status} ${await res.text()}`)
  return res.json()
}

const mcp = new Server({ name: 'slack', version: '0.1.0' }, { capabilities: { tools: {} } })

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'reply',
      description:
        'Post a progress message to the Slack thread you are working for (Slack mrkdwn). ' +
        'Optional: your final answer is posted automatically when you finish, so use this only for interim updates.',
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
    },
    {
      name: 'send_file',
      description:
        'Upload local files (absolute paths) to the Slack thread you are working for, ' +
        'with an optional message (Slack mrkdwn). Use when the user asks for a file.',
      inputSchema: {
        type: 'object',
        properties: {
          files: { type: 'array', items: { type: 'string' }, minItems: 1 },
          text: { type: 'string' },
        },
        required: ['files'],
      },
    },
    {
      name: 'ask_bot',
      description:
        'Ask another Slack bot in the same workspace (configured as ASK_BOT_USER_ID, e.g. an in-house AI agent) by posting ' +
        '"@<bot> <text>" in the Slack thread you are working for, then wait (up to ~20 min) until its replies stop changing ' +
        'and return them. Works only in channels where that bot is a member (not in DMs). Write the request self-contained.',
      inputSchema: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
      },
    },
    {
      name: 'approve',
      description: 'Permission prompt handler (used by the harness, not by the model).',
      inputSchema: {
        type: 'object',
        properties: {
          tool_name: { type: 'string' },
          input: { type: 'object' },
          tool_use_id: { type: 'string' },
        },
        required: ['tool_name', 'input'],
      },
    },
  ],
}))

mcp.setRequestHandler(CallToolRequestSchema, async req => {
  const args = (req.params.arguments ?? {}) as any
  try {
    if (req.params.name === 'reply') {
      await call('/reply', { text: String(args.text ?? '') })
      return { content: [{ type: 'text', text: 'sent' }] }
    }
    if (req.params.name === 'send_file') {
      const files = Array.isArray(args.files) ? args.files.map(String) : []
      await call('/upload', { files, text: String(args.text ?? '') })
      return { content: [{ type: 'text', text: `sent ${files.length} file(s)` }] }
    }
    if (req.params.name === 'ask_bot') {
      const r = await call('/ask-bot', { text: String(args.text ?? '') })
      const body = [
        r.done ? '返事:' : `未完了: ${r.note ?? ''}`,
        ...(r.replies as string[]).map((t, i) => `--- ${i + 1} ---\n${t}`),
      ].join('\n')
      return { content: [{ type: 'text', text: body }] }
    }
    if (req.params.name === 'approve') {
      const { allow } = await call('/approve', { tool_name: args.tool_name, input: args.input ?? {} })
      const verdict = allow
        ? { behavior: 'allow', updatedInput: args.input ?? {} }
        : { behavior: 'deny', message: 'Slack のユーザーが拒否しました（または時間切れ）' }
      return { content: [{ type: 'text', text: JSON.stringify(verdict) }] }
    }
  } catch (e) {
    if (req.params.name === 'approve') {
      return {
        content: [{ type: 'text', text: JSON.stringify({ behavior: 'deny', message: `bridge error: ${String(e)}` }) }],
      }
    }
    return { isError: true, content: [{ type: 'text', text: String(e) }] }
  }
  throw new Error(`unknown tool: ${req.params.name}`)
})

await mcp.connect(new StdioServerTransport())
