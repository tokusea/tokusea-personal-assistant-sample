#!/usr/bin/env bun
/**
 * memory/0_general/日本語の書き方.md の「用語」の語と、長い文を拾う CLI。読むだけ。出るのは候補で、残すかは書いた人が決める。
 *   bun bridge/tools/word-check.ts <ファイル...>
 *   bun bridge/tools/word-check.ts posts <ボットの表示名> <チャンネルID...> [--days 7]   … ボットの投稿を数える（効いたかを見る）
 */

import { readFileSync } from 'node:fs'
import { openDb } from '../slack/channels.ts'

const LONG = 100

const WORDS: { name: string; re: RegExp; say: string }[] = [
  { name: '確かめ', re: /確かめ/g, say: '確認' },
  {
    name: '鍵',
    re: /(?<!SSH ?|公開|秘密|暗号)鍵(?!盤|穴|に(?:なる|なり))/g,
    say: 'API キー・トークンなど種類の分かる名前',
  },
  { name: '版', re: /(?:前の|新しい|旧|古い)版/g, say: 'バージョン' },
  {
    name: '控え・写し',
    re: /(?<!送信)控え(?=[をはがにの])|(?<!引き)写し(?=[をはがにの])/g,
    say: 'バックアップ・コピー',
  },
  { name: '正本', re: /正本/g, say: '元のファイル・元データ' },
  { name: '受け口', re: /受け口/g, say: 'エンドポイント・API' },
  { name: '見本', re: /見本/g, say: 'サンプル・例' },
  { name: '置き場', re: /置き場/g, say: '保存先・フォルダ' },
]

export type Hit = { line: number; name: string; say: string }

/** コード・URL・「」の引用は見ない（名前と人の言葉はそのまま書くため） */
const strip = (line: string) =>
  line
    .replace(/`[^`]*`/g, '')
    .replace(/<?https?:\/\/[^\s>）)]+>?/g, '')
    .replace(/「[^」]*」/g, '「」')

export function check(text: string): Hit[] {
  const hits: Hit[] = []
  const body = text.replace(/```[\s\S]*?```/g, m => m.replace(/[^\n]/g, ''))
  body.split('\n').forEach((raw, i) => {
    const line = strip(raw)
    for (const w of WORDS) {
      for (const _ of line.matchAll(w.re)) hits.push({ line: i + 1, name: w.name, say: w.say })
    }
    for (const s of line.split(/[。！？]/)) {
      const n = [...s.trim()].length
      if (n > LONG) hits.push({ line: i + 1, name: '長い文', say: `${n}字。言いたいことごとに分ける` })
    }
  })
  return hits
}

function posts(name: string, channels: string[], days: number) {
  const db = openDb(true)
  const bot = db.query('SELECT id FROM names WHERE name = ?').all(name) as { id: string }[]
  if (!bot.length) {
    console.error(`「${name}」の投稿の記録がありません`)
    process.exit(1)
  }
  const marks = (xs: unknown[]) => xs.map(() => '?').join(',')
  const rows = db
    .query(
      `SELECT text FROM messages WHERE channel IN (${marks(channels)}) AND user IN (${marks(bot)})
       AND text <> '' AND CAST(ts AS REAL) >= ?`,
    )
    .all(...channels, ...bot.map(b => b.id), Date.now() / 1000 - days * 86400) as { text: string }[]
  const count = new Map<string, number>()
  let any = 0
  for (const r of rows) {
    const names = new Set(check(r.text).map(h => h.name))
    if (names.size) any++
    for (const n of names) count.set(n, (count.get(n) ?? 0) + 1)
  }
  console.log(`直近${days}日の投稿 ${rows.length}件、候補のある投稿 ${any}件`)
  for (const [n, c] of [...count].sort((a, b) => b[1] - a[1])) console.log(`- ${n}：${c}件`)
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const at = args.indexOf('--days')
  const days = at < 0 ? 7 : Number(args.splice(at, 2)[1])
  const [first, ...rest] = args
  if (!first || (first === 'posts' && rest.length < 2) || !(days > 0)) {
    console.error(
      '使い方: word-check.ts <ファイル...> ／ word-check.ts posts <ボットの表示名> <チャンネルID...> [--days 7]',
    )
    process.exit(1)
  }
  if (first === 'posts') posts(rest[0]!, rest.slice(1), days)
  else
    for (const f of args)
      for (const h of check(readFileSync(f, 'utf8'))) console.log(`${f}:${h.line} ${h.name} → ${h.say}`)
}
