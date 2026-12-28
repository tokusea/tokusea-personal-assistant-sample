/**
 * Claude の利用上限の記録と知らせ。
 * `claude -p` のターンごとに、利用上限の状態（5時間枠・7日枠の利用率とリセット時刻）と、
 * 終わりのトークン数・費用を .run/usage.jsonl に足す（日次の報告は graph-and-loops/secretary/usage-report/run.ts が読む）。
 * しきい値を超えたか状態が allowed 以外になったら、枠（リセット）ごとに1回だけ知らせる。
 * 利用率はアカウント全体（手元の Claude Code や claude.ai の分も入る）。
 */

import { appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { RUN_DIR, readJson } from '../config.ts'

export const USAGE_FILE = join(RUN_DIR, 'usage.jsonl')
const ALERTS_FILE = join(RUN_DIR, 'usage-alerts.json')

export type LimitWindow = { utilization?: number; resetsAt?: number; status?: string }
export type LimitInfo = {
  status?: string
  rateLimitType?: string
  resetsAt?: number
  unifiedWindows?: Record<string, LimitWindow>
}

/** 知らせる利用率（0〜1）。枠ごと。ほかの枠は default */
const THRESHOLDS: Record<string, number[]> = { five_hour: [0.8], seven_day: [0.5, 0.8], default: [0.8] }

export const WINDOW_LABEL: Record<string, string> = { five_hour: '5時間枠', seven_day: '7日枠' }
export const windowLabel = (w: string) => WINDOW_LABEL[w] ?? w

let alertHook: ((text: string) => Promise<void>) | undefined
export function setUsageAlert(fn: (text: string) => Promise<void>) {
  alertHook = fn
}

const append = (rec: object) => {
  try {
    appendFileSync(USAGE_FILE, `${JSON.stringify({ t: new Date().toISOString(), ...rec })}\n`)
  } catch (e) {
    console.error(`[usage] cannot write: ${String(e)}`)
  }
}

/** イベントの枠の一覧。上限に達したときは unifiedWindows が無いことがあり、そのときは最上位の枠を使う */
export function windowsOf(info: LimitInfo): Record<string, LimitWindow> {
  const w: Record<string, LimitWindow> = { ...(info.unifiedWindows ?? {}) }
  if (info.rateLimitType && !w[info.rateLimitType]) {
    w[info.rateLimitType] = { status: info.status, resetsAt: info.resetsAt }
  }
  return w
}

/** account：bridge/accounts.json の name（1つ目の古い記録には無い） */
export function recordLimit(key: string, info: LimitInfo, account: { name: string; label: string }) {
  const windows = windowsOf(info)
  append({ kind: 'limit', key, account: account.name, status: info.status, type: info.rateLimitType, windows })
  checkAlerts(key, windows, account)
}

export function recordTurn(key: string, result: any, account: string) {
  const models: Record<string, object> = {}
  for (const [m, u] of Object.entries<any>(result?.modelUsage ?? {})) {
    models[m] = {
      in: u.inputTokens ?? 0,
      out: u.outputTokens ?? 0,
      cacheRead: u.cacheReadInputTokens ?? 0,
      cacheCreate: u.cacheCreationInputTokens ?? 0,
      cost: u.costUSD ?? 0,
    }
  }
  append({
    kind: 'turn',
    key,
    account,
    cost: result?.total_cost_usd ?? 0,
    durationMs: result?.duration_ms ?? 0,
    isError: !!result?.is_error,
    models,
  })
}

// ---------------------------------------------------------------------------
// 知らせ
// ---------------------------------------------------------------------------

/** "<枠>:<resetsAt>:<アカウント>" → その枠で知らせ済みのもの（しきい値は "80"、状態は "status:<status>"） */
type Alerted = Record<string, string[]>

const fmtTime = new Intl.DateTimeFormat('ja-JP', {
  timeZone: 'Asia/Tokyo',
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
})
export const resetText = (s?: number) => (s ? fmtTime.format(new Date(s * 1000)) : '不明')
export const pct = (u?: number) => (u === undefined ? '?' : `${Math.round(u * 100)}%`)

function checkAlerts(key: string, windows: Record<string, LimitWindow>, account: { name: string; label: string }) {
  const alerted = readJson<Alerted>(ALERTS_FILE, {})
  const msgs: string[] = []
  for (const [name, w] of Object.entries(windows)) {
    const id = `${name}:${w.resetsAt ?? '?'}:${account.name}`
    alerted[id] ??= []
    const sent = alerted[id]
    const label = `Claude ${account.label} の${windowLabel(name)}（リセット ${resetText(w.resetsAt)}）`
    if (w.status && w.status !== 'allowed' && !sent.includes(`status:${w.status}`)) {
      sent.push(`status:${w.status}`)
      msgs.push(
        w.status === 'rejected'
          ? `🛑 ${label}の上限に達しました。ほかのアカウントが空いていればそちらで続け、なければリセットのあと自動で続けます`
          : `⚠️ ${label}が警告の状態（${w.status}）になりました。利用率 ${pct(w.utilization)}`,
      )
    }
    if (w.utilization === undefined) continue
    const crossed = (THRESHOLDS[name] ?? THRESHOLDS.default!).filter(
      th => w.utilization! >= th && !sent.includes(String(Math.round(th * 100))),
    )
    if (crossed.length) {
      for (const th of crossed) sent.push(String(Math.round(th * 100)))
      msgs.push(`⚠️ ${label}の利用率が ${pct(w.utilization)} になりました`)
    }
  }
  if (!msgs.length) return
  // リセットから1週間以上たった枠は忘れる
  const cutoff = Date.now() / 1000 - 8 * 86400
  for (const id of Object.keys(alerted)) {
    const r = Number(id.split(':')[1])
    if (r && r < cutoff) delete alerted[id]
  }
  writeFileSync(ALERTS_FILE, JSON.stringify(alerted, null, 2))
  const text = `${msgs.join('\n')}\n（このときのセッション: ${key}）`
  console.error(`[usage] alert: ${text}`)
  alertHook?.(text).catch(e => console.error(`[usage] alert post failed: ${String(e)}`))
}
