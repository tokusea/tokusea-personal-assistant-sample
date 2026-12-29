#!/usr/bin/env bun
/**
 * 夜の点検で読む範囲を出す（読むだけ。食い違いを見るのは 点検.md を読む Claude）。
 * 使い方: bun loops/secretary/daily/scripts/scope.ts [--from <コミット>]
 *         bun loops/secretary/daily/scripts/scope.ts --done <対象の日> --fixed <数> --asked <数>
 *           点検が終わったら。今のコミットを次の始まりにし、見つかった食い違いの数を 材料/食い違い.tsv に残す（同じ日は上書き）
 *
 * 出すもの：前回の点検から変わったファイル・そこに名前の出た人／会社／事業のページ・形の点検（リンク切れ）
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, normalize } from 'node:path'
import { Glob } from 'bun'

const ROOT = join(import.meta.dir, '..', '..', '..', '..')
const STATE = join(import.meta.dir, '..', '材料', '点検.txt')
const COUNTS = join(import.meta.dir, '..', '材料', '食い違い.tsv')
const DIRS = ['daily', 'meetings', 'companies', 'people', 'memory', 'thoughts', 'notes']
/** 1晩に読む関係ページの上限。超えたら名前の出た回数が多い順に残す */
const MAX_RELATED = 40

const git = (...a: string[]) => {
  const p = Bun.spawnSync(['git', '-c', 'core.quotePath=false', ...a], { cwd: ROOT })
  if (p.exitCode) throw new Error(`git ${a[0]} が失敗: ${p.stderr.toString().trim()}`)
  return p.stdout.toString()
}
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8')
const name = (p: string) => basename(p, '.md').normalize('NFC')

if (process.argv.includes('--done')) {
  const value = (k: string) => process.argv[process.argv.indexOf(k) + 1] ?? ''
  const day = value('--done')
  const [fixed, asked] = ['--fixed', '--asked'].map(k => (process.argv.includes(k) ? value(k) : ''))
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !/^\d+$/.test(fixed!) || !/^\d+$/.test(asked!)) {
    console.error(
      '使い方: bun loops/secretary/daily/scripts/scope.ts --done <対象の日 YYYY-MM-DD> --fixed <数> --asked <数>',
    )
    process.exit(1)
  }
  mkdirSync(dirname(COUNTS), { recursive: true })
  const old = existsSync(COUNTS) ? readFileSync(COUNTS, 'utf8').trim().split('\n').slice(1) : []
  const rows = [...old.filter(l => !l.startsWith(day)), [day, Number(fixed) + Number(asked), fixed, asked].join('\t')]
  rows.sort()
  writeFileSync(COUNTS, `日付\t見つかった\t直した\t聞く\n${rows.join('\n')}\n`)
  const last = rows.slice(-7).map(l => Number(l.split('\t')[1]))
  console.log(
    `食い違い：${last.join('・')}件（直近${last.length}回の平均 ${(last.reduce((a, b) => a + b, 0) / last.length).toFixed(1)}件）`,
  )
  writeFileSync(STATE, git('rev-parse', 'HEAD'))
  console.log('次の点検は、ここから後の変更を見る')
  process.exit(0)
}

const arg = process.argv.indexOf('--from')
const from =
  arg > 0
    ? process.argv[arg + 1]!
    : existsSync(STATE)
      ? readFileSync(STATE, 'utf8').trim()
      : git('rev-list', '-1', '--before=1 day ago', 'HEAD').trim() ||
        git('rev-list', '--max-parents=0', 'HEAD').trim().split('\n')[0]!

const changed = git('diff', '--name-only', '--diff-filter=AMR', from, 'HEAD', '--', ...DIRS)
  .split('\n')
  .filter(p => p.endsWith('.md') && !/\/(総括|README)\.md$|^thoughts\/index\.md$/.test(p))
const added = changed.length
  ? git('diff', '-U0', from, 'HEAD', '--', ...changed)
      .split('\n')
      .filter(l => l.startsWith('+') && !l.startsWith('+++'))
      .join('\n')
      .normalize('NFC')
  : ''

// ---- 名前の出たページ
const squash = (s: string) => s.replace(/[\s　]/g, '')
const addedFlat = added.replace(/[ 　]/g, '')
const count = (s: string) => (squash(s).length < 2 ? 0 : addedFlat.split(squash(s)).length - 1)
const list = (g: string) => [...new Glob(g).scanSync({ cwd: ROOT })]
const related = new Map<string, number>()
const add = (p: string, n: number) => n > 0 && !changed.includes(p) && related.set(p, Math.max(n, related.get(p) ?? 0))
const people = list('people/人/*.md')
for (const p of people) add(p, count(name(p)))
for (const p of list('companies/会社/*.md'))
  add(
    p,
    count(
      name(p)
        .replace(/株式会社|有限会社|合同会社/g, '')
        .trim(),
    ),
  )
// 事業のページは index だけ。中のどれを開くかは、index を読んで決める
for (const p of list('memory/**/index.md')) {
  const folder = basename(dirname(p)).normalize('NFC')
  const touched = changed.some(c => c.startsWith(`${dirname(p)}/`))
  if (touched) add(p, 999)
  else if (!/^(memory$|\d_)/.test(folder)) add(p, count(folder))
}
const picked = [...related].sort((a, b) => b[1] - a[1])

// ---- 形の点検
const files = [...new Glob('**/*').scanSync({ cwd: ROOT })]
  .filter(p => !p.includes('node_modules/'))
  .map(p => p.normalize('NFC'))
const full = new Set(files.flatMap(p => [p, p.replace(/\.md$/, '')]))
const names = new Set(files.flatMap(p => [basename(p), basename(p, '.md')]))
const ng: string[] = []
for (const p of changed) {
  const text = read(p)
    .normalize('NFC')
    .replace(/```[\s\S]*?```|`[^`\n]*`/g, '')
  for (const m of text.matchAll(/\[\[([^\]|#\n]+)/g)) {
    const l = m[1]!.trim().replace(/\\$/, '')
    if (!(l.includes('/') ? full.has(l) : names.has(l))) ng.push(`${p}：リンク切れ [[${l}]]`)
  }
  for (const m of text.matchAll(/\]\((?!https?:|mailto:|#|<)([^)\s]+\.md)(?:#[^)]*)?\)/g)) {
    let l = m[1]!
    try {
      l = decodeURIComponent(l)
    } catch {}
    if (!full.has(normalize(join(dirname(p), l)).normalize('NFC'))) ng.push(`${p}：リンク切れ (${l})`)
  }
}
const out = (xs: string[]) => (xs.length ? xs.map(x => `- ${x}`).join('\n') : '- なし')
console.log(`# 夜の点検の範囲（${from.slice(0, 8)} から）

## 変わったファイル（${changed.length}件。増えた所は git diff ${from.slice(0, 8)} HEAD -- <ファイル>）

${out(changed)}

## 名前の出たページ（${Math.min(picked.length, MAX_RELATED)}件${picked.length > MAX_RELATED ? `。上限を超えた ${picked.length - MAX_RELATED}件は外した` : ''}）

${out(picked.slice(0, MAX_RELATED).map(([p]) => p))}

## 形の点検

${out([...new Set(ng)])}`)
