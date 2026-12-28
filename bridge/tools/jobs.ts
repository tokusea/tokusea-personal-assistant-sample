#!/usr/bin/env bun
// 定期実行のジョブの一覧（いつ動くか、今日の予定、前回の結果）と、schedule.json の書き間違い。書き間違いがあれば exit 1。
//   bun bridge/tools/jobs.ts [--all]   （--all：日付の過ぎた1回だけの予定も出す）

import { readJson } from '../config.ts'
import { expand, type Job, loadJobs, RESULTS_FILE, type Result, STATE_FILE, type Window } from '../triggers/jobs.ts'

const all = process.argv.includes('--all')
const state = readJson(STATE_FILE, { date: '', planned: {} as Record<string, number>, done: [] as string[] })
const results = readJson<Record<string, Result>>(RESULTS_FILE, {})
const now = new Date()
const today = now.toLocaleDateString('sv-SE')
const hhmm = (t: number) => new Date(t).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
const md = (t: number) =>
  new Date(t).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })

// 毎時のように同じ分で並ぶ時間帯は「08:00〜20:00 の毎時」とまとめる
function windowsText(ws: Window[]): string {
  const hs = ws.map(w => w[0])
  const hourly =
    hs.length > 3 &&
    hs.every((h, i) => h.endsWith(':00') && (i === 0 || Number(h.slice(0, 2)) - Number(hs[i - 1]!.slice(0, 2)) === 1))
  return hourly ? `${hs[0]}〜${hs.at(-1)} の毎時` : hs.join('・')
}

const DAY: Record<string, string> = { sun: '日', mon: '月', tue: '火', wed: '水', thu: '木', fri: '金', sat: '土' }

function when(j: Job): string {
  const parts: string[] = []
  if (j.monthdays) parts.push(`${j.months ? `${j.months.join('・')}月の` : '毎月'}${j.monthdays.join('・')}日`)
  else if (j.dates)
    parts.push(j.dates.length > 3 ? `${j.dates[0]}〜${j.dates.at(-1)}の${j.dates.length}日` : j.dates.join('・'))
  else
    parts.push(
      j.days ? (j.days.join(',') === 'mon,tue,wed,thu,fri' ? '平日' : j.days.map(d => DAY[d] ?? d).join('・')) : '毎日',
    )
  if (j.every) parts.push(`${j.every}分ごと${j.window ? `（${j.window.join('〜')}）` : ''}`)
  else if (j.windows) parts.push(windowsText(j.windows))
  else if (j.window) parts.push(j.window.join('〜'))
  if (j.enabled === false) parts.push('止めている')
  return parts.join(' ')
}

function result(r: Result): string {
  if (r.end === undefined) return `実行中（${Math.round((now.getTime() - r.start) / 60_000)}分）`
  if (r.ok) return 'OK'
  return `失敗（${r.reason ?? `exit ${r.code}`}）`
}

// 時間帯や each で分かれたジョブは、今日の次の予定・いちばん新しい結果・失敗しているものだけを出す
function status(j: Job): string {
  const names = expand([j]).map(x => x.name)
  const out: string[] = []
  const next = names
    .map(n => (state.date === today && !state.done.includes(n) ? state.planned[n] : undefined))
    .filter((t): t is number => t !== undefined)
    .sort((x, y) => x - y)[0]
  if (next) out.push(`次 ${hhmm(next)}`)
  const rs = names
    .filter(n => results[n])
    .map(n => [n, results[n]!] as const)
    .sort((x, y) => y[1].start - x[1].start)
  const label = (n: string) =>
    names.length > 1 ? `${n.replace(j.name.replace('{*}', ''), '').replace(/^@(.*)/, '$1の回')} ` : ''
  if (rs[0]) out.push(`前回 ${label(rs[0][0])}${md(rs[0][1].start)} ${result(rs[0][1])}`)
  for (const [n, r] of rs.slice(1)) if (r.end === undefined || !r.ok) out.push(`${label(n)}${md(r.start)} ${result(r)}`)
  return out.join(' / ')
}

const { jobs, errors } = loadJobs()
let folder = ''
for (const j of jobs) {
  if (!all && j.dates?.length && j.dates.every(d => d < today)) continue
  if (j.folder !== folder) {
    folder = j.folder!
    console.log(`\ngraph-and-loops/${folder}/`)
  }
  const kind = j.command ? 'command' : 'prompt'
  const s = status(j)
  console.log(`  - ${j.name}（${kind}）${when(j)}${s ? `｜${s}` : ''}`)
  if (j.about) console.log(`    ${j.about}`)
}
if (errors.length) {
  console.log(`\n問題:\n${errors.map(e => `  - ${e}`).join('\n')}`)
  process.exit(1)
}
