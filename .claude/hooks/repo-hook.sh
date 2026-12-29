#!/bin/bash
# 隣に置いた仕事のリポジトリ（repos.json）とその worktreeの Claude のフックは、このリポジトリから動くと効かないので、ここから呼ぶ
# pre-push：Bash の git push の前に、push する側のリポジトリの .claude/hooks/pre-push.sh を呼ぶ
# post-edit：Edit・Write のあとに、書いたファイルのリポジトリの .claude/hooks/post-edit.sh を呼ぶ
# どちらも、そのファイルを置いたリポジトリだけが対象。終了コード（2 なら止めて Claude に返す）をそのまま返す

INPUT=$(cat)
SELF=$(cd "$(dirname "$0")/../.." && pwd)

case "$1" in
  pre-push)
    DIR=$(python3 -c '
import json, os, re, shlex, sys
d = json.loads(sys.argv[1])
cmd = d.get("tool_input", {}).get("command", "")
cwd = d.get("cwd") or os.getcwd()
m = re.search(r"\bgit\s+(?:-C\s+(\S+)\s+)?push\b", cmd)
if not m:
    sys.exit(0)
for c in re.finditer(r"(?:^|[;&|]\s*)cd\s+(\S+)", cmd[: m.start()]):
    cwd = os.path.join(cwd, os.path.expanduser(shlex.split(c.group(1))[0]))
if m.group(1):
    cwd = os.path.join(cwd, os.path.expanduser(shlex.split(m.group(1))[0]))
print(os.path.normpath(cwd))
' "$INPUT")
    ;;
  post-edit)
    FILE=$(python3 -c 'import json,sys; print(json.loads(sys.argv[1]).get("tool_input",{}).get("file_path",""))' "$INPUT")
    [ -n "$FILE" ] && DIR=$(dirname "$FILE")
    ;;
esac

[ -z "${DIR:-}" ] && exit 0
ROOT=$(git -C "$DIR" rev-parse --show-toplevel 2>/dev/null) || exit 0
if [ "$ROOT" = "$SELF" ]; then
  # このリポジトリの push は、loops/ に変更があるときだけ、その lint を通す
  [ "$1" = pre-push ] && command -v bun >/dev/null || exit 0
  cd "$SELF" || exit 0
  [ -n "$(git diff --name-only '@{u}' -- loops; git ls-files -o --exclude-standard loops)" ] || exit 0
  bun loops/lint.ts >&2 || exit 2
  exit 0
fi
HOOK="$ROOT/.claude/hooks/$1.sh"
[ -x "$HOOK" ] || exit 0

CLAUDE_PROJECT_DIR="$ROOT" "$HOOK" <<< "$INPUT"
