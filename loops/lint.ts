#!/usr/bin/env bun
// loops/ の形を確かめる。違反があれば exit 1。形の決まりは loops/README.md の「フォルダの形」。
//   bun loops/lint.ts [loops のフォルダ]
// Edit・Write のあと（bridge/tools/lint-hook.ts）と、push の前（.claude/hooks/repo-hook.sh）に動く。

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'

const SKIP = ['oneshot']

const STEPS = '手順.md'
const PLAN = '施策.md'
const LEDGER = '台帳.md'
const PLAN_SECTIONS = ['採点中', '進めている', 'これから', '終わった', '見送り']
const LEDGER_SECTIONS = ['数字', '確かめ待ち', '分かっていること', '記録']
const MAX_CHARS = 4500
const MAX_LINE = 300
const MAX_RECORDS = 10
const DATE = /20\d\d-\d\d-\d\d/
const DONE = /^- \d{4}-\d{2}-\d{2}：.+｜(効いた|効かない|判断できない|やめた)｜.+/
const DROPPED = /^- \d{4}-\d{2}-\d{2}：.+｜.+/

const root = resolve(process.argv[2] ?? import.meta.dir)
const errors: string[] = []
const report = (file: string, message: string) => errors.push(`${relative(root, file)}：${message}`)
const read = (file: string) => readFileSync(file, 'utf8')
// 長さは URL を除いて数える
const length = (text: string) => [...text.replace(/https?:\/\/[^\s)>]+/g, '')].length
// 空のフォルダは git に入らず、前の場所の残りがその Mac にだけある。見ない
const list = (dir: string) =>
  readdirSync(dir, { withFileTypes: true }).filter(
    e =>
      !e.name.startsWith('.') &&
      (!e.isDirectory() ||
        readdirSync(join(dir, e.name), { recursive: true, withFileTypes: true }).some(f => !f.isDirectory())),
  )

/** git に入れない data/ だけが残ったフォルダ。その Mac にしかない */
const onlyData = (dir: string) =>
  readdirSync(dir, { recursive: true, withFileTypes: true }).every(
    f => f.isDirectory() || relative(dir, f.parentPath).split('/').includes('data'),
  )

type Section = { name: string; lines: { at: string; text: string }[] }
function sections(text: string): Section[] {
  const out: Section[] = []
  for (const [i, line] of text.split('\n').entries()) {
    if (line.startsWith('## ')) out.push({ name: line.slice(3).split('（')[0]!.trim(), lines: [] })
    else out.at(-1)?.lines.push({ at: `${i + 1}行目`, text: line })
  }
  return out
}

function checkText(file: string, text: string, counted = text) {
  if (length(counted) > MAX_CHARS)
    report(file, `${length(counted)}字。${MAX_CHARS}字まで。終わったこと・重複を消すか、作業/ に分ける`)
  const body = text.replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '')
  for (const [, link] of body.matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^(https?:|#|mailto:)/.test(link!)) continue
    if (!existsSync(resolve(dirname(file), decodeURI(link!.split('#')[0]!)))) report(file, `リンク切れ：${link}`)
  }
  if (/\b0\d{1,3}-\d{2,4}-\d{4}\b|\b0[789]0\d{8}\b/.test(text)) report(file, '電話番号らしい数字がある')
  if (/[\w.+-]+@[\w-]+\.[a-z]{2,}/i.test(text)) report(file, 'メールアドレスがある')
}

function checkLines(file: string, text: string) {
  for (const [i, line] of text.split('\n').entries())
    if (length(line) > MAX_LINE)
      report(file, `${i + 1}行目 が ${length(line)}字。1行 ${MAX_LINE}字まで。結果だけに縮めるか、箇条書きに分ける`)
}

function checkPlan(file: string, text: string) {
  const all = sections(text)
  if (all.map(s => s.name).join() !== PLAN_SECTIONS.join())
    report(file, `見出しは ## ${PLAN_SECTIONS.join('・## ')} の5つを、この順に置く（無ければ「なし。」）`)
  // 終わった・見送りは消さずにためるので、長さに数えない
  checkText(file, text, text.split(/^## 終わった/m)[0]!)
  for (const { name, lines } of all)
    for (const { at, text: line } of lines) {
      if (name === '採点中' && /^\d+\. /.test(line) && !DATE.test(line.replace(/20\d\d-\d\d-\d\d 本番/, '')))
        report(file, `${at} の採点中の施策に、判定の日（2027-01-25 の形）が無い`)
      if (name === '終わった' && /^\s*- /.test(line) && !DONE.test(line))
        report(
          file,
          `${at} は「- 2026-12-29：何をしたか｜効いた・効かない・判断できない・やめた｜数字と出どころ」の形で書く`,
        )
      if (name === '見送り' && /^\s*- /.test(line) && !DROPPED.test(line))
        report(file, `${at} は「- 2026-12-29：何を｜見送った理由」の形で書く`)
    }
}

function checkLedger(file: string, text: string) {
  const all = sections(text)
  const order = all.map(s => LEDGER_SECTIONS.indexOf(s.name))
  if (order[0] !== 0 || order.some((o, i) => o < 0 || (i > 0 && o <= order[i - 1]!)))
    report(file, `見出しは ${LEDGER_SECTIONS.join('→')} の順に1回ずつ（「数字」は必須。施策は ${PLAN} に書く）`)
  const records = all.find(s => s.name === '記録')?.lines.filter(l => /^\s*- /.test(l.text)) ?? []
  for (const { at, text: line } of records)
    if (!/^- \d{4}-\d{2}-\d{2}：/.test(line)) report(file, `${at} の記録は「- 2026-12-29：」で始め、1件を1行で書く`)
  if (records.length > MAX_RECORDS)
    report(file, `記録が ${records.length}件。${MAX_RECORDS}件まで。古いものは「分かっていること」に要点を移して消す`)
}

/** 手順.md（と事業の 進め方.md・loop.yml）から名前をたどって届くか。届かないものは、だれも使わない */
function checkReached(starts: string[], files: string[]) {
  const reached = new Set(starts.filter(existsSync))
  for (const from of reached) {
    const text = read(from)
    for (const f of files) {
      const name = basename(f)
      const pattern = /\.(md|yml|sh)$/.test(from)
        ? `(?<![\\w-])${RegExp.escape(name)}`
        : `['"/]${RegExp.escape(name.replace(/\.ts$/, ''))}(\\.ts)?['"]`
      if (new RegExp(pattern).test(text)) reached.add(f)
    }
  }
  for (const f of files) if (!reached.has(f)) report(f, `${STEPS} からたどれない。使うなら手順に書き、使わないなら消す`)
}

type Item = { job?: string | string[]; command?: unknown; doc?: string; prompt?: string; score?: unknown }

function checkBusiness(name: string) {
  const dir = join(root, name)
  if (!existsSync(join(dir, 'loop.yml'))) return report(dir, 'loop.yml が無い')
  const yml = Bun.YAML.parse(read(join(dir, 'loop.yml'))) as Record<string, Record<string, Item>>
  // ジョブのフォルダ → score があるか（1つのジョブを2つの項目が指すことがある）
  const jobs = new Map<string, { score: boolean; ownDoc: boolean }>()
  for (const item of Object.values(yml).flatMap(g => (g && typeof g === 'object' ? Object.values(g) : [])))
    for (const job of [item?.job ?? []].flat()) {
      const folder = job.split('/')[1]!
      const before = jobs.get(folder)
      jobs.set(folder, {
        score: Boolean(item.score) || Boolean(before?.score),
        ownDoc: !(item.command || item.doc || item.prompt) || Boolean(before?.ownDoc),
      })
    }

  const common = join(dir, '進め方.md')
  for (const e of list(dir)) {
    const path = join(dir, e.name)
    if (e.isDirectory() && e.name !== 'scripts' && !jobs.has(e.name) && !onlyData(path))
      report(path, 'loop.yml に無いフォルダ。動かさないなら消す')
    if (e.isFile() && !['loop.yml', '進め方.md'].includes(e.name))
      report(path, '事業の直下に置けるのは loop.yml・進め方.md・scripts/ だけ')
  }
  if (existsSync(common)) checkText(common, read(common))
  if (existsSync(join(dir, 'scripts')))
    checkReached(
      [common, ...[...jobs.keys()].map(j => join(dir, j, STEPS))],
      list(join(dir, 'scripts'))
        .filter(e => e.isFile())
        .map(e => join(dir, 'scripts', e.name)),
    )
  for (const [job, { score, ownDoc }] of jobs) checkJob(join(dir, job), score, ownDoc, common)
}

function checkJob(dir: string, score: boolean, ownDoc: boolean, common: string) {
  const required = score ? [STEPS, PLAN, LEDGER] : ownDoc ? [STEPS] : []
  for (const f of required) if (!existsSync(join(dir, f))) report(dir, `${f} が無い（bun loops/new.ts で作れる）`)
  if (!existsSync(dir)) return
  const files = score ? [STEPS, PLAN, LEDGER] : [STEPS]
  const folders = score ? ['作業', 'scripts', '材料'] : ['scripts', '材料']
  for (const e of list(dir))
    if (!(e.isDirectory() ? folders : files).includes(e.name))
      report(join(dir, e.name), `直下に置けるのは ${[...files, ...folders.map(f => `${f}/`)].join('・')} だけ`)

  const inner = ['作業', 'scripts']
    .map(f => join(dir, f))
    .filter(existsSync)
    .flatMap(d =>
      list(d)
        .filter(e => e.isFile())
        .map(e => join(d, e.name)),
    )
  checkReached([join(dir, STEPS), common, join(dirname(dir), 'loop.yml')], inner)
  for (const f of [join(dir, STEPS), ...inner.filter(f => f.endsWith('.md'))]) if (existsSync(f)) checkText(f, read(f))
  for (const [f, check] of [
    [join(dir, PLAN), checkPlan],
    [join(dir, LEDGER), checkLedger],
  ] as const) {
    if (!score || !existsSync(f)) continue
    const text = read(f)
    checkLines(f, text)
    check(f, text)
    if (f.endsWith(LEDGER)) checkText(f, text)
  }
}

for (const e of list(root)) if (e.isDirectory() && !SKIP.includes(e.name)) checkBusiness(e.name)

if (errors.length) {
  console.error(`loops/ に ${errors.length}件の違反：\n${errors.map(e => `- ${e}`).join('\n')}`)
  process.exit(1)
}
console.log('loops/：違反なし')
