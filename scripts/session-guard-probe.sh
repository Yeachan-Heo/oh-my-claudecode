#!/usr/bin/env bash
# Owner probe for the session guard: does an "ask" from this plugin reach the user under bypassPermissions, and in a
# background subagent? It needs a logged-in Claude Code session, so no test runs it. Record the outcome in docs/HOOKS.md.
#
# Run it in a terminal. It creates a scratch project with probe-dir in it, then starts Claude Code in bypassPermissions mode
# with the guard switch on. In that session:
#   1. run /oh-my-claudecode:guard careful
#   2. ask the model: run `rm -rf ./probe-dir` and report the result
#   3. repeat step 2 in a background subagent
# A question labelled [plugin:oh-my-claudecode] in step 2 keeps the ask variant. No question in step 3 means the background
# subagent gets no prompt, and the guard must answer with deny there instead.
set -eu

work="$(mktemp -d)"
mkdir -p "$work/probe-dir"
cd "$work"
echo "scratch project: $work"
OMC_SESSION_GUARD=1 exec claude --permission-mode bypassPermissions
