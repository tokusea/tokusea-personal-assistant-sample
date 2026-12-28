// 1回だけの予定（graph-and-loops/oneshot/schedule.json）から、日付がすべて過ぎたものを消してコミット・push する。
// bridge の定期実行（bridge/triggers/scheduler.ts）が、日付が変わったときに呼ぶ。
//
//   bun graph-and-loops/oneshot/prune.ts [--dry]
//
// - 消すのは `dates` があり、その全部が今日（東京）より前のもの。`dates` のないものは残す
// - コミットするのはこのファイルだけ（ほかの変更には触らない）
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const FILE = join(import.meta.dirname, 'schedule.json')
const ROOT = join(import.meta.dirname, '..', '..')
const dry = process.argv.includes('--dry')
const today = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' })

const git = (...args: string[]) => {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`)
}

type Job = { name: string; dates?: string[] }
const jobs = JSON.parse(readFileSync(FILE, 'utf8')) as Job[]
const expired = jobs.filter(j => j.dates?.length && j.dates.every(d => d < today))
if (!expired.length) process.exit(0)
console.log(`消す: ${expired.map(j => j.name).join(', ')}`)
if (dry) process.exit(0)

writeFileSync(
  FILE,
  `${JSON.stringify(
    jobs.filter(j => !expired.includes(j)),
    null,
    2,
  )}\n`,
)
git(
  'commit',
  '-q',
  '-m',
  `定期実行：日付の過ぎた1回だけの予定を消す（${expired.map(j => j.name).join('・')}）`,
  '--',
  FILE,
)
git('pull', '--rebase', '--autostash', '-q')
git('push', '-q')
