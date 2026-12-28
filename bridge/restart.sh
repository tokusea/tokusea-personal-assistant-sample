#!/bin/zsh
# bridge を再起動し（止めて start.sh）、画面の最後を出す。~/.local/bin の my-agent からリンク。
#   my-agent          再起動だけ
#   my-agent -a       再起動して tmux に入る（抜けるときは Ctrl-b d）
#   my-agent attach   再起動せずに入る

set -euo pipefail
export PATH="/opt/homebrew/bin:$HOME/.local/bin:/usr/local/bin:$PATH"

SCRIPT="${0:A}"
REPO="${SCRIPT:h}"
SESSION="${SESSION:-claude-slack}"

do_attach() {
  if [[ -n "${TMUX:-}" ]]; then
    exec tmux switch-client -t "$SESSION"
  else
    exec tmux attach -t "$SESSION"
  fi
}

attach=0
case "${1:-}" in
  -a|--attach) attach=1 ;;
  attach)
    if ! tmux has-session -t "$SESSION" 2>/dev/null; then
      echo "'$SESSION' is not running. Start it with: my-agent  (or my-agent -a)"
      exit 1
    fi
    do_attach ;;
  "") ;;
  *) echo "usage: my-agent [-a | attach]"; exit 2 ;;
esac

if tmux has-session -t "$SESSION" 2>/dev/null; then
  tmux kill-session -t "$SESSION"
  echo "Stopped '$SESSION'."
fi

SESSION="$SESSION" "$REPO/start.sh"

(( attach )) && do_attach

sleep 3
if ! tmux has-session -t "$SESSION" 2>/dev/null; then
  echo "!! '$SESSION' is not running (the bridge exited). Check with: SESSION=$SESSION $REPO/start.sh && tmux attach -t $SESSION"
  exit 1
fi
echo "---- screen (last lines) ----"
tmux capture-pane -p -t "$SESSION" | sed -e :a -e '/^\n*$/{$d;N;ba' -e '}' | tail -n 12
echo "-----------------------------"
echo "Looks stuck? Attach with: my-agent attach"
