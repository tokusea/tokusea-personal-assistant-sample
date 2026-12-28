// thoughts/index.md を作り直す。考えのファイル（thoughts/ 直下）を読み、原文の数と最初〜最新から「繰り返し出る考え」を並べる。
// 使い方: bun graph-and-loops/secretary/memory/thoughts-index.ts
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'

const dir = 'thoughts'
const skip = new Set(['index.md', 'README.md', '話したいこと.md'])
type T = { file: string; title: string; first: string; last: string; n: number }
const items: T[] = []
for (const f of readdirSync(dir)) {
  if (!f.endsWith('.md') || skip.has(f)) continue
  const s = readFileSync(`${dir}/${f}`, 'utf8')
  const title = s.match(/^# (.+)$/m)?.[1]?.trim() ?? f.slice(0, -3)
  const first = s.match(/^最初: *(\S+)/m)?.[1] ?? ''
  const last = s.match(/^最新: *(\S+)/m)?.[1] ?? first
  const n = (s.match(/^- 原文/gm) ?? []).length
  items.push({ file: f, title, first, last, n })
}
const days = (a: string, b: string) => (Date.parse(b) - Date.parse(a)) / 864e5
const link = (t: T) => `[${t.title}](${t.file.includes(' ') ? `<${t.file}>` : t.file})`
const repeated = items
  .filter(t => t.n >= 3 || (t.first && t.last && days(t.first, t.last) >= 365))
  .sort((a, b) => b.n - a.n || b.last.localeCompare(a.last))
const all = [...items].sort((a, b) => b.last.localeCompare(a.last))

const out = [
  '# 考え（thoughts）',
  '',
  'オーナーが Slack と `notes/` に書いた考えを、1つ1ファイルで置いている。強さのラベルは付けず、何度・どれだけの期間にわたって出たかで見る。書き方は [README.md](README.md)。',
  '',
  'このファイルは `bun graph-and-loops/secretary/memory/thoughts-index.ts` が作る。手で直さない。',
  '',
  '## 入口',
  '',
  ...readdirSync(`${dir}/入口`)
    .filter(f => f.endsWith('.md'))
    .sort()
    .map(f => `- [${f.slice(0, -3)}](入口/${f})`),
  '- [話したいこと](話したいこと.md) — 解釈で答えが出なかった論点',
  '',
  `## 繰り返し出る考え（${repeated.length}）`,
  '',
  '原文が3つ以上か、最初と最新が1年以上離れているもの。',
  '',
  ...repeated.map(t => `- ${link(t)}（原文${t.n}・${t.first}〜${t.last}）`),
  '',
  `## すべて（新しい順、${all.length}）`,
  '',
  ...all.map(t => `- ${link(t)}（${t.last}）`),
  '',
]
writeFileSync(`${dir}/index.md`, out.join('\n'))
console.log(`thoughts/index.md: 繰り返し ${repeated.length}・すべて ${all.length}`)
