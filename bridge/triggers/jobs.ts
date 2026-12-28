/**
 * 定期実行のジョブの読み込み（scheduler と tools/jobs.ts が使う）。
 * 事業（か目的）ごとに1フォルダ：graph-and-loops/<フォルダ>/schedule.json がいつ動くか（1ジョブか、name 付きの配列）。
 * ジョブ名は <フォルダ>/<何をする>、そのジョブのファイルは graph-and-loops/<ジョブ名>/ に置く（決まりは graph-and-loops/README.md）。
 * graph-and-loops/_config.json は既定の channel と、全 prompt に足す note。1回だけの予定は graph-and-loops/oneshot/。
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Glob, YAML } from 'bun'
import { ROOT_DIR, RUN_DIR } from '../config.ts'

export const JOBS_DIR = join(ROOT_DIR, 'graph-and-loops')
export const CONFIG_FILE = join(JOBS_DIR, '_config.json')
/** 今日の予定（scheduler が書く） */
export const STATE_FILE = join(RUN_DIR, 'schedule-state.json')
/** ジョブごとの前回の結果（scheduler が書く） */
export const RESULTS_FILE = join(RUN_DIR, 'job-results.json')
/** reason：失敗の中身（prompt のジョブは failed・stopped など、command は打ち切り） */
export type Result = { start: number; end?: number; ok?: boolean; code?: number; reason?: string }

export type Window = [string, string]
export type Job = {
  name: string
  /** 何をするジョブか（一行。tools/jobs.ts が出す） */
  about?: string
  prompt?: string
  command?: string[]
  days?: string[]
  /** この日付（YYYY-MM-DD）だけ動く */
  dates?: string[]
  /** 毎月この日（1〜31）だけ動く */
  monthdays?: number[]
  /** この月（1〜12）だけ動く。monthdays と組み合わせる（例：3か月ごと＝months [3,6,9,12]・monthdays [22]） */
  months?: number[]
  /** 新しいスレッドでなく、このスレッド（<chat_id>:<thread_ts>）の続きで動く（prompt のみ） */
  thread?: string
  window?: Window
  /** 1日に複数の時間帯。それぞれで1回（`<name>@<開始>` に分ける） */
  windows?: Window[]
  /** 何分ごとに動くか（command のみ）。無ければ1日1回 */
  every?: number
  /** command のジョブを止めるまでの分（既定 180。0 なら止めない） */
  timeout?: number
  enabled?: boolean
  each?: string
  /** each で当たったもののうち、止めておくもの（`{*}` に入る値。例：["AI-BPO"]） */
  pause?: string[]
  /** each で当たったもののうち、days を変えるもの（`{*}` に入る値 → 曜日。例：{"エンジニア": ["fri"]}） */
  eachDays?: Record<string, string[]>
  /** 既定の channel の代わりに投稿する先 */
  channel?: string
  /** 「⏰ 定期実行」の親投稿を立てず、返答があるときだけチャンネルに直接投稿する（prompt のみ。（返信なし）なら何も出さない） */
  top?: boolean
  /** 同じ daily のジョブは、1日1つのスレッドを共有する（その日の最初の回が立てる） */
  daily?: string
  /** top のとき、返答の代わりにこの一行を親投稿にして、返答はそのスレッドに出す（`{date}` は M/D） */
  title?: string
  /** top のとき、返答の1行目だけを親投稿にして、2行目からはそのスレッドに出す（返答の1行目を短い知らせにする） */
  head?: boolean
  /** top のとき（title・head なし）、親投稿の URL をカード（OGP）で見せる */
  card?: boolean
  /** false なら、graph-and-loops/_config.json の note（「送信の前で止める」の注意）を prompt に付けない（送信まで任せたジョブ） */
  note?: boolean
  /** 読み込んだ graph-and-loops/ の下のフォルダ */
  folder?: string
}
export type JobsConfig = { channel: string; note?: string }

export function loadConfig(): JobsConfig | undefined {
  try {
    return JSON.parse(readFileSync(CONFIG_FILE, 'utf8'))
  } catch (e) {
    console.error(`[jobs] cannot read graph-and-loops/_config.json: ${String(e)}`)
    return undefined
  }
}

/** 書かれたままのジョブ（windows・each は展開前）と、見つかった書き間違い */
export function loadJobs(): { jobs: Job[]; errors: string[] } {
  const jobs: Job[] = []
  const errors: string[] = []
  for (const folder of readdirSync(JOBS_DIR).sort()) {
    const file = join(JOBS_DIR, folder, 'schedule.json')
    if (!existsSync(file)) continue
    let raw: unknown
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'))
    } catch (e) {
      errors.push(`graph-and-loops/${folder}/schedule.json: ${String(e)}`)
      continue
    }
    const list = (Array.isArray(raw) ? raw : [{ name: folder, ...(raw as object) }]) as Job[]
    for (const job of list) {
      if (!job.name) errors.push(`graph-and-loops/${folder}/schedule.json: name のないジョブがある`)
      else if (!job.prompt && !job.command) errors.push(`${job.name}: prompt も command もない`)
      else jobs.push({ ...job, folder })
    }
  }
  const seen = new Set<string>()
  for (const j of jobs) {
    if (seen.has(j.name)) errors.push(`${j.name}: 名前が重なっている`)
    seen.add(j.name)
  }
  errors.push(...graphErrors(jobs))
  return { jobs, errors }
}

const strings = (v: unknown): string[] =>
  typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : []

/**
 * 流れの定義（graph.yml）と実物のずれ。担当のジョブが過不足なく載っているか、書いたファイルがあるかを見る。
 * 担当：graph-and-loops/<フォルダ>/ に置けばそのフォルダの全部、<フォルダ>/<ジョブ>/ に置けばそのジョブと <ジョブ>-… だけ。
 */
export function graphErrors(jobs: { name: string }[], root = ROOT_DIR): string[] {
  return [...new Glob('graph-and-loops/**/graph.yml').scanSync({ cwd: root })].sort().flatMap(file => {
    let values: string[]
    try {
      values = strings(YAML.parse(readFileSync(join(root, file), 'utf8')))
    } catch (e) {
      return [`${file}: ${String(e)}`]
    }
    const dir = file.slice('graph-and-loops/'.length, -'/graph.yml'.length)
    const own = (n: string) => (dir.includes('/') ? n === dir || n.startsWith(`${dir}-`) : n.startsWith(`${dir}/`))
    const written = new Set(values.filter(own))
    const actual = new Set(jobs.map(j => j.name).filter(own))
    return [
      ...[...actual].filter(n => !written.has(n)).map(n => `${file}: ${n} が載っていない`),
      ...[...written].filter(n => !actual.has(n)).map(n => `${file}: ${n} は schedule.json にない`),
      ...values
        .filter(v => /^(graph-and-loops|memory)\//.test(v) && !existsSync(join(root, v)))
        .map(v => `${file}: ${v} がない`),
    ]
  })
}

/** windows を時間帯ごとのジョブ `<name>@<開始>` に分ける */
export function expandWindows(jobs: Job[]): Job[] {
  return jobs.flatMap(job => {
    if (!job.windows) return [job]
    return job.windows.map(w => ({ ...job, name: `${job.name}@${w[0]}`, window: w, windows: undefined }))
  })
}

/**
 * each（ルートからの glob、`*` は1つ）を、当たったものごとのジョブに分ける。
 * name と prompt の `{*}` を当たった部分で置き換える（例：projects/<*>/plan.md → プロジェクトごと）。
 * pause に入れた値のジョブは enabled: false にする（一覧には「止めている」と出る）。
 * eachDays に入れた値のジョブは、days をその曜日に置き換える。
 */
export function expandEach(jobs: Job[]): Job[] {
  return jobs.flatMap(job => {
    if (!job.each) return [job]
    const [pre, post] = job.each.split('*') as [string, string]
    const matches = [...new Glob(job.each).scanSync({ cwd: ROOT_DIR })]
      .map(p => p.slice(pre.length, p.length - post.length))
      .sort()
    return matches.map(m => ({
      ...job,
      name: job.name.replaceAll('{*}', m),
      prompt: job.prompt?.replaceAll('{*}', m),
      ...(job.pause?.includes(m) ? { enabled: false } : {}),
      ...(job.eachDays?.[m] ? { days: job.eachDays[m] } : {}),
    }))
  })
}

/** scheduler が動かす形のジョブ */
export const expand = (jobs: Job[]) => expandEach(expandWindows(jobs))
