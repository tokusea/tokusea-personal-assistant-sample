/**
 * 定期実行のジョブの読み込み（scheduler と tools/jobs.ts が使う）。
 * 事業（か目的）ごとに1フォルダ：loops/<フォルダ>/loop.yml に、流れと動く時刻（schedule）を書く。
 * 同じフォルダでもゴールが違うものは loops/<フォルダ>/<ジョブ>/loop.yml に分け、両方を合わせて読む。
 * loop.yml に schedule のないフォルダは schedule.json を読む（1回だけの予定の loops/oneshot/ だけ）。
 * ジョブ名は <フォルダ>/<何をする>、そのジョブのファイルは loops/<ジョブ名>/ に置く（決まりは loops/README.md）。
 * loops/_config.json は既定の channel。1回だけの予定は loops/oneshot/。
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Glob, YAML } from 'bun'
import { ROOT_DIR, RUN_DIR } from '../config.ts'

export const JOBS_DIR = join(ROOT_DIR, 'loops')
export const CONFIG_FILE = join(JOBS_DIR, '_config.json')
/** 今日の予定（scheduler が書く） */
export const STATE_FILE = join(RUN_DIR, 'schedule-state.json')
/** ジョブごとの前回の結果（scheduler が書く） */
export const RESULTS_FILE = join(RUN_DIR, 'job-results.json')
/**
 * reason：失敗の中身（prompt のジョブは failed・stopped など、command は打ち切り）。
 * key：動かしたセッションのキー、again：再起動で途切れた回のやり直しか（どちらも scheduler の recover が使う）
 */
export type Result = {
  start: number
  end?: number
  ok?: boolean
  code?: number
  reason?: string
  key?: string
  again?: boolean
}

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
  /** loop.yml に doc を書かず、job の名前から決めた手順（あるかを確かめる） */
  doc?: string
  /** 読み込んだ loops/ の下のフォルダ */
  folder?: string
}
export type JobsConfig = { channel: string }

export function loadConfig(): JobsConfig | undefined {
  try {
    return JSON.parse(readFileSync(CONFIG_FILE, 'utf8'))
  } catch (e) {
    console.error(`[jobs] cannot read loops/_config.json: ${String(e)}`)
    return undefined
  }
}

/** loop.yml の1項目のうち、時刻のあるもの（loops・feeds など、どの見出しの下でもよい） */
type LoopEntry = {
  job?: unknown
  what?: string
  /** 読む手順。書かなければ loops/<job>/手順.md */
  doc?: string
  command?: string[]
  /** 止めている理由。あれば動かさない */
  stopped?: string
  /** いつ・どこに出すか（Job の days・window・channel など） */
  schedule?: Partial<Job>
}

/** loop.yml に書いたジョブ。schedule が1つもなければ空（そのフォルダは schedule.json を読む） */
export function loopJobs(file: string, content: unknown): Job[] {
  return Object.values((content ?? {}) as Record<string, unknown>).flatMap(section => {
    if (!section || typeof section !== 'object' || Array.isArray(section)) return []
    return Object.entries(section as Record<string, LoopEntry | null>).flatMap(([title, e]) => {
      if (!e?.schedule) return []
      const about = e.stopped ? `（停止中：${e.stopped}）${e.what ?? ''}` : e.what
      const name = typeof e.job === 'string' ? e.job : ''
      const written = e.schedule.prompt || e.schedule.command
      const doc = e.doc ?? (name && !written ? `loops/${name}/手順.md` : undefined)
      const run = e.command
        ? { command: e.command }
        : doc
          ? {
              prompt: `${file} の「${title}」と ${doc} を読んで、その手順で今回の分を進めて（定期実行です。人は見ていません）${e.what ? `\nやること：${e.what}` : ''}`,
              top: true,
            }
          : {}
      return [
        {
          name,
          about,
          ...run,
          ...(run.prompt && !e.doc ? { doc } : {}),
          ...e.schedule,
          ...(e.stopped ? { enabled: false } : {}),
        },
      ]
    })
  })
}

/** フォルダのジョブ。loop.yml（1段下のものも）に schedule があればそこから、なければ schedule.json から */
function readFolder(folder: string): { file: string; list: Job[] } | undefined {
  // Bun の Glob は「/」の入った波かっこを読めないので、2回に分ける
  const files = ['loop.yml', '*/loop.yml'].flatMap(g =>
    [...new Glob(g).scanSync({ cwd: join(JOBS_DIR, folder) })].sort(),
  )
  const list = files.flatMap(f => {
    const own = `loops/${folder}/${f}`
    try {
      return loopJobs(own, YAML.parse(readFileSync(join(ROOT_DIR, own), 'utf8')))
    } catch {
      return [] // 書き間違いは loopErrors が知らせる
    }
  })
  if (list.length) return { file: `loops/${folder}/loop.yml`, list }
  const file = `loops/${folder}/schedule.json`
  if (!existsSync(join(ROOT_DIR, file))) return undefined
  const raw: unknown = JSON.parse(readFileSync(join(ROOT_DIR, file), 'utf8'))
  return { file, list: (Array.isArray(raw) ? raw : [{ name: folder, ...(raw as object) }]) as Job[] }
}

/** 書かれたままのジョブ（windows・each は展開前）と、見つかった書き間違い */
export function loadJobs(): { jobs: Job[]; errors: string[] } {
  const jobs: Job[] = []
  const errors: string[] = []
  const folders = readdirSync(JOBS_DIR, { withFileTypes: true }).filter(d => d.isDirectory())
  for (const folder of folders.map(d => d.name).sort()) {
    let found: ReturnType<typeof readFolder>
    try {
      found = readFolder(folder)
    } catch (e) {
      errors.push(`loops/${folder}/schedule.json: ${String(e)}`)
      continue
    }
    for (const job of found?.list ?? []) {
      if (!job.name) errors.push(`${found!.file}: 名前（job・name）のないジョブがある`)
      else if (!job.prompt && !job.command) errors.push(`${job.name}: prompt も command もない`)
      else {
        if (job.doc && !existsSync(join(ROOT_DIR, job.doc))) errors.push(`${job.name}: ${job.doc} がない`)
        jobs.push({ ...job, folder })
      }
    }
  }
  const seen = new Set<string>()
  for (const j of jobs) {
    if (seen.has(j.name)) errors.push(`${j.name}: 名前が重なっている`)
    seen.add(j.name)
  }
  errors.push(...loopErrors(jobs))
  return { jobs, errors }
}

const strings = (v: unknown): string[] =>
  typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : []

/**
 * 流れの定義（loop.yml）と実物のずれ。担当のジョブが過不足なく載っているか、書いたファイルがあるかを見る。
 * 担当：<フォルダ>/<ジョブ>/ に置けばそのジョブと <ジョブ>-… だけ、loops/<フォルダ>/ に置けばそのフォルダの残り全部。
 */
export function loopErrors(jobs: { name: string }[], root = ROOT_DIR): string[] {
  const files = [...new Glob('loops/**/loop.yml').scanSync({ cwd: root })].sort()
  const dirs = files.map(f => f.slice('loops/'.length, -'/loop.yml'.length))
  const nested = (dir: string, n: string) => dir.includes('/') && (n === dir || n.startsWith(`${dir}-`))
  return files.flatMap((file, i) => {
    let values: string[]
    try {
      values = strings(YAML.parse(readFileSync(join(root, file), 'utf8')))
    } catch (e) {
      return [`${file}: ${String(e)}`]
    }
    const dir = dirs[i]!
    const own = (n: string) =>
      dir.includes('/') ? nested(dir, n) : n.startsWith(`${dir}/`) && !dirs.some(d => nested(d, n))
    const written = new Set(values.filter(own))
    const actual = new Set(jobs.map(j => j.name).filter(own))
    return [
      ...[...actual].filter(n => !written.has(n)).map(n => `${file}: ${n} が載っていない`),
      ...[...written].filter(n => !actual.has(n)).map(n => `${file}: ${n} は動く時刻がない（schedule）`),
      ...values.filter(v => /^(loops|memory)\//.test(v) && !existsSync(join(root, v))).map(v => `${file}: ${v} がない`),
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
