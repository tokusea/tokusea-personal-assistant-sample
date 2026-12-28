#!/bin/bash
# 本体と、repos.json の仕事のリポジトリ（隣の ../<名前>）を最新にする。引数にディレクトリを渡すと、そこだけ。
# 未コミットの変更があるものは飛ばす。競合したらそのまま止めて出力を残す（reset・force はしない）。
cd "$(dirname "$0")/../.." || exit 1

pull() {
  local dir="$1" branch="$2"
  if [ -n "$(git -C "$dir" status --porcelain)" ]; then
    echo "SKIP  ${dir}（未コミットの変更あり）"
    return
  fi
  if [ -n "$branch" ] && [ "$(git -C "$dir" rev-parse --abbrev-ref HEAD)" != "$branch" ]; then
    git -C "$dir" checkout "$branch" || { echo "FAIL  ${dir}（checkout $branch）"; return; }
  fi
  if git -C "$dir" pull --rebase; then
    echo "OK    ${dir}"
  else
    echo "FAIL  ${dir}（pull --rebase）"
  fi
}

# repos.json を「名前 URL ブランチ」の行にする
repos() {
  python3 -c 'import json; [print(k, v["url"], v["branch"]) for k, v in json.load(open("repos.json"))["repos"].items()]'
}

# 引数があれば、そのディレクトリだけ（本体は "."）
if [ $# -gt 0 ]; then
  for dir in "$@"; do
    branch=$(repos | awk -v n="$(basename "$dir")" '$1==n {print $3}')
    [ "$dir" = "." ] && branch=""
    pull "$dir" "$branch"
  done
  exit 0
fi

pull . ""

repos | while read -r name url branch; do
  if [ ! -e "../$name/.git" ]; then
    echo "SKIP  ../${name}（未 clone。git clone -b $branch $url ../$name）"
    continue
  fi
  pull "../$name" "$branch"
done
