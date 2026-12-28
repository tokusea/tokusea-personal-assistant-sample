#!/bin/zsh
# 動いている claude のセッションがなくなったら bridge を再起動する（最大2時間待つ）。
# bridge から起動したセッションから呼んでよい（別の tmux で待ち、すぐ戻る）。ログは bridge/.run/restart-when-idle.log

set -uo pipefail
export PATH="/opt/homebrew/bin:$HOME/.local/bin:/usr/local/bin:$PATH"

SCRIPT="${0:A}"
REPO="${SCRIPT:h}"
WAITER="bridge-restart"
LOG="$REPO/.run/restart-when-idle.log"

if [[ "${1:-}" != "--wait" ]]; then
  if tmux has-session -t "$WAITER" 2>/dev/null; then
    echo "A restart is already waiting (tmux session '$WAITER')."
    exit 0
  fi
  mkdir -p "$REPO/.run"
  tmux new-session -d -s "$WAITER" "'$SCRIPT' --wait"
  echo "Scheduled: the bridge restarts once no session is running (max 2h). Log: $LOG"
  exit 0
fi

sleep 20 # 呼んだセッションが返答して終わるのを待つ
for _ in {1..240}; do
  bridge=$(pgrep -f "bun run --env-file=.*bridge/main.ts" | head -1)
  [[ -z "$bridge" ]] && break
  # 定期実行の列が次のジョブに移る合間（git pull の数秒）を「空いた」と見て、残りの列を消さないよう、続けて2回見る
  if ! pgrep -P "$bridge" -f "claude -p" >/dev/null; then
    sleep 15
    pgrep -P "$bridge" -f "claude -p" >/dev/null || break
  fi
  sleep 30
done
{ date; "$REPO/restart.sh"; } >"$LOG" 2>&1
