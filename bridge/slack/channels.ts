/**
 * チャンネルの記録：ボットがいるチャンネルの投稿を全部 SQLite（.run/channels.db）に残し、セッションの材料にする。
 * 記録だけではセッションは動かない。セッションは tools/channel-log.ts で読む。
 *
 * - 全文検索は FTS5 の trigram（既定の分け方は日本語を切れないため）。KEEP_DAYS より古いものは消す
 * - 招待されたときと起動時に BACKFILL_DAYS まで遡って取る。止まっていた間の編集・削除は、起動時に直近 RESYNC_DAYS を取り直して拾う
 * - 要るスコープ：channels:history, groups:history, channels:read, groups:read, users:read
 *   イベント：message.channels, message.groups, member_joined_channel
 */

import { Database } from 'bun:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { RUN_DIR } from '../config.ts'

export const DB_PATH = process.env.CHANNELS_DB ?? join(RUN_DIR, 'channels.db')
export const KEEP_DAYS = 90
const BACKFILL_DAYS = 30
const RESYNC_DAYS = 7

export function openDb(readonly = false): Database {
  if (readonly) return new Database(DB_PATH, { readonly: true })
  mkdirSync(dirname(DB_PATH), { recursive: true })
  const db = new Database(DB_PATH, { create: true })
  db.run('PRAGMA journal_mode = WAL')
  db.run(`CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY,
    channel TEXT NOT NULL,
    ts TEXT NOT NULL,
    thread_ts TEXT,
    user TEXT,
    text TEXT NOT NULL DEFAULT '',
    edited INTEGER NOT NULL DEFAULT 0,
    UNIQUE (channel, ts)
  )`)
  db.run('CREATE INDEX IF NOT EXISTS messages_thread ON messages (channel, thread_ts)')
  db.run(`CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    text, content='messages', content_rowid='id', tokenize='trigram')`)
  db.run(`CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts (rowid, text) VALUES (new.id, new.text); END`)
  db.run(`CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts (messages_fts, rowid, text) VALUES ('delete', old.id, old.text); END`)
  db.run(`CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE OF text ON messages BEGIN
    INSERT INTO messages_fts (messages_fts, rowid, text) VALUES ('delete', old.id, old.text);
    INSERT INTO messages_fts (rowid, text) VALUES (new.id, new.text); END`)
  // チャンネルと人の名前（id → 表示名）
  db.run('CREATE TABLE IF NOT EXISTS names (id TEXT PRIMARY KEY, name TEXT NOT NULL)')
  return db
}

// ---------------------------------------------------------------------------
// 表示（tools/channel-log.ts と共有）
// ---------------------------------------------------------------------------

export type Row = {
  channel: string
  ts: string
  thread_ts: string | null
  user: string | null
  text: string
  edited: number
}

const fmtTime = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Tokyo',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
})
export const tsToTime = (ts: string) => fmtTime.format(new Date(Number(ts) * 1000))

export function nameOf(db: Database, id: string | null | undefined): string {
  if (!id) return '?'
  const r = db.query('SELECT name FROM names WHERE id = ?').get(id) as { name: string } | null
  return r?.name ?? id
}

/** Slack の記法をふつうの文にする（<@U1> → @名前、<#C1|x> → #x、<url|label> → label (url)） */
export function plain(db: Database, text: string): string {
  return text
    .replace(/<@([UW][A-Z0-9]+)(?:\|[^>]*)?>/g, (_, id) => `@${nameOf(db, id)}`)
    .replace(/<#([CG][A-Z0-9]+)(?:\|([^>]*))?>/g, (_, id, n) => `#${n || nameOf(db, id)}`)
    .replace(/<!(here|channel|everyone)>/g, '@$1')
    .replace(/<!subteam\^[A-Z0-9]+\|([^>]+)>/g, '$1')
    .replace(/<(https?:[^|>]+)\|([^>]+)>/g, '$2 ($1)')
    .replace(/<(https?:[^>]+)>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

/** スレッドの記録（親が先頭） */
export function threadRows(db: Database, channel: string, thread_ts: string): Row[] {
  return db
    .query(`SELECT channel, ts, thread_ts, user, text, edited FROM messages
    WHERE channel = ? AND (ts = ? OR thread_ts = ?) ORDER BY CAST(ts AS REAL)`)
    .all(channel, thread_ts, thread_ts) as Row[]
}

export function formatRow(db: Database, r: Row, opts: { channel?: boolean } = {}): string {
  const reply = r.thread_ts && r.thread_ts !== r.ts
  const head = [
    `[${tsToTime(r.ts)}]`,
    opts.channel ? `#${nameOf(db, r.channel)}` : '',
    reply ? '  ↳' : '',
    `${nameOf(db, r.user)}:`,
  ]
    .filter(Boolean)
    .join(' ')
  const ids = reply ? `(ts=${r.ts} thread=${r.thread_ts})` : `(ts=${r.ts})`
  return `${head} ${plain(db, r.text)}${r.edited ? '（編集済み）' : ''} ${ids}`
}

// ---------------------------------------------------------------------------
// 記録（slack/inbound.ts が使う）
// ---------------------------------------------------------------------------

/** 記録に使う Slack Web API */
type Client = {
  conversations: {
    info(a: { channel: string }): Promise<any>
    history(a: { channel: string; oldest?: string; cursor?: string; limit?: number }): Promise<any>
    replies(a: { channel: string; ts: string; oldest?: string; cursor?: string; limit?: number }): Promise<any>
  }
  users: {
    info(a: { user: string }): Promise<any>
    conversations(a: { types?: string; cursor?: string; limit?: number; exclude_archived?: boolean }): Promise<any>
  }
  bots: { info(a: { bot: string }): Promise<any> }
}

const RECORDED_SUBTYPES = new Set([undefined, 'file_share', 'bot_message', 'thread_broadcast', 'me_message'])

export class ChannelLog {
  readonly db = openDb()
  private lookups = new Set<string>()
  private upsertStmt = this.db.query(`INSERT INTO messages (channel, ts, thread_ts, user, text, edited)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT (channel, ts) DO UPDATE SET text = excluded.text, thread_ts = excluded.thread_ts, edited = excluded.edited
    WHERE messages.text IS NOT excluded.text`)

  constructor(private client: Client) {
    this.prune()
    setInterval(() => this.prune(), 86400_000).unref?.()
  }

  prune() {
    const cutoff = String(Date.now() / 1000 - KEEP_DAYS * 86400)
    const n = this.db.run('DELETE FROM messages WHERE CAST(ts AS REAL) < CAST(? AS REAL)', [cutoff]).changes
    if (n) console.error(`[channels] pruned ${n} messages older than ${KEEP_DAYS} days`)
  }

  /** チャンネルの message イベント（どの subtype も）を記録に反映する */
  record(channel: string, m: any) {
    try {
      if (m.subtype === 'message_changed') {
        const msg = m.message ?? {}
        if (msg.ts)
          this.db.run('UPDATE messages SET text = ?, edited = 1 WHERE channel = ? AND ts = ?', [
            textOf(msg),
            channel,
            msg.ts,
          ])
        return
      }
      if (m.subtype === 'message_deleted') {
        if (m.deleted_ts) this.db.run('DELETE FROM messages WHERE channel = ? AND ts = ?', [channel, m.deleted_ts])
        return
      }
      if (!RECORDED_SUBTYPES.has(m.subtype)) return
      this.store(channel, m)
      this.learnName(channel, 'channel')
    } catch (e) {
      console.error('[channels] record failed', e)
    }
  }

  private store(channel: string, m: any) {
    const user = m.user ?? (m.bot_id ? `B:${m.bot_id}` : null)
    this.upsertStmt.run(channel, m.ts, m.thread_ts ?? null, user, textOf(m), m.edited ? 1 : 0)
    if (m.user) this.learnName(m.user, 'user')
    else if (m.bot_id) this.learnName(m.bot_id, 'bot', m.username)
    for (const id of String(m.text ?? '').matchAll(/<@([UW][A-Z0-9]+)/g)) this.learnName(id[1]!, 'user')
  }

  /** 名前を引く（プロセスごとに1回、待たない） */
  private learnName(id: string, kind: 'channel' | 'user' | 'bot', hint?: string) {
    const key = kind === 'bot' ? `B:${id}` : id
    if (this.lookups.has(key)) return
    this.lookups.add(key)
    ;(async () => {
      let name: string | undefined
      if (kind === 'channel') name = (await this.client.conversations.info({ channel: id })).channel?.name
      else if (kind === 'user') {
        const u = (await this.client.users.info({ user: id })).user
        name = u?.profile?.display_name || u?.real_name || u?.name
      } else name = hint || (await this.client.bots.info({ bot: id })).bot?.name
      if (name) this.db.run('INSERT OR REPLACE INTO names (id, name) VALUES (?, ?)', [key, name])
    })().catch(e => {
      this.lookups.delete(key)
      console.error(`[channels] name lookup ${key} failed: ${e?.data?.error ?? e}`)
    })
  }

  /**
   * チャンネルの履歴を取り込む。初めてなら BACKFILL_DAYS まで、あれば最後の記録の RESYNC_DAYS 前から。
   * その範囲は Slack の今の内容で上書きし、Slack に無くなったものは消す。
   */
  async backfill(channel: string) {
    const last = this.db.query('SELECT MAX(CAST(ts AS REAL)) AS t FROM messages WHERE channel = ?').get(channel) as {
      t: number | null
    }
    const floor = Date.now() / 1000 - BACKFILL_DAYS * 86400
    const oldest = String(Math.max(last.t ? last.t - RESYNC_DAYS * 86400 : 0, floor))
    const seen = new Set<string>()
    let cursor: string | undefined
    do {
      const r = await this.client.conversations.history({ channel, oldest, cursor, limit: 200 })
      for (const m of r.messages ?? []) {
        if (RECORDED_SUBTYPES.has(m.subtype)) {
          this.store(channel, m)
          seen.add(m.ts)
        }
        // 返信のある親は消されても残る（返信は取る）
        if (m.reply_count) await this.backfillThread(channel, m.ts, seen)
      }
      cursor = r.response_metadata?.next_cursor || undefined
    } while (cursor)

    // 範囲内のスレッドは丸ごと取ったので、seen に無いものは消されたもの
    const stale = (
      this.db
        .query(`SELECT ts FROM messages WHERE channel = ?
      AND CAST(COALESCE(thread_ts, ts) AS REAL) >= CAST(? AS REAL)`)
        .all(channel, oldest) as { ts: string }[]
    ).filter(r => !seen.has(r.ts))
    for (const r of stale) this.db.run('DELETE FROM messages WHERE channel = ? AND ts = ?', [channel, r.ts])
    this.learnName(channel, 'channel')
    console.error(
      `[channels] synced ${channel}: ${seen.size} messages${stale.length ? `, removed ${stale.length}` : ''}`,
    )
  }

  private async backfillThread(channel: string, ts: string, seen: Set<string>) {
    let cursor: string | undefined
    do {
      const r = await this.client.conversations.replies({ channel, ts, cursor, limit: 200 })
      for (const m of r.messages ?? []) {
        if (m.ts === ts || !RECORDED_SUBTYPES.has(m.subtype)) continue
        this.store(channel, m)
        seen.add(m.ts)
      }
      cursor = r.response_metadata?.next_cursor || undefined
    } while (cursor)
  }

  /** ボットがいる全チャンネルを取り込む（起動時） */
  async backfillAll() {
    let cursor: string | undefined
    do {
      const r = await this.client.users.conversations({
        types: 'public_channel,private_channel',
        exclude_archived: true,
        cursor,
        limit: 200,
      })
      for (const c of r.channels ?? []) {
        await this.backfill(c.id).catch(e =>
          console.error(`[channels] backfill ${c.id} failed: ${e?.data?.error ?? e}`),
        )
      }
      cursor = r.response_metadata?.next_cursor || undefined
    } while (cursor)
  }

  /** スレッドの記録（親が先頭） */
  thread(channel: string, thread_ts: string, opts: { afterTs?: string; excludeTs?: string } = {}): Row[] {
    return threadRows(this.db, channel, thread_ts).filter(
      r => r.ts !== opts.excludeTs && (!opts.afterTs || Number(r.ts) > Number(opts.afterTs)),
    )
  }

  /** チャンネルの最新の親投稿（古い順） */
  recentTop(channel: string, limit: number, excludeTs?: string): Row[] {
    return (
      this.db
        .query(`SELECT channel, ts, thread_ts, user, text, edited FROM messages
      WHERE channel = ? AND (thread_ts IS NULL OR thread_ts = ts) AND ts IS NOT ?
      ORDER BY CAST(ts AS REAL) DESC LIMIT ?`)
        .all(channel, excludeTs ?? null, limit) as Row[]
    ).reverse()
  }
}

function textOf(m: any): string {
  let text = String(m.text ?? '')
  const files = (m.files ?? []).map((f: any) => f.name ?? f.title).filter(Boolean)
  if (files.length) text += `${text ? ' ' : ''}[添付: ${files.join(', ')}]`
  return text
}
