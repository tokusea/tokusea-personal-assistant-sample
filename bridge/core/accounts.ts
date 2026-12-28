/**
 * Claude のアカウントの選び方（bridge/accounts.json。先頭が既定）。
 * - 新しいスレッドは、7日枠に余裕がある方で始める。続きは同じアカウントのまま（替えると会話を読み直して枠を使うため）
 * - 上限に当たったアカウントは、リセットまで選ばない
 * - connectors が false のアカウントは、claude.ai の連携（Gmail など）を切って動かす。連携が要ると分かったターンは、
 *   sessions.ts が連携のあるアカウントに移して続ける（linkedAccount）
 * 枠の状態は .run/accounts-state.json に残す（セッションが返す利用上限のイベントから更新する）。
 */

import { writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { BRIDGE_DIR, ROOT_DIR, RUN_DIR, readJson } from '../config.ts'
import { type LimitInfo, type LimitWindow, windowsOf } from './usage.ts'

/** name は記録のキー（変えない）、label は人に見せる名前、dir は CLAUDE_CONFIG_DIR（1つ目は省略） */
export type Account = { name: string; label: string; dir?: string; connectors: boolean }
export const ACCOUNTS: Account[] = readJson<Account[]>(join(BRIDGE_DIR, 'accounts.json'), [
  { name: '1つ目', label: '1つ目', connectors: true },
])

type State = Record<string, { at: number; blockedUntil?: number; windows: Record<string, LimitWindow> }>
const STATE_FILE = process.env.ACCOUNTS_STATE_FILE ?? join(RUN_DIR, 'accounts-state.json')
const UNKNOWN_RESET_MS = 60 * 60_000 // リセット時刻が分からない上限は、1時間だけ避ける
const FIVE_HOUR_BUSY = 0.9

export function noteLimit(account: string, info: LimitInfo) {
  const windows = windowsOf(info)
  const now = Date.now()
  const hit = Object.values(windows).filter(w => w.status === 'rejected')
  const until = Math.max(0, ...hit.map(w => w.resetsAt ?? 0), hit.length ? 0 : (info.resetsAt ?? 0)) * 1000
  const blockedUntil = until > now ? until : now + UNKNOWN_RESET_MS
  const state = readJson<State>(STATE_FILE, {})
  state[account] = { at: now, windows, ...(info.status === 'rejected' ? { blockedUntil } : {}) }
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2))
}

const blockedUntil = (state: State, a: Account) => state[a.name]?.blockedUntil ?? 0

const configDir = (a: Account) => a.dir?.replace(/^~(?=\/)/, homedir())

/** オーナーがこのリポジトリの「信頼」を承認したか。していないと .claude/settings.json の許可が効かない */
function trusted(a: Account): boolean {
  const dir = configDir(a)
  if (!dir) return true
  return !!readJson<any>(join(dir, '.claude.json'), {}).projects?.[ROOT_DIR]?.hasTrustDialogAccepted
}

/** 使うアカウント。current（スレッドの今のアカウント）が空いていればそのまま。全部が上限なら undefined */
export function pickAccount(current?: string): Account | undefined {
  const state = readJson<State>(STATE_FILE, {})
  const now = Date.now()
  const used = (a: Account, w: string) => {
    const x = state[a.name]?.windows[w]
    return x && (x.resetsAt ?? 0) * 1000 > now ? (x.utilization ?? 0) : 0
  }
  const free = ACCOUNTS.filter(a => blockedUntil(state, a) <= now)
  // 信頼の承認がまだのアカウントは、ほかが上限のときだけ使う
  const ready = free.filter(trusted)
  const open = ready.length ? ready : free
  const busy = (a: Account) => Number(used(a, 'five_hour') >= FIVE_HOUR_BUSY)
  return (
    open.find(a => a.name === current) ??
    [...open].sort((a, b) => busy(a) - busy(b) || used(a, 'seven_day') - used(b, 'seven_day'))[0]
  )
}

/** 連携のあるアカウントのうち、いちばん早く使えるもの。waitUntil：上限なら空く時刻（ms） */
export function linkedAccount(): { account: Account; waitUntil?: number } | undefined {
  const state = readJson<State>(STATE_FILE, {})
  const account = ACCOUNTS.filter(a => a.connectors).sort((a, b) => blockedUntil(state, a) - blockedUntil(state, b))[0]
  if (!account) return undefined
  const until = blockedUntil(state, account)
  return { account, waitUntil: until > Date.now() ? until : undefined }
}

/** env をそのアカウントで claude を動かす形にする */
export function accountEnv(account: Account, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...base }
  delete env.CLAUDE_CONFIG_DIR
  delete env.ENABLE_CLAUDEAI_MCP_SERVERS
  const dir = configDir(account)
  if (dir) env.CLAUDE_CONFIG_DIR = dir
  if (!account.connectors) env.ENABLE_CLAUDEAI_MCP_SERVERS = 'false'
  return env
}
