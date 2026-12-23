#!/usr/bin/env bash
# Live debugger session for the attach-debugger skill: one tmux session per
# debugger on the private socket "omc-dbg", driven one command at a time.
#
#   debug-session.sh start <name> '<command>'   start the target; prints the session name
#   debug-session.sh send <name> <line...>      type each line into the session, then Enter
#   debug-session.sh capture <name>             print the screen of this session only (with its history once the command has exited)
#   debug-session.sh stop <name>                kill the session; safe to run after an error
#
# Exit codes: 0 success, 1 tmux or session failure, 2 usage error,
# 3 refused inside a provider session.
set -euo pipefail

SOCKET=omc-dbg
NAME_RE='^[A-Za-z0-9_-]+$'

die() {
  printf 'debug-session: %s\n' "$1" >&2
  exit "${2:-1}"
}

usage() {
  printf 'usage: debug-session.sh start <name> <command> | send <name> <line...> | capture <name> | stop <name>\n' >&2
  exit 2
}

tmx() {
  tmux -L "$SOCKET" "$@"
}

# The provider Bash guard refuses tmux send-keys and capture-pane aimed at panes it does not own,
# so this script refuses as well.
if [ -n "${OMC_PROVIDER:-}" ]; then
  die "provider session: use the script mode (cdp-break.mjs, pdb -c)" 3
fi

[ $# -ge 2 ] || usage
cmd=$1
name=$2
shift 2

case "$cmd" in
  start | send | capture | stop) ;;
  *) usage ;;
esac
[[ $name =~ $NAME_RE ]] || die "session name must match [A-Za-z0-9_-]+" 2
command -v tmux >/dev/null 2>&1 || die "tmux is required" 1

# Session names are "omc-dbg-<name>-<YYYYmmddHHMMSS>". The time part is 14 digits,
# so the pattern matches only sessions of this name.
find_session() {
  local pattern="^${SOCKET}-${name}-[0-9]{14}\$"
  tmx list-sessions -F '#{session_name}' 2>/dev/null | grep -E "$pattern" | tail -n 1 || true
}

case "$cmd" in
  start)
    [ $# -eq 1 ] || usage
    [ -z "$(find_session)" ] || die "$name is already running; stop it first" 1
    session="$SOCKET-$name-$(date +%Y%m%d%H%M%S)"
    # The trap kills only a session this start created. new-session prints its id; a duplicate name (another start in the
    # same second) fails without one, so that other session is left alone. The trap is set before the chained set-option,
    # which can fail after the session exists.
    created=
    trap 'if [ -n "$created" ]; then tmx kill-session -t "$created" 2>/dev/null || true; fi' EXIT
    # remain-on-exit is set in the same tmux call, so a command that exits at once keeps its screen for capture.
    created=$(tmx new-session -d -P -F '#{session_id}' -s "$session" -c "$PWD" "$1" \; set-option -t "$session" remain-on-exit on) || die "could not start $session" 1
    printf '%s\n' "$session"
    trap - EXIT
    ;;
  send)
    [ $# -ge 1 ] || usage
    session=$(find_session)
    [ -n "$session" ] || die "no session named $name" 1
    for line in "$@"; do
      tmx send-keys -t "$session" -l -- "$line"
      tmx send-keys -t "$session" Enter
    done
    ;;
  capture)
    [ $# -eq 0 ] || usage
    session=$(find_session)
    [ -n "$session" ] || die "no session named $name" 1
    # When tmux draws the "Pane is dead" line, it scrolls the screen one line, so the first lines of a
    # finished command move into history. A dead pane is captured with its history; a live one is unchanged.
    if [ "$(tmx display-message -p -t "$session" '#{pane_dead}')" = 1 ]; then
      tmx capture-pane -p -S - -t "$session"
    else
      tmx capture-pane -p -t "$session"
    fi
    ;;
  stop)
    [ $# -eq 0 ] || usage
    session=$(find_session)
    if [ -n "$session" ]; then
      tmx kill-session -t "$session" || die "could not kill $session" 1
    fi
    ;;
esac
