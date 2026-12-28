#!/usr/bin/env bun
// Edit / Write の PostToolUse フック（.claude/settings.json）。書いたファイルを lint し、直せるものは直す。
// .ts/.js/.json/.html は Biome、.md は markdownlint。残った指摘は exit 2 で Claude に返す。このリポジトリの外は対象外。

import { relative, resolve } from 'node:path'

const root = resolve(import.meta.dir, '../..')
const input = (await Bun.stdin.json()) as { tool_input?: { file_path?: string } }
const file = input.tool_input?.file_path
if (!file) process.exit(0)

const rel = relative(root, resolve(file))
if (rel.startsWith('..') || /^\.claude\/skills\/|node_modules\//.test(rel)) process.exit(0)
if (rel === 'bridge/threads.json' || rel.startsWith('bridge/.run/')) process.exit(0)

const bin = (p: string) => resolve(root, 'bridge/node_modules', p)
let cmd: string[] | undefined
if (/\.(ts|js|mjs|json|html)$/.test(rel)) {
  cmd = ['bun', bin('@biomejs/biome/bin/biome'), 'check', '--write', '--no-errors-on-unmatched', rel]
} else if (rel.endsWith('.md')) {
  cmd = ['bun', bin('markdownlint-cli2/markdownlint-cli2-bin.mjs'), '--fix', rel]
}
if (!cmd) process.exit(0)

const proc = Bun.spawnSync(cmd, { cwd: root, stdout: 'pipe', stderr: 'pipe', env: { ...process.env, NO_COLOR: '1' } })
if (proc.exitCode === 0) process.exit(0)

const out = `${proc.stdout.toString()}${proc.stderr.toString()}`.trim()
console.error(`[lint] ${rel} に自動で直せない指摘が残っています。直してください。\n${out.slice(0, 4000)}`)
process.exit(2)
