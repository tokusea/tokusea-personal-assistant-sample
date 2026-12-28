#!/usr/bin/env bun
/**
 * オーナーのユーザートークン（bridge/.env の SLACK_USER_TOKEN）で Slack を読む CLI。読むだけ。
 * ボットを招待していないチャンネルでも、オーナーが入っていれば読める。DM は履歴を読むスコープがなく、search の結果にだけ出る。
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const USAGE = `使い方:
  bun bridge/tools/slack-read.ts url     <Slack の URL>              （そのスレッドの全体。スレッドでなければ前後の投稿）
  bun bridge/tools/slack-read.ts thread  <チャンネルID> <thread_ts>
  bun bridge/tools/slack-read.ts history <チャンネルID> [--days 1] [--limit 200]
  bun bridge/tools/slack-read.ts search  <検索語...> [--count 20]   （Slack の検索と同じ書き方。in:#名前 from:@名前 after:2026-12-01 など）`

const env = Object.fromEntries(
  readFileSync(join(import.meta.dir, '..', '.env'), 'utf8')
    .split('\n')
    .filter(l => /^[A-Z_]+=/.test(l))
    .map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1).trim()]),
)
const token = process.env.SLACK_USER_TOKEN ?? env.SLACK_USER_TOKEN
if (!token) fail('bridge/.env に SLACK_USER_TOKEN がない')

function fail(msg: string): never {
  console.error(msg)
  process.exit(1)
}

type Msg = {
  ts: string
  thread_ts?: string
  user?: string
  bot_id?: string
  username?: string
  text?: string
  reply_count?: number
  files?: { name?: string }[]
}

async function api(method: string, params: Record<string, string>): Promise<any> {
  const res = await fetch(`https://slack.com/api/${method}?${new URLSearchParams(params)}`, {
    headers: { authorization: `Bearer ${token}` },
  })
  const d = (await res.json()) as any
  if (!d.ok)
    fail(
      `${method} が失敗: ${d.error}${d.error === 'not_in_channel' || d.error === 'channel_not_found' ? '（オーナーが入っていないチャンネルか、DM）' : ''}`,
    )
  return d
}

const names = new Map<string, string>()
async function userName(id?: string): Promise<string> {
  if (!id) return '?'
  if (!names.has(id)) {
    const r = await fetch(`https://slack.com/api/users.info?user=${id}`, {
      headers: { authorization: `Bearer ${token}` },
    })
    const d = (await r.json()) as any
    names.set(id, d.ok ? d.user.profile?.display_name || d.user.real_name || d.user.name : id)
  }
  return names.get(id)!
}

async function channelName(id: string): Promise<string> {
  const r = await fetch(`https://slack.com/api/conversations.info?channel=${id}`, {
    headers: { authorization: `Bearer ${token}` },
  })
  const d = (await r.json()) as any
  return d.ok ? `#${d.channel.name}` : id
}

const time = (ts: string) =>
  new Date(Number(ts) * 1000).toLocaleString('sv-SE', { timeZone: 'Asia/Tokyo' }).slice(0, 16)

async function show(m: Msg, indent = '') {
  const who = m.user ? await userName(m.user) : m.username || m.bot_id || '?'
  let text = (m.text ?? '').replace(/<@([A-Z0-9]+)>/g, (_s, id) => `@${id}`)
  for (const id of new Set([...text.matchAll(/@([UW][A-Z0-9]+)/g)].map(x => x[1]!)))
    text = text.replaceAll(`@${id}`, `@${await userName(id)}`)
  const files = m.files?.length ? ` [添付: ${m.files.map(f => f.name).join(', ')}]` : ''
  const replies = m.reply_count ? ` （返信${m.reply_count}件 thread_ts=${m.ts}）` : ''
  console.log(`${indent}[${time(m.ts)}] ${who}: ${text}${files}${replies} (ts=${m.ts})`)
}

async function thread(channel: string, ts: string) {
  let cursor = ''
  console.log(`${await channelName(channel)} のスレッド ${ts}`)
  do {
    const d = await api('conversations.replies', { channel, ts, limit: '200', ...(cursor ? { cursor } : {}) })
    for (const m of d.messages as Msg[]) await show(m, m.ts === ts ? '' : '  ')
    cursor = d.response_metadata?.next_cursor ?? ''
  } while (cursor)
}

const [cmd, ...rest] = process.argv.slice(2)
const flags: Record<string, string> = {}
const args: string[] = []
for (let i = 0; i < rest.length; i++) {
  const a = rest[i]!
  if (a.startsWith('--')) flags[a.slice(2)] = rest[++i] ?? ''
  else args.push(a)
}

switch (cmd) {
  case 'url': {
    const u = args[0] ?? fail(USAGE)
    const m = u.match(/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})/) ?? fail('Slack のメッセージの URL ではない')
    const channel = m[1]!
    const ts = `${m[2]}.${m[3]}`
    const threadTs = new URL(u.replace(/&amp;/g, '&')).searchParams.get('thread_ts') ?? ts
    const d = await api('conversations.replies', { channel, ts: threadTs, limit: '1' })
    const first = d.messages[0] as Msg
    if (first.reply_count || first.thread_ts) await thread(channel, first.thread_ts ?? threadTs)
    else {
      console.log(`${await channelName(channel)}（スレッドなし。前後の投稿）`)
      const before = await api('conversations.history', { channel, latest: ts, inclusive: 'true', limit: '6' })
      const after = await api('conversations.history', { channel, oldest: ts, limit: '5' })
      const all = [...(after.messages as Msg[]), ...(before.messages as Msg[])]
      const uniq = [...new Map(all.map(x => [x.ts, x])).values()].sort((a, b) => Number(a.ts) - Number(b.ts))
      for (const x of uniq) await show(x, x.ts === ts ? '> ' : '')
    }
    break
  }
  case 'thread':
    await thread(args[0] ?? fail(USAGE), args[1] ?? fail(USAGE))
    break
  case 'history': {
    const channel = args[0] ?? fail(USAGE)
    const days = Number(flags.days ?? 1)
    const d = await api('conversations.history', {
      channel,
      oldest: String(Date.now() / 1000 - days * 86400),
      limit: flags.limit ?? '200',
    })
    console.log(`${await channelName(channel)} の直近${days}日（スレッドの返信は thread で読む）`)
    for (const m of (d.messages as Msg[]).reverse()) await show(m)
    break
  }
  case 'search': {
    if (!args.length) fail(USAGE)
    const d = await api('search.messages', { query: args.join(' '), count: flags.count ?? '20', sort: 'timestamp' })
    const ms = d.messages.matches as (Msg & { channel: { id: string; name: string }; permalink: string })[]
    console.log(`${d.messages.total}件中 ${ms.length}件`)
    for (const m of ms) {
      process.stdout.write(`#${m.channel.name} (${m.channel.id}) `)
      await show(m)
      console.log(`  ${m.permalink}`)
    }
    break
  }
  default:
    console.log(USAGE)
}
