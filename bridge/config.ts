// bridge と tools/ が共有するパスと設定。読み込んでも終了しない（必須設定の確認は main.ts）。

import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

export const BRIDGE_DIR = import.meta.dir
/** リポジトリのルート。セッションはふつうここで動く */
export const ROOT_DIR = dirname(BRIDGE_DIR)
/** コミットしない実行時の状態（チャンネルの記録、添付、定期実行の状態など） */
export const RUN_DIR = join(BRIDGE_DIR, '.run')
/** スレッドとセッションの対応表（コミットしない） */
export const THREADS_FILE = process.env.THREADS_FILE ?? join(BRIDGE_DIR, 'threads.json')

/** JSON ファイルを読む。無い・壊れているときは fallback */
export function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

const list = (v: string | undefined) =>
  (v ?? '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)

export const SLACK_BOT_TOKEN = process.env.SLACK_BOT_TOKEN ?? ''
export const SLACK_APP_TOKEN = process.env.SLACK_APP_TOKEN ?? ''
/** セッションを動かせる人 */
export const ALLOWED_USERS = new Set(list(process.env.SLACK_ALLOWED_USERS))
/** @メンションなしで、許可された人の投稿をすべて扱うチャンネル */
export const OPEN_CHANNELS = new Set(list(process.env.SLACK_OPEN_CHANNELS))
/** 許可リスト外の人の投稿も扱うチャンネル（始まり方はほかと同じ。ツールの許可は許可された人だけ） */
export const PUBLIC_CHANNELS = new Set(list(process.env.SLACK_PUBLIC_CHANNELS))
/**
 * 許可リスト外でも、そのチャンネルのセッションのあるスレッド（ボットが出てきているスレッド）でなら話せる人。
 * `<チャンネルID>:<ユーザーID>` をカンマ区切り（SLACK_THREAD_GUESTS）
 */
export const THREAD_GUESTS = new Set(list(process.env.SLACK_THREAD_GUESTS))
/** セッションが mcp__slack__ask_bot で頼む先の、別の Slack ボットのユーザー ID（空なら使えない） */
export const ASK_BOT_USER_ID = process.env.ASK_BOT_USER_ID ?? ''

/** bridge が自分から投稿する先（定期実行・利用上限の知らせ）。graph-and-loops/_config.json の channel */
export function notifyChannel(): string | undefined {
  return readJson<{ channel?: string }>(join(ROOT_DIR, 'graph-and-loops', '_config.json'), {}).channel
}

/**
 * 自分の作業場所を持つチャンネル（workspaces.json）。新しいスレッドは dir で動き、
 * prompt のファイルをシステムプロンプトに足し、このリポジトリとほかのセッションのログは見せない。
 */
export type Workspace = { name: string; dir: string; prompt: string }

export function workspaceFor(channel: string): Workspace | undefined {
  const w = readJson<any>(join(ROOT_DIR, 'workspaces.json'), {}).channels?.[channel]
  if (!w?.dir) return undefined
  return {
    name: w.name ?? channel,
    dir: resolve(ROOT_DIR, w.dir),
    prompt: w.prompt ? resolve(ROOT_DIR, w.prompt) : '',
  }
}
