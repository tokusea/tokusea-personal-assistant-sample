/**
 * セッションの道具（tools/worker-mcp.ts、tools/chrome-lock.ts）向けのローカル HTTP API。
 * 127.0.0.1 だけで待ち受け、起動ごとのトークンを sessions.ts が env で渡す。
 *
 *   POST /reply        { key, text }              スレッドに途中経過を投稿
 *   POST /upload       { key, files, text }       ファイル（絶対パス）をスレッドに上げる
 *   POST /approve      { key, tool_name, input }  ツールの実行を人に聞く → { allow }
 *   POST /chrome-lock  { key, url? }              Chrome のそのサイトが空くまで待つ → { ok }
 *   POST /ask-bot { key, text }                   スレッドで別のボットに頼み、返事を待つ → { done, replies, note? }
 */

import { randomBytes } from 'node:crypto'
import type { BotAnswer } from '../slack/ask-bot.ts'
import { acquireChrome, CHROME_WAIT_MS } from './chrome.ts'
import { isKnownThread } from './sessions.ts'

export type LocalApiHandlers = {
  post: (key: string, text: string) => Promise<void>
  upload: (key: string, paths: string[], text: string) => Promise<void>
  approve: (key: string, toolName: string, input: unknown) => Promise<boolean>
  askBot: (key: string, text: string) => Promise<BotAnswer>
  /** 別のスレッドを、投稿に書ける形（Slack のリンク）にする */
  link: (key: string) => string
}

export function startLocalApi(h: LocalApiHandlers): { url: string; token: string } {
  const token = randomBytes(24).toString('hex')
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    idleTimeout: 0, // /approve・/chrome-lock・/ask-bot は長く待つ
    async fetch(req) {
      if (req.method !== 'POST' || req.headers.get('authorization') !== `Bearer ${token}`) {
        return new Response('forbidden', { status: 403 })
      }
      const body = (await req.json()) as {
        key: string
        text?: string
        files?: unknown
        tool_name?: string
        input?: unknown
        url?: string
      }
      if (!isKnownThread(body.key)) return new Response('unknown thread', { status: 404 })
      switch (new URL(req.url).pathname) {
        case '/reply':
          await h.post(body.key, String(body.text ?? ''))
          return Response.json({ ok: true })
        case '/upload':
          try {
            const files = Array.isArray(body.files) ? body.files.map(String) : []
            await h.upload(body.key, files, String(body.text ?? ''))
            return Response.json({ ok: true })
          } catch (e) {
            return new Response(String(e instanceof Error ? e.message : e), { status: 400 })
          }
        case '/approve':
          return Response.json({ allow: await h.approve(body.key, String(body.tool_name), body.input) })
        case '/chrome-lock':
          try {
            const url = typeof body.url === 'string' ? body.url : undefined
            await acquireChrome(body.key, url, CHROME_WAIT_MS, (holder, site) => {
              h.post(
                body.key,
                `⏳ Chrome で \`${site}\` を別の${h.link(holder)}が使っているので、終わるまで待ちます`,
              ).catch(() => {})
            })
            return Response.json({ ok: true })
          } catch {
            return Response.json({ ok: false })
          }
        case '/ask-bot':
          try {
            return Response.json(await h.askBot(body.key, String(body.text ?? '')))
          } catch (e) {
            return new Response(String(e instanceof Error ? e.message : e), { status: 400 })
          }
        default:
          return new Response('not found', { status: 404 })
      }
    },
  })
  return { url: `http://127.0.0.1:${server.port}`, token }
}
