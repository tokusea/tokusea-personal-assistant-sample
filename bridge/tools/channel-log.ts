#!/usr/bin/env bun
/**
 * チャンネルの記録（slack/channels.ts）を読む CLI。読むだけ。使い方は USAGE。
 * search：語はすべて含むもの（AND）。3文字以上は FTS5 の trigram、短い語は LIKE で探す。
 */

import { existsSync } from 'node:fs'
import { DB_PATH, formatRow, KEEP_DAYS, nameOf, openDb, type Row, threadRows, tsToTime } from '../slack/channels.ts'

const USAGE = `使い方:
  bun bridge/tools/channel-log.ts channels
  bun bridge/tools/channel-log.ts recent  <#名前|ID> [--days 1] [--limit 200] [--user <名前>]
  bun bridge/tools/channel-log.ts thread  <#名前|ID> <thread_ts>
  bun bridge/tools/channel-log.ts search  <語...> [--channel <#名前|ID>] [--days N] [--limit 50]`

if (!existsSync(DB_PATH)) {
  console.log(
    'チャンネルの記録はまだありません（bridge が記録を始めていないか、ボットがどのチャンネルにも招待されていません）',
  )
  process.exit(0)
}
const db = openDb(true)

const [cmd, ...rest] = process.argv.slice(2)
const flags: Record<string, string> = {}
const args: string[] = []
for (let i = 0; i < rest.length; i++) {
  const a = rest[i]!
  if (a.startsWith('--')) flags[a.slice(2)] = rest[++i] ?? ''
  else args.push(a)
}
const num = (k: string, d: number) => (flags[k] ? Number(flags[k]) : d)

function channelId(arg: string | undefined): string {
  if (!arg) fail('チャンネルを指定してください')
  const name = arg.replace(/^#/, '')
  if (/^[CG][A-Z0-9]+$/.test(name)) return name
  const r = db.query("SELECT id FROM names WHERE name = ? AND (id LIKE 'C%' OR id LIKE 'G%')").get(name) as {
    id: string
  } | null
  if (!r) fail(`チャンネル「${arg}」の記録がありません。\`channels\` で一覧を見てください`)
  return r.id
}

function userId(name: string): string {
  const r = db.query("SELECT id FROM names WHERE name = ? AND id LIKE 'U%'").get(name.replace(/^@/, '')) as {
    id: string
  } | null
  if (!r) fail(`「${name}」の投稿の記録がありません`)
  return r.id
}

function fail(msg: string): never {
  console.error(msg)
  process.exit(1)
}

const COLS = 'channel, ts, thread_ts, user, text, edited'
const since = (days: number) => String(Date.now() / 1000 - days * 86400)

switch (cmd) {
  case 'channels': {
    const rows = db
      .query(`SELECT channel, COUNT(*) AS n, MAX(CAST(ts AS REAL)) AS last FROM messages
      GROUP BY channel ORDER BY last DESC`)
      .all() as { channel: string; n: number; last: number }[]
    if (!rows.length) console.log('記録はまだありません')
    for (const r of rows)
      console.log(`#${nameOf(db, r.channel)} (${r.channel})  ${r.n}件  最新 ${tsToTime(String(r.last))}`)
    console.log(`（記録は${KEEP_DAYS}日で消えます）`)
    break
  }
  case 'recent': {
    const ch = channelId(args[0])
    const user = flags.user ? userId(flags.user) : null
    const rows = db
      .query(`SELECT ${COLS} FROM messages WHERE channel = ? AND CAST(ts AS REAL) >= CAST(? AS REAL)
      AND (? IS NULL OR user = ?)
      ORDER BY CAST(COALESCE(thread_ts, ts) AS REAL), CAST(ts AS REAL) LIMIT ?`)
      .all(ch, since(num('days', 1)), user, user, num('limit', 200)) as Row[]
    if (!rows.length) console.log('この期間の投稿はありません')
    for (const r of rows) console.log(formatRow(db, r))
    break
  }
  case 'thread': {
    const ch = channelId(args[0])
    const ts = args[1] ?? fail('thread_ts を指定してください')
    const rows = threadRows(db, ch, ts)
    if (!rows.length) console.log('このスレッドの記録はありません')
    for (const r of rows) console.log(formatRow(db, r))
    break
  }
  case 'search': {
    if (!args.length) fail('検索する語を指定してください')
    const where: string[] = []
    const params: (string | number)[] = []
    for (const w of args) {
      if ([...w].length >= 3) {
        where.push('m.id IN (SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?)')
        params.push(`"${w.replaceAll('"', '""')}"`)
      } else {
        where.push("m.text LIKE ? ESCAPE '\\'")
        params.push(`%${w.replace(/[\\%_]/g, c => `\\${c}`)}%`)
      }
    }
    if (flags.channel) {
      where.push('m.channel = ?')
      params.push(channelId(flags.channel))
    }
    if (flags.days) {
      where.push('CAST(m.ts AS REAL) >= CAST(? AS REAL)')
      params.push(since(num('days', 0)))
    }
    params.push(num('limit', 50))
    const rows = db
      .query(`SELECT ${COLS.split(', ')
        .map(c => `m.${c}`)
        .join(', ')} FROM messages m
      WHERE ${where.join(' AND ')} ORDER BY CAST(m.ts AS REAL) DESC LIMIT ?`)
      .all(...params) as Row[]
    if (!rows.length) console.log('見つかりませんでした')
    for (const r of rows.reverse()) console.log(formatRow(db, r, { channel: true }))
    break
  }
  default:
    console.log(USAGE)
}
