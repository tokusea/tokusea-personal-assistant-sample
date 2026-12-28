#!/bin/zsh
# bridge（main.ts）を tmux の中で起動する。
set -euo pipefail
export PATH="/opt/homebrew/bin:$HOME/.local/bin:/usr/local/bin:$PATH"

REPO="$(cd "$(dirname "$0")" && pwd)"
SESSION="${SESSION:-claude-slack}"

[[ -f "$REPO/.env" ]] || { echo "Missing $REPO/.env (copy .env.example)"; exit 1; }

if tmux has-session -t "$SESSION" 2>/dev/null; then
  echo "tmux session '$SESSION' already running. Attach: tmux attach -t $SESSION"
  exit 0
fi

tmux new-session -d -s "$SESSION" -c "$(dirname "$REPO")" \
  "caffeinate -is bun run --env-file='$REPO/.env' '$REPO/main.ts'"

echo "Started. Attach with: tmux attach -t $SESSION   (detach: Ctrl-b d)"
