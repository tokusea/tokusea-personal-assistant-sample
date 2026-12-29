#!/usr/bin/env bun
// 数字を上げるループのひな形（手順.md・施策.md・台帳.md）を作る。あるファイルは変えない。先に loop.yml に書く。
//   bun loops/new.ts <事業>/<ループ> <名前>      例：bun loops/new.ts my-shop/cvr 購入率

import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const [job, title] = process.argv.slice(2)
if (!job || !/^[a-z0-9-]+\/[a-z0-9-]+$/.test(job) || !title) {
  console.error('使い方: bun loops/new.ts <事業>/<ループ> <名前>')
  process.exit(1)
}
const dir = join(import.meta.dir, job)
const common = existsSync(join(dir, '../進め方.md')) ? '[進め方](../進め方.md) に従う。' : ''
const files = {
  '手順.md': `# ${title}の手順

${common}施策は [施策](施策.md)、数字と記録は [台帳](台帳.md)。

- 任せる範囲・承認が要るもの：
- 数字の取り方：
- 止める条件：
- 返答：
`,
  '施策.md': `# ${title}の施策\n\n${['採点中', '進めている', 'これから', '終わった', '見送り'].map(s => `## ${s}\n\nなし。\n`).join('\n')}`,
  '台帳.md': `# ${title}の台帳\n\n## 数字\n\n未取得。\n`,
}
mkdirSync(dir, { recursive: true })
for (const [name, text] of Object.entries(files)) {
  const path = join(dir, name)
  if (existsSync(path)) console.log(`そのまま：${job}/${name}`)
  else {
    writeFileSync(path, text)
    console.log(`作った：${job}/${name}`)
  }
}
