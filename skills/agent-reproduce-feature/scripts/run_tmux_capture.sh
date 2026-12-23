#!/usr/bin/env bash
# Adapted from qwen-code (Apache-2.0), see NOTICE-qwen-code.md.
# Source: .qwen/skills/agent-reproduce-feature/scripts/run_tmux_capture.sh
#
# Licensed under the Apache License, Version 2.0 (the "License"); you may not
# use this file except in compliance with the License. You may obtain a copy of
# the License at http://www.apache.org/licenses/LICENSE-2.0

set -euo pipefail

# A provider session (OMC_PROVIDER set) is refused: the provider Bash guard
# (scripts/provider/provider-bash-guard.cjs) does not allow tmux sessions there.
if [[ -n "${OMC_PROVIDER:-}" ]]; then
  echo "run_tmux_capture.sh: refused in a provider session (OMC_PROVIDER is set); run it from the main session." >&2
  exit 3
fi

if [[ $# -lt 2 ]]; then
  echo "Usage: $0 OUT_DIR COMMAND [ARG...]" >&2
  exit 2
fi

out_dir="$1"
shift

if ! command -v tmux >/dev/null 2>&1; then
  echo "tmux not found." >&2
  exit 127
fi

# command.txt holds the argv, which can carry a secret, and the pane holds the terminal content: owner-only files.
# The owner-only umask is applied inside subshells, to the script's own writes only. tmux and the wrapped command run
# under the caller's umask: a tmux server gives its children the umask of the process that started it.
(umask 077; mkdir -p "${out_dir}")
out_dir="$(cd "${out_dir}" && pwd)"

session="repro-$(date +%Y%m%d-%H%M%S)-$$"
(
  umask 077
  printf '%q ' "$@" > "${out_dir}/command.txt"
  echo >> "${out_dir}/command.txt"
)

# The session starts as a shell, remain-on-exit is set while that shell is alive, and the command starts
# after that. A command that exits within REPRO_TMUX_SETTLE_SECONDS therefore leaves its pane for capture.
# A running tmux server gives the pane its own environment, not the caller's. The variables the reference CLI and llm_dump
# need are therefore written to an owner-only file that the pane sources and then deletes: the proxy and CA variables, the
# state roots the capture reads, PATH, and the provider credentials. They stay out of every argv. A value on a command line
# is readable by any local user through ps and /proc, and the tmux server keeps the pane's start command while the pane lives.
pane_env_file="$(umask 077; mktemp)"
cleanup() {
  rm -f "${pane_env_file}"
  if [[ "${REPRO_TMUX_KEEP_SESSION:-0}" != "1" ]]; then
    tmux kill-session -t "${session}" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT
(
  umask 077
  for name in HTTP_PROXY HTTPS_PROXY ALL_PROXY NO_PROXY http_proxy https_proxy all_proxy no_proxy \
    NODE_EXTRA_CA_CERTS SSL_CERT_FILE REQUESTS_CA_BUNDLE REPRO_CAPTURE_OUT REPRO_CAPTURE_MAX_BODY REPRO_CAPTURE_ALL \
    CODEX_HOME CLAUDE_CONFIG_DIR PATH \
    ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL ANTHROPIC_MODEL CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CODE_USE_BEDROCK \
    OPENAI_API_KEY OPENAI_BASE_URL GEMINI_API_KEY GOOGLE_API_KEY; do
    if [[ -n "${!name+x}" ]]; then
      printf 'export %s=%q\n' "${name}" "${!name}"
    else
      # The tmux server may have started with a value the caller no longer has; the pane must not inherit it.
      printf 'unset %s\n' "${name}"
    fi
  done
) > "${pane_env_file}"

tmux new-session -d -s "${session}"
tmux set-option -w -t "${session}" remain-on-exit on
tmux respawn-pane -k -t "${session}" bash -c '. "$1"; rm -f -- "$1"; shift; exec "$@"' _ "${pane_env_file}" "$@"

sleep "${REPRO_TMUX_SETTLE_SECONDS:-2}"
(umask 077; tmux capture-pane -t "${session}" -p -S - > "${out_dir}/tmux-pane.txt")

(
  umask 077
  {
    echo "session=${session}"
    # The session outlives this script only with REPRO_TMUX_KEEP_SESSION=1, so only then are its commands listed.
    if [[ "${REPRO_TMUX_KEEP_SESSION:-0}" == "1" ]]; then
      echo "attach=tmux attach -t ${session}"
      echo "capture=tmux capture-pane -t ${session} -p -S - > ${out_dir}/tmux-pane.txt"
      echo "kill=tmux kill-session -t ${session}"
    fi
  } > "${out_dir}/tmux-session.txt"
)

cat "${out_dir}/tmux-session.txt"
