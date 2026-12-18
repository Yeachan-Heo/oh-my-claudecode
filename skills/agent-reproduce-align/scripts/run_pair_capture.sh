#!/usr/bin/env bash
# Adapted from target-code (Apache-2.0), see NOTICE-target-code.md.
# Source: .target/skills/agent-reproduce-align/scripts/run_pair_capture.sh
#
# Licensed under the Apache License, Version 2.0 (the "License"); you may not
# use this file except in compliance with the License. You may obtain a copy of
# the License at http://www.apache.org/licenses/LICENSE-2.0

set -euo pipefail

# A provider session (OMC_PROVIDER set) is refused: the provider Bash guard
# (scripts/provider/provider-bash-guard.cjs) does not allow tmux sessions there,
# and the paired runner is meant to drive the same captures from the main session.
if [[ -n "${OMC_PROVIDER:-}" ]]; then
  echo "run_pair_capture.sh: refused in a provider session (OMC_PROVIDER is set); run it from the main session." >&2
  exit 3
fi

if [[ $# -ne 3 ]]; then
  echo "Usage: $0 OUT_DIR REFERENCE_SHELL_COMMAND TARGET_SHELL_COMMAND" >&2
  exit 2
fi

out_dir="$1"
reference_command="$2"
target_command="$3"

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
feature_run="${script_dir}/../../agent-reproduce-feature/scripts/run_with_mitm.sh"
state_capture="${script_dir}/../../agent-reproduce-feature/scripts/capture_state.py"
reference_agent="${REPRO_REFERENCE_AGENT:-}"
reference_state_root="${REPRO_REFERENCE_STATE_ROOT:-}"

mkdir -p "${out_dir}/reference" "${out_dir}/target"

if [[ -n "${reference_agent}" ]]; then
  state_args=(--agent "${reference_agent}")
  if [[ -n "${reference_state_root}" ]]; then
    state_args+=(--root "${reference_state_root}")
  fi

  "${state_capture}" snapshot \
    "${out_dir}/reference/state-before" \
    "${state_args[@]}"
fi

set +e
"${feature_run}" "${out_dir}/reference" -- bash -lc "${reference_command}"
reference_status=$?
set -e

if [[ -n "${reference_agent}" ]]; then
  "${state_capture}" snapshot \
    "${out_dir}/reference/state-after" \
    "${state_args[@]}"
  "${state_capture}" diff \
    "${out_dir}/reference/state-before" \
    "${out_dir}/reference/state-after" \
    --out-dir "${out_dir}/reference/state-diff"
fi

set +e
"${feature_run}" "${out_dir}/target" -- bash -lc "${target_command}"
target_status=$?
set -e

set +e
"${script_dir}/normalize_trace.py" "${out_dir}/reference/http.jsonl" \
  > "${out_dir}/reference/normalized.json" \
  2> "${out_dir}/reference/normalize.err"
normalize_ref_status=$?
"${script_dir}/normalize_trace.py" "${out_dir}/target/http.jsonl" \
  > "${out_dir}/target/normalized.json" \
  2> "${out_dir}/target/normalize.err"
normalize_target_status=$?
set -e

compare_status=0
if [[ "${normalize_ref_status}" -ne 0 || "${normalize_target_status}" -ne 0 ]]; then
  {
    echo "Trace normalization failed."
    echo "reference_normalize_status=${normalize_ref_status}"
    echo "target_normalize_status=${normalize_target_status}"
    echo "reference_normalize_err=${out_dir}/reference/normalize.err"
    echo "target_normalize_err=${out_dir}/target/normalize.err"
  } > "${out_dir}/trace.diff"
  compare_status=2
else
  request_counts="$(
    python3 - "${out_dir}/reference/normalized.json" "${out_dir}/target/normalized.json" <<'PY'
import json
import sys

for path in sys.argv[1:]:
    with open(path, encoding="utf-8") as handle:
        print(json.load(handle).get("request_count", 0))
PY
  )"
  reference_count="$(printf '%s\n' "${request_counts}" | sed -n '1p')"
  target_count="$(printf '%s\n' "${request_counts}" | sed -n '2p')"
  if [[ "${reference_count}" == "0" && "${target_count}" == "0" ]]; then
    {
      echo "Both captures produced empty traces."
      echo "reference_http=${out_dir}/reference/http.jsonl"
      echo "target_http=${out_dir}/target/http.jsonl"
    } > "${out_dir}/trace.diff"
    compare_status=1
  else
    set +e
    "${script_dir}/compare_traces.py" \
      "${out_dir}/reference/normalized.json" \
      "${out_dir}/target/normalized.json" \
      > "${out_dir}/trace.diff"
    compare_status=$?
    set -e
  fi
fi

echo "reference_status=${reference_status}"
echo "target_status=${target_status}"
echo "normalize_reference_status=${normalize_ref_status}"
echo "normalize_target_status=${normalize_target_status}"
echo "compare_status=${compare_status}"
echo "diff=${out_dir}/trace.diff"
echo "reference_stdout=${out_dir}/reference/command.stdout"
echo "reference_stderr=${out_dir}/reference/command.stderr"
echo "target_stdout=${out_dir}/target/command.stdout"
echo "target_stderr=${out_dir}/target/command.stderr"

if [[ "${reference_status}" -ne 0 || "${target_status}" -ne 0 || "${normalize_ref_status}" -ne 0 || "${normalize_target_status}" -ne 0 || "${compare_status}" -ne 0 ]]; then
  exit 1
fi
