#!/usr/bin/env bun
/**
 * Daily report of the Claude usage limits, posted to the notify channel
 * (`channel` in graph-and-loops/_config.json). Run by the scheduler (graph-and-loops/secretary/schedule.json).
 *
 *   bun graph-and-loops/secretary/usage-report/run.ts [--dry-run]
 *
 * Reads .run/usage.jsonl (written by core/usage.ts) for today, and asks for
 * the current state once with a tiny Haiku call so the numbers are fresh even
 * on a day with no session. The cost is the API list price equivalent that
 * Claude Code reports — a relative weight, not a bill (the subscription pays).
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { notifyChannel, SLACK_BOT_TOKEN } from '../../../bridge/config.ts'
import { ACCOUNTS, type Account, accountEnv } from '../../../bridge/core/accounts.ts'
import {
  type LimitInfo,
  type LimitWindow,
  pct,
  resetText,
  USAGE_FILE,
  windowLabel,
  windowsOf,
} from '../../../bridge/core/usage.ts'
import { DB_PATH, openDb } from '../../../bridge/slack/channels.ts'

const KEEP_DAYS = 90
const TOP = 3
const dryRun = process.argv.includes('--dry-run')

type Rec = {
  t: string
  kind: 'limit' | 'turn'
  key: string
  account?: string
  status?: string
  type?: string
  windows?: Record<string, LimitWindow>
  cost?: number
  models?: Record<string, { in: number; out: number; cacheRead: number; cacheCreate: number; cost: number }>
}

const jstDate = (d: Date) => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(d)
const today = jstDate(new Date())

// ---------- read (and drop records older than KEEP_DAYS) ----------

let recs: Rec[] = []
if (existsSync(USAGE_FILE)) {
  const cutoff = Date.now() - KEEP_DAYS * 86400_000
  const lines = readFileSync(USAGE_FILE, 'utf8').split('\n').filter(Boolean)
  const kept = lines.filter(l => {
    try {
      const r = JSON.parse(l) as Rec
      recs.push(r)
      return Date.parse(r.t) >= cutoff
    } catch {
      return false
    }
  })
  if (!dryRun && kept.length < lines.length) writeFileSync(USAGE_FILE, kept.map(l => `${l}\n`).join(''))
  // total_cost_usd is the session's running total (it carries over on --resume), so turn it
  // into this turn's share: the difference from the same thread's previous turn.
  const last = new Map<string, number>()
  for (const r of recs) {
    if (r.kind !== 'turn') continue
    const sum = r.cost ?? 0
    const prev = last.get(r.key) ?? 0
    r.cost = sum >= prev ? sum - prev : sum
    last.set(r.key, sum)
  }
  recs = recs.filter(r => jstDate(new Date(r.t)) === today)
}

// ---------- current state: one tiny call ----------

async function probe(account: Account): Promise<Record<string, LimitWindow> | undefined> {
  const dir = mkdtempSync(join(tmpdir(), 'usage-probe-')) // no CLAUDE.md to load
  try {
    const env = accountEnv(account, process.env)
    for (const k of Object.keys(env)) if (k.startsWith('SLACK_')) delete env[k]
    const p = Bun.spawn(
      [
        'claude',
        '-p',
        'OK とだけ返して',
        '--output-format',
        'stream-json',
        '--verbose',
        '--model',
        'claude-haiku-5-5',
        '--tools',
        '',
        '--no-session-persistence',
      ],
      { cwd: dir, env, stdout: 'pipe', stderr: 'pipe' },
    )
    const out = await new Response(p.stdout).text()
    await p.exited
    for (const l of out.split('\n')) {
      try {
        const ev = JSON.parse(l)
        if (ev.type === 'rate_limit_event') return windowsOf(ev.rate_limit_info as LimitInfo)
      } catch {}
    }
  } catch (e) {
    console.error(`probe failed: ${String(e)}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  return undefined
}

const nameOf = (r: Rec) => r.account ?? ACCOUNTS[0]!.name
const lastWindows = (a: Account) => [...recs].reverse().find(r => r.kind === 'limit' && nameOf(r) === a.name)?.windows
const now = await Promise.all(ACCOUNTS.map(async a => ({ a, windows: (await probe(a)) ?? lastWindows(a) })))

// ---------- labels for threads ----------

const db = existsSync(DB_PATH) ? openDb(true) : undefined
function label(key: string): string {
  const [channel, ts] = key.split(':')
  const row = db?.query('SELECT text FROM messages WHERE channel = ? AND ts = ?').get(channel!, ts!) as
    | { text: string }
    | undefined
  const text = (row?.text ?? '')
    .replace(/<@[A-Z0-9]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  const time = ts ? new Date(Number(ts) * 1000).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }) : ''
  return `${time} ${text ? text.slice(0, 24) : key}`
}

// ---------- build ----------

// Kept to a few lines on purpose (the user asked for a short report).
const nowSec = Date.now() / 1000
const rateOf = (windows: Record<string, LimitWindow> | undefined) => {
  const rate: string[] = []
  for (const [name, w] of Object.entries(windows ?? {})) {
    let x = `${windowLabel(name)} ${pct(w.utilization)}`
    // Pace over the 7-day window: utilization so far ÷ time elapsed × whole window.
    if (name === 'seven_day' && w.resetsAt) {
      const elapsed = 7 * 86400 - (w.resetsAt - nowSec)
      const proj =
        w.utilization !== undefined && elapsed > 86400 ? `見込み ${pct((w.utilization * 7 * 86400) / elapsed)}・` : ''
      x += `（${proj}${resetText(w.resetsAt)} リセット）`
    }
    rate.push(x)
  }
  return rate.length ? rate.join('・') : '取れず'
}

const limits = recs.filter(r => r.kind === 'limit')
const peak5 = Math.max(-1, ...limits.map(r => r.windows?.five_hour?.utilization ?? -1))
const hits = limits.filter(r => r.status === 'rejected')

const turns = recs.filter(r => r.kind === 'turn')
const byKey = new Map<string, number>()
for (const r of turns) byKey.set(r.key, (byKey.get(r.key) ?? 0) + (r.cost ?? 0))
const total = turns.reduce((s, r) => s + (r.cost ?? 0), 0)

const lines: string[] = [`📊 Claude 利用状況（${today}）`]
for (const { a, windows } of now) lines.push(`- 利用率${now.length > 1 ? ` ${a.label}` : ''}：${rateOf(windows)}`)
const hitText = hits.length ? `上限到達 ${hits.length}回` : '上限到達なし'
const peakText = peak5 < 0 ? '?' : pct(peak5)
lines.push(`- 今日：ピーク ${peakText}・${hitText}・${byKey.size}スレッド ${turns.length}回・$${Math.round(total)}`)
for (const [key, cost] of [...byKey].sort((a, b) => b[1] - a[1]).slice(0, TOP)) {
  const share = total ? ` ${Math.round((cost / total) * 100)}%` : ''
  lines.push(`  - $${Math.round(cost)}${share} ${label(key)}`)
}
const text = lines.join('\n')

// ---------- post ----------

const channel = notifyChannel()
if (dryRun || !channel || !SLACK_BOT_TOKEN) {
  console.log(text)
  if (!dryRun) console.error('channel or SLACK_BOT_TOKEN missing: not posted')
} else {
  const r = await fetch('https://slack.com/api/chat.postMessage', {
    method: 'POST',
    headers: { Authorization: `Bearer ${SLACK_BOT_TOKEN}`, 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ channel, text }),
  }).then(r => r.json() as Promise<{ ok: boolean; error?: string }>)
  if (!r.ok) {
    console.error(`chat.postMessage failed: ${r.error}`)
    process.exit(1)
  }
  console.log('posted')
}
