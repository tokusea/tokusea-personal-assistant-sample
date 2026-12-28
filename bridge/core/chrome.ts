/**
 * Chrome のロックはサイトごと。同じサイトを操作できるのは一度に1セッションだけで、違うサイトなら並べて動ける。
 * Chrome のツールの前にフック（tools/chrome-lock.ts）がローカル API 経由でロックを取り、
 * そのセッションのターンが終わると sessions.ts が離す。
 *
 * - navigate はその URL のサイトのロックを取る。ほかのツール（と back・forward）は、そのセッションが最後に navigate したサイトのロックを取る
 *   （ターンをまたいで、開いたままのタブを操作するときのため）。まだどこにも navigate していなければロックしない
 * - 待つ前に、そのセッションが持っているロックを全部離す（互いに相手のサイトを待って止まらないように）
 */

/** ロックを待つ上限。フックの timeout（秒）はこれより長くする */
export const CHROME_WAIT_MS = 2 * 60 * 60 * 1000
/** chrome-lock フックの timeout（秒）。.claude/settings.json の値もこれに揃える */
export const CHROME_HOOK_TIMEOUT_S = 9000

type Waiter = { key: string; grant: () => void }

/** サイト → 持っているセッション */
const holders = new Map<string, string>()
/** サイト → 待っているセッション */
const waiters = new Map<string, Waiter[]>()
/** セッション → 最後に navigate したサイト */
const lastSite = new Map<string, string>()
/** セッション → ロック待ちに入ったときに呼ぶもの（onChromeWait） */
const waitListeners = new Map<string, Set<() => void>>()

/** `key` がロック待ちに入ったら fn を呼ぶ（もう待っていればすぐ呼ぶ）。返り値を呼ぶとやめる */
export function onChromeWait(key: string, fn: () => void): () => void {
  if ([...waiters.values()].some(q => q.some(w => w.key === key))) fn()
  const set = waitListeners.get(key) ?? new Set()
  waitListeners.set(key, set)
  set.add(fn)
  return () => {
    set.delete(fn)
    if (!set.size && waitListeners.get(key) === set) waitListeners.delete(key)
  }
}

// 2段目のドメインが組織の種類を表す国（example.co.jp など）
const SECOND_LEVEL = new Set(['co', 'or', 'ne', 'ac', 'go', 'ed', 'lg', 'gr', 'com', 'net', 'org', 'gov', 'edu'])

// サブドメインごとに別のサービスなので、ホスト名まで含めて分けるドメイン（mail.google.com と docs.google.com は並べて動ける）
const SPLIT_BY_HOST = new Set(['google.com'])

/** URL をロックの単位（登録ドメイン。SPLIT_BY_HOST だけはホスト名。www.example.com なら example.com）にする。URL でなければ undefined */
export function siteOf(raw: string): string | undefined {
  let host: string
  try {
    host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`).hostname.toLowerCase()
  } catch {
    return undefined
  }
  // navigate の back・forward など、ドットの無いものはサイトとして扱わない（localhost だけ別）
  if (!host.includes('.')) return host === 'localhost' ? host : undefined
  if (/^[\d.]+$/.test(host)) return host
  const labels = host.split('.')
  const n = labels.length >= 3 && labels.at(-1)!.length === 2 && SECOND_LEVEL.has(labels.at(-2)!) ? 3 : 2
  const domain = labels.slice(-n).join('.')
  return SPLIT_BY_HOST.has(domain) ? host : domain
}

/**
 * `key` が Chrome のツールを使えるようになったら解決する。url は navigate の行き先（ほかのツールでは無し）。
 * 待たせた相手（holder）とサイトを onWait で知らせる。timeoutMs を過ぎたら reject
 */
export function acquireChrome(
  key: string,
  url: string | undefined,
  timeoutMs: number,
  onWait?: (holder: string, site: string) => void,
): Promise<void> {
  const site = (url && siteOf(url)) || lastSite.get(key)
  if (!site) return Promise.resolve()
  lastSite.set(key, site)
  const holder = holders.get(site)
  if (!holder || holder === key) {
    holders.set(site, key)
    return Promise.resolve()
  }
  releaseChrome(key)
  onWait?.(holder, site)
  return new Promise((res, rej) => {
    const queue = waiters.get(site) ?? []
    waiters.set(site, queue)
    const w: Waiter = {
      key,
      grant: () => {
        clearTimeout(t)
        res()
      },
    }
    const t = setTimeout(() => {
      const i = queue.indexOf(w)
      if (i >= 0) queue.splice(i, 1)
      rej(new Error('timeout'))
    }, timeoutMs)
    queue.push(w)
    for (const fn of waitListeners.get(key) ?? []) fn()
  })
}

/** `key` が持っているロックを全部離し、それぞれ次に待っているセッションに渡す */
export function releaseChrome(key: string) {
  for (const [site, holder] of [...holders]) {
    if (holder !== key) continue
    const next = waiters.get(site)?.shift()
    if (next) {
      holders.set(site, next.key)
      console.error(`[chrome] ${site}: ${key} -> ${next.key}`)
      next.grant()
    } else {
      holders.delete(site)
    }
  }
}
