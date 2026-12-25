#!/usr/bin/env bash
# psm review execution boundary (OMC_PSM_REVIEW_SANDBOX): PR trust class, the policy decision,
# the sandboxed Claude launch, refusals with exit 4 and the executionBoundary in .psm-session.json.
# gh, tmux, omc and docker are stubs on PATH; HOME is a temp dir, so ~/.psm and ~/Workspace stay untouched.
#
# Usage: bash skills/project-session-manager/tests/test-psm-review-sandbox.sh

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PSM="${SCRIPT_DIR}/../psm.sh"
LIB="${SCRIPT_DIR}/../lib/review-trust.sh"

PASS=0
FAIL=0

pass() { echo "PASS: $1"; (( PASS++ )) || true; }
fail() { echo "FAIL: $1"; echo "      $2"; (( FAIL++ )) || true; }

expect_eq() {
    local name="$1" expected="$2" actual="$3"
    if [[ "$actual" == "$expected" ]]; then
        pass "$name"
    else
        fail "$name" "expected [$expected] got [$actual]"
    fi
}

check() {
    local name="$1"
    shift
    if "$@"; then
        pass "$name"
    else
        fail "$name" "command failed: $*"
    fi
}

check_not() {
    local name="$1"
    shift
    if "$@"; then
        fail "$name" "command succeeded: $*"
    else
        pass "$name"
    fi
}

TMPDIR_TEST=$(mktemp -d)
cleanup() { rm -rf "$TMPDIR_TEST"; }
trap cleanup EXIT

CASE_DIR="$TMPDIR_TEST"
BIN="${TMPDIR_TEST}/bin"
mkdir -p "$BIN"

export GIT_TERMINAL_PROMPT=0
export GIT_AUTHOR_NAME=psm-test GIT_AUTHOR_EMAIL=psm-test@example.invalid
export GIT_COMMITTER_NAME=psm-test GIT_COMMITTER_EMAIL=psm-test@example.invalid
export PATH="${BIN}:${PATH}"
export GH_LOG=/dev/null OMC_LOG=/dev/null TMUX_LOG=/dev/null
# verify-pr is off unless OMC_ENABLE_VERIFY_PR=1; the cases that need it set it, the negative checks set it to 0.
export OMC_ENABLE_VERIFY_PR=1

cat > "${BIN}/gh" << 'STUB'
#!/usr/bin/env bash
echo "$*" >> "$GH_LOG"
case "$1" in
  pr) cat "$GH_STUB_DIR/pr.json" ;;
  api)
    case "$*" in
      *pulls/*/files*)
        # REST file listing: the previous names of renamed files, one per line. GH_FILES_FAIL=1 makes the call fail.
        [[ "${GH_FILES_FAIL:-0}" == "1" ]] && exit 1
        cat "$GH_STUB_DIR/previous.txt" ;;
      *) printf '%s' "${GH_ASSOC:-}" ;;
    esac
    ;;
  *) exit 2 ;;
esac
STUB

cat > "${BIN}/tmux" << 'STUB'
#!/usr/bin/env bash
echo "$*" >> "$TMUX_LOG"
cmd="$1"
shift
case "$cmd" in
  has-session) [[ -f "$TMUX_STATE" ]] ;;
  new-session)
    if [[ "${TMUX_FAIL:-0}" == "1" ]]; then exit 1; fi
    dir=""
    while [[ $# -gt 0 ]]; do
      if [[ "$1" == "-c" ]]; then dir="$2"; shift; fi
      shift
    done
    printf '%s' "$dir" > "$TMUX_STATE"
    ;;
  display-message) cat "$TMUX_STATE" ;;
  capture-pane) echo "${TMUX_PANE_TEXT:->}" ;;
  *) ;;
esac
STUB

# omc stands for verify-pr exec: OMC_HAS_EXEC=1 makes `verify-pr exec --help` print its Usage line.
# Any other command prints omc's general help and exits 0, as commander does: the exit code alone proves nothing.
# This is a stand-in: the real command ships outside this skill (omc verify-pr, src/cli/commands/verify-pr.ts).
# Once omc has it, add checks on the real `omc verify-pr exec --help`.
cat > "${BIN}/omc" << 'STUB'
#!/usr/bin/env bash
echo "$*" >> "$OMC_LOG"
if [[ "$1" == "verify-pr" && "$2" == "exec" && "$3" == "--help" ]]; then
  [[ "${OMC_HAS_EXEC:-0}" == "1" ]] && { echo "Usage: omc verify-pr exec [options] <path>"; exit 0; }
fi
echo "Usage: omc [options] [command]"
exit 0
STUB

printf '#!/usr/bin/env bash\nexit 0\n' > "${BIN}/docker"
chmod +x "${BIN}"/*

make_repo() {
    local case_dir="$1"
    local origin="${case_dir}/origin.git"
    local src="${case_dir}/src"
    git init -q --bare "$origin"
    git -C "$origin" symbolic-ref HEAD refs/heads/main
    git init -q -b main "$src"
    echo '{}' > "${src}/package.json"
    echo 'export const value = 1;' > "${src}/index.js"
    git -C "$src" add package.json index.js
    git -C "$src" commit -q -m "init"
    git -C "$src" push -q "$origin" HEAD:refs/heads/main
    git -C "$src" push -q "$origin" HEAD:refs/pull/7/head
    mkdir -p "${HOME}/Workspace"
    git clone -q "$origin" "${HOME}/Workspace/r"
    mkdir -p "${HOME}/Workspace/r/node_modules"
}

# write_pr <isCrossRepository true|false> <files JSON array>
write_pr() {
    printf '{"number":7,"title":"Change","body":"","headRefName":"feat/change","baseRefName":"main","url":"https://github.com/o/r/pull/7","author":{"login":"alice"},"files":%s,"isCrossRepository":%s}\n' "$2" "$1" > "${CASE_DIR}/pr.json"
}

# new_case <name>: a fresh HOME, a fresh origin with PR 7, and a collaborator PR by default.
new_case() {
    CASE_DIR="${TMPDIR_TEST}/case-$1"
    mkdir -p "$CASE_DIR"
    HOME="${CASE_DIR}/home"
    export HOME
    mkdir -p "$HOME"
    export PSM_DATA_DIR="${HOME}/.psm"
    export GH_STUB_DIR="$CASE_DIR"
    export GH_LOG="${CASE_DIR}/gh.log"
    export TMUX_LOG="${CASE_DIR}/tmux.log"
    export TMUX_STATE="${CASE_DIR}/tmux-state"
    export OMC_LOG="${CASE_DIR}/omc.log"
    : > "$GH_LOG"
    : > "$TMUX_LOG"
    : > "$OMC_LOG"
    make_repo "$CASE_DIR"
    : > "${CASE_DIR}/previous.txt"
    write_pr false '[{"path":"src/app.ts"}]'
}

# run_review [VAR=value ...]: psm review o/r#7 with extra environment; sets RC and OUT.
run_review() {
    OUT="${CASE_DIR}/out.txt"
    env "$@" bash "$PSM" review o/r#7 > "$OUT" 2>&1
    RC=$?
    if [[ "$RC" -ne 0 ]]; then
        echo "      psm review exited ${RC}:"
        cat "$OUT"
    fi
}

find_worktree() {
    find "${HOME}/.psm/worktrees" -mindepth 2 -maxdepth 2 -type d -name 'pr-7' 2>/dev/null | head -1
}

find_settings() {
    find "${HOME}/.psm/review-sandbox" -name '*pr-7.json' 2>/dev/null | head -1
}

# Unit checks: pure functions of lib/review-trust.sh, run in subshells.

trust_class() {
    ( source "$LIB" && psm_review_trust_class "$1" "$2" ) || true
}

trust_from_gh() {  # trust_from_gh <pr_info JSON> <author_association or empty>
    ( export GH_STUB_DIR="$CASE_DIR" GH_ASSOC="$2"; source "$LIB" && psm_review_trust o/r 7 "$1" ) || true
}

path_rule() {
    ( source "$LIB" && psm_review_path_rule "$1" ) || true
}

escalations() {  # escalations <pr_info JSON> <precheck rc>
    ( source "$LIB" && psm_review_escalations "$1" "$2" | sort -u ) || true
}

# decide <mode> <trust> <escalations or empty> [VAR=value ...]
decide() {
    local mode="$1" trust="$2" esc="$3"
    shift 3
    env "$@" bash -c 'source "$0" && psm_review_decide "$1" "$2" "$3"' "$LIB" "$mode" "$trust" "$esc" || true
}

echo ""
echo "=== trust class ==="
expect_eq "fork PR is external" external "$(trust_class true MEMBER)"
expect_eq "same-repo MEMBER is collaborator" collaborator "$(trust_class false MEMBER)"
expect_eq "same-repo OWNER is collaborator" collaborator "$(trust_class false OWNER)"
expect_eq "same-repo COLLABORATOR is collaborator" collaborator "$(trust_class false COLLABORATOR)"
expect_eq "same-repo CONTRIBUTOR is external" external "$(trust_class false CONTRIBUTOR)"
expect_eq "same-repo without author_association is unknown" unknown "$(trust_class false '')"
expect_eq "missing isCrossRepository is unknown" unknown "$(trust_class null MEMBER)"

echo ""
echo "=== trust from gh ==="
expect_eq "gh: isCrossRepository true gives external" external "$(trust_from_gh '{"isCrossRepository":true}' MEMBER)"
expect_eq "gh: isCrossRepository false with MEMBER gives collaborator" collaborator "$(trust_from_gh '{"isCrossRepository":false}' MEMBER)"
expect_eq "gh: no author_association gives unknown" unknown "$(trust_from_gh '{"isCrossRepository":false}' '')"
expect_eq "gh: no isCrossRepository field gives unknown" unknown "$(trust_from_gh '{}' MEMBER)"

echo ""
echo "=== escalation rules ==="
expect_eq "dependency manifest escalates" dependency_manifest "$(path_rule package.json)"
expect_eq "CI workflow escalates" ci_or_agent_config "$(path_rule .github/workflows/ci.yml)"
expect_eq "agent settings escalate" ci_or_agent_config "$(path_rule .claude/settings.json)"
expect_eq "scripts escalate" build_or_tooling_script "$(path_rule scripts/release.mjs)"
expect_eq "plain source does not escalate" "" "$(path_rule src/app.ts)"
expect_eq "manual_required and path rules are listed once" "$(printf 'manual_required\npath:dependency_manifest')" \
    "$(escalations '{"files":[{"path":"package.json"},{"path":"package-lock.json"},{"path":"src/a.ts"}]}' 3)"
expect_eq "clean PR has no escalation" "" "$(escalations '{"files":[{"path":"src/a.ts"}]}' 0)"
expect_eq "MCP config escalates" ci_or_agent_config "$(path_rule .mcp.json)"
expect_eq "project context file escalates" ci_or_agent_config "$(path_rule CLAUDE.md)"
expect_eq "nested context file escalates" ci_or_agent_config "$(path_rule docs/AGENTS.md)"
expect_eq "OMC state dir escalates" ci_or_agent_config "$(path_rule .omc/state.json)"
expect_eq "hooks escalate" ci_or_agent_config "$(path_rule hooks/hooks.json)"
expect_eq "skills escalate" ci_or_agent_config "$(path_rule skills/x/SKILL.md)"
expect_eq "nested agent config escalates" ci_or_agent_config "$(path_rule pkg/.claude/commands/x.md)"
expect_eq "nested CI workflow escalates" ci_or_agent_config "$(path_rule pkg/.github/workflows/ci.yml)"
expect_eq "nested OMC state dir escalates" ci_or_agent_config "$(path_rule pkg/.omc/state.json)"
expect_eq "nested husky hook escalates" ci_or_agent_config "$(path_rule pkg/.husky/pre-commit)"
expect_eq "nested plugin manifest escalates" ci_or_agent_config "$(path_rule pkg/.claude-plugin/plugin.json)"
expect_eq "root plugin commands escalate" ci_or_agent_config "$(path_rule commands/evil.md)"
expect_eq "commands directory of the CLI source does not escalate" "" "$(path_rule src/cli/commands/x.ts)"
expect_eq "commands prefix does not escalate" "" "$(path_rule src/commandsX/a.ts)"
expect_eq "github in a file name does not escalate" "" "$(path_rule docs/github.md)"
expect_eq "PR with more files than gh lists escalates" files_truncated \
    "$(escalations '{"changedFiles":150,"files":[{"path":"src/a.ts"}]}' 0)"
expect_eq "PR whose file list is complete does not escalate" "" \
    "$(escalations '{"changedFiles":1,"files":[{"path":"src/a.ts"}]}' 0)"

echo ""
echo "=== policy decision ==="
PROBE=OMC_PSM_REVIEW_SANDBOX_PROBE=1
expect_eq "off stays on the host" "ok|host|" "$(decide off external '')"
expect_eq "required collaborator runs in the Claude Code sandbox" "ok|cc-sandbox|" "$(decide required collaborator '' "$PROBE")"
expect_eq "required external with verify-pr exec runs in a container" "ok|container|" "$(decide required external '' "$PROBE" OMC_HAS_EXEC=1)"
expect_eq "required external without verify-pr exec is refused" \
    "refuse||external PR needs omc verify-pr exec (Docker or Podman)" "$(decide required external '' "$PROBE" OMC_HAS_EXEC=0)"
expect_eq "required escalated collaborator without verify-pr exec is refused" \
    "refuse||escalated PR needs omc verify-pr exec (Docker or Podman)" "$(decide required collaborator path:dependency_manifest "$PROBE" OMC_HAS_EXEC=0)"
expect_eq "required without the probe is refused" \
    "refuse||sandbox probe not confirmed: run tests/probe-review-sandbox.sh, then set OMC_PSM_REVIEW_SANDBOX_PROBE=1" \
    "$(decide required collaborator '' OMC_HAS_EXEC=1)"
expect_eq "tiered external is refused: the VM tier is not wired yet, even with verify-pr exec" \
    "refuse||tiered refuses this review: running in a virtual machine is not wired yet" "$(decide tiered external '' "$PROBE" OMC_HAS_EXEC=1)"
expect_eq "tiered collaborator runs in the Claude Code sandbox" "ok|cc-sandbox|" "$(decide tiered collaborator '' "$PROBE")"
expect_eq "tiered escalated collaborator is refused: the VM tier is not wired yet" \
    "refuse||tiered refuses this review: running in a virtual machine is not wired yet" \
    "$(decide tiered collaborator path:dependency_manifest "$PROBE")"
expect_eq "tiered with FORCE_HARDWARE is refused for a collaborator" \
    "refuse||tiered refuses this review: running in a virtual machine is not wired yet" \
    "$(decide tiered collaborator '' "$PROBE" OMC_PSM_REVIEW_FORCE_HARDWARE=1)"
expect_eq "auto without the probe stays on the host with a note" \
    "ok|host|sandbox probe not confirmed; review runs on the host without the sandbox" "$(decide auto external '')"
expect_eq "auto external without verify-pr exec runs under the Claude Code sandbox" \
    "ok|cc-sandbox|omc verify-pr exec unavailable; PR code runs under the Claude Code sandbox" \
    "$(decide auto external '' "$PROBE")"
expect_eq "auto collaborator runs in the Claude Code sandbox" "ok|cc-sandbox|" "$(decide auto collaborator '' "$PROBE")"
expect_eq "unknown mode is refused" "refuse||unknown OMC_PSM_REVIEW_SANDBOX value: bogus" "$(decide bogus collaborator '')"
expect_eq "PSM_SKIP_PERMISSIONS is refused for an external PR" \
    "refuse||PSM_SKIP_PERMISSIONS=1 is refused for a review that is not from a collaborator or has escalations" \
    "$(decide required external '' "$PROBE" OMC_HAS_EXEC=1 PSM_SKIP_PERMISSIONS=1)"
expect_eq "PSM_SKIP_PERMISSIONS is refused for an escalated collaborator" \
    "refuse||PSM_SKIP_PERMISSIONS=1 is refused for a review that is not from a collaborator or has escalations" \
    "$(decide required collaborator path:dependency_manifest "$PROBE" OMC_HAS_EXEC=1 PSM_SKIP_PERMISSIONS=1)"
expect_eq "PSM_SKIP_PERMISSIONS stays allowed for a clean collaborator" "ok|cc-sandbox|" \
    "$(decide required collaborator '' "$PROBE" PSM_SKIP_PERMISSIONS=1)"
# omc absent from PATH (command not found, no exit code at all): the same refusals as a missing verify-pr.
NO_OMC_BIN="${TMPDIR_TEST}/no-omc-bin"
mkdir -p "$NO_OMC_BIN"
ln -sf "$(command -v bash)" "${NO_OMC_BIN}/bash"
expect_eq "omc absent from PATH: the test PATH has no omc" "" "$(env PATH="$NO_OMC_BIN" bash -c 'command -v omc' || true)"
expect_eq "required external with omc absent from PATH is refused" \
    "refuse||external PR needs omc verify-pr exec (Docker or Podman)" "$(decide required external '' "$PROBE" "PATH=${NO_OMC_BIN}")"
expect_eq "tiered external with omc absent from PATH is refused" \
    "refuse||tiered refuses this review: running in a virtual machine is not wired yet" "$(decide tiered external '' "$PROBE" "PATH=${NO_OMC_BIN}")"

echo ""
echo "=== verify-pr detection ==="
# The omc stub answers an unknown command with its general help and exit 0: only the Usage line of verify-pr exec counts.
expect_eq "verify-pr exec with OMC_ENABLE_VERIFY_PR unset is not available" \
    "refuse||external PR needs omc verify-pr exec (Docker or Podman)" \
    "$(decide required external '' "$PROBE" OMC_HAS_EXEC=1 OMC_ENABLE_VERIFY_PR=)"
expect_eq "verify-pr exec with OMC_ENABLE_VERIFY_PR=0 is not available" \
    "refuse||external PR needs omc verify-pr exec (Docker or Podman)" \
    "$(decide required external '' "$PROBE" OMC_HAS_EXEC=1 OMC_ENABLE_VERIFY_PR=0)"
expect_eq "auto external with verify-pr exec switched off runs under the sandbox with a note" \
    "ok|cc-sandbox|omc verify-pr exec unavailable; PR code runs under the Claude Code sandbox" \
    "$(decide auto external '' "$PROBE" OMC_HAS_EXEC=1 OMC_ENABLE_VERIFY_PR=0)"

echo ""
echo "=== bypass refusal before the probe gate ==="
expect_eq "PSM_SKIP_PERMISSIONS is refused for an external PR in auto mode without the probe" \
    "refuse||PSM_SKIP_PERMISSIONS=1 is refused for a review that is not from a collaborator or has escalations" \
    "$(decide auto external '' PSM_SKIP_PERMISSIONS=1)"
expect_eq "PSM_SKIP_PERMISSIONS is refused for an external PR in required mode without the probe" \
    "refuse||PSM_SKIP_PERMISSIONS=1 is refused for a review that is not from a collaborator or has escalations" \
    "$(decide required external '' PSM_SKIP_PERMISSIONS=1)"

echo ""
echo "=== escalation rules: plugin manifest, local context, case, renames ==="
rename_escalation() {  # rename_escalation <pr_info JSON> <previous paths, one per line>
    ( source "$LIB" && psm_review_escalations "$1" 0 "$2" | sort -u ) || true
}
expect_eq "claude plugin manifest escalates" ci_or_agent_config "$(path_rule .claude-plugin/plugin.json)"
expect_eq "nested claude plugin manifest escalates" ci_or_agent_config "$(path_rule plugins/x/.claude-plugin/plugin.json)"
expect_eq "CLAUDE.local.md escalates" ci_or_agent_config "$(path_rule CLAUDE.local.md)"
expect_eq "nested CLAUDE.local.md escalates" ci_or_agent_config "$(path_rule docs/CLAUDE.local.md)"
expect_eq "nested .claude skill escalates" ci_or_agent_config "$(path_rule packages/a/.claude/skills/x/SKILL.md)"
expect_eq "lower-case claude.md escalates" ci_or_agent_config "$(path_rule claude.md)"
expect_eq "upper-case .Claude agent escalates" ci_or_agent_config "$(path_rule .Claude/agents/x.md)"
expect_eq "upper-case .CLAUDE-PLUGIN manifest escalates" ci_or_agent_config "$(path_rule .CLAUDE-PLUGIN/plugin.json)"
expect_eq "Dockerfile keeps matching with its own case" build_or_tooling_script "$(path_rule Dockerfile)"
expect_eq "Assets/Scripts is not a tooling path: only the agent and CI names ignore case" "" "$(path_rule Assets/Scripts/Player.cs)"
expect_eq "wwwroot/Scripts is not a tooling path" "" "$(path_rule wwwroot/Scripts/app.js)"
expect_eq "lower-case scripts still escalate" build_or_tooling_script "$(path_rule wwwroot/scripts/app.js)"
expect_eq "previous path of a renamed CI file escalates" "path:ci_or_agent_config" \
    "$(rename_escalation '{"changedFiles":1,"files":[{"path":"docs/ci.yml"}]}' '.github/workflows/ci.yml')"

echo ""
echo "=== sandbox settings and session record ==="
settings_autoallow_off() {
    ( HOME="${TMPDIR_TEST}/settings-home"; export HOME; source "$LIB" && psm_review_claude_args cc-sandbox 1 alias 7 >/dev/null && jq -e '.sandbox.autoAllowBashIfSandboxed == false' "${HOME}/.psm/review-sandbox/alias-pr-7.json" >/dev/null )
}
check "sandbox settings turn off autoAllowBashIfSandboxed" settings_autoallow_off

settings_autoallow_default() {
    ( HOME="${TMPDIR_TEST}/settings-home-clean"; export HOME; source "$LIB" && psm_review_claude_args cc-sandbox 0 alias 7 >/dev/null && jq -e '.sandbox | has("autoAllowBashIfSandboxed") | not' "${HOME}/.psm/review-sandbox/alias-pr-7.json" >/dev/null )
}
check "sandbox settings leave autoAllowBashIfSandboxed to Claude Code without dontAsk" settings_autoallow_default

metadata_through_symlink() {
    local wt="${TMPDIR_TEST}/meta-symlink" target="${TMPDIR_TEST}/meta-target.json"
    mkdir -p "$wt"
    echo 'host settings' > "$target"
    ln -sf "$target" "${wt}/.psm-session.json"
    ( source "${SCRIPT_DIR}/../lib/worktree.sh" && source "${SCRIPT_DIR}/../lib/session.sh" && psm_write_session_metadata "$wt" '{"id":"x"}' ) || return 1
    [[ "$(cat "$target")" == "host settings" ]] || return 1
    [[ ! -L "${wt}/.psm-session.json" ]] || return 1
    jq -e '.id == "x"' "${wt}/.psm-session.json" >/dev/null
}
check "session record replaces a symlink from the PR and leaves its target alone" metadata_through_symlink

metadata_into_directory() {
    local wt="${TMPDIR_TEST}/meta-dir-wt" dir="${TMPDIR_TEST}/meta-dir"
    mkdir -p "$wt" "$dir"
    ln -sf "$dir" "${wt}/.psm-session.json"
    if ( source "${SCRIPT_DIR}/../lib/worktree.sh" && source "${SCRIPT_DIR}/../lib/session.sh" && psm_write_session_metadata "$wt" '{"id":"x"}' ) 2>/dev/null; then return 1; fi
    [[ -z "$(ls -A "$dir")" ]]
}
check "session record is refused when its path is a directory" metadata_into_directory

echo ""
echo "=== registry metadata default ==="
# The default for an absent metadata argument is an empty object (lib/session.sh, _psm_add_session_impl).
registry_metadata_default() {
    local file="${TMPDIR_TEST}/sessions-default.json"
    echo '{"version":1,"sessions":{},"stats":{"total_created":0}}' > "$file"
    ( PSM_SESSIONS="$file"; source "${SCRIPT_DIR}/../lib/session.sh" && _psm_add_session_impl "o:pr-1" review o o/r#1 feat main tmux-x /wt /src "" ) >/dev/null 2>&1 || true
    jq -c '.sessions["o:pr-1"].metadata' "$file"
}
expect_eq "registry entry without metadata gets an empty object" "{}" "$(registry_metadata_default)"

echo ""
echo "=== psm review ==="

# Claude's prompt never appears (a trust dialog or a refused sandbox start): the record names no sandbox.
new_case prompt-timeout
run_review OMC_PSM_REVIEW_SANDBOX=required OMC_PSM_REVIEW_SANDBOX_PROBE=1 GH_ASSOC=MEMBER TMUX_PANE_TEXT='Do you trust the files in this folder?'
expect_eq "prompt timeout: psm review succeeds" 0 "$RC"
check "prompt timeout: session record names no confirmed sandbox" \
    jq -e '.executionBoundary.backend == "none" and (.executionBoundary.note | contains("sandbox not confirmed"))' "$(find_worktree)/.psm-session.json"

# tmux cannot create the session: the registry entry names no tmux session.
new_case tmux-error
run_review OMC_PSM_REVIEW_SANDBOX=required OMC_PSM_REVIEW_SANDBOX_PROBE=1 GH_ASSOC=MEMBER TMUX_FAIL=1
expect_eq "tmux error: psm review succeeds" 0 "$RC"
check "tmux error: registry entry names no tmux session" grep -rq '"tmux": ""' "$HOME"

# Default (no switch): today's behaviour, plain claude, recorded as host.
new_case default
run_review GH_ASSOC=MEMBER
expect_eq "default off: psm review succeeds" 0 "$RC"
WT=$(find_worktree)
check "default off: worktree created" test -d "$WT"
check_not "default off: claude starts without sandbox settings" grep -q -F -- '--settings' "$TMUX_LOG"
check_not "default off: no session record is written into the worktree" test -e "$WT/.psm-session.json"
check_not "default off: the REST file listing is not called" grep -q -F -- 'pulls/7/files' "$GH_LOG"

# required, collaborator: sandboxed Claude on the host, node_modules link kept.
new_case required-collaborator
run_review OMC_PSM_REVIEW_SANDBOX=required OMC_PSM_REVIEW_SANDBOX_PROBE=1 GH_ASSOC=MEMBER
expect_eq "required collaborator: psm review succeeds" 0 "$RC"
WT=$(find_worktree)
check "required collaborator: worktree created" test -d "$WT"
check "required collaborator: claude starts with --settings" grep -q -F -- '--settings' "$TMUX_LOG"
check "required collaborator: claude reads user settings only" grep -q -F -- '--setting-sources user' "$TMUX_LOG"
check "required collaborator: settings file lives under the PSM review-sandbox dir" \
    grep -q -F -- "${HOME}/.psm/review-sandbox" "$TMUX_LOG"
check_not "required collaborator: no dontAsk for a collaborator" grep -q -F -- 'dontAsk' "$TMUX_LOG"
check "required collaborator: sandbox settings enable the sandbox and forbid unsandboxed commands" \
    jq -e '.sandbox.enabled == true and .sandbox.failIfUnavailable == true and .sandbox.allowUnsandboxedCommands == false' "$(find_settings)"
check "required collaborator: session records cc-sandbox" jq -e '.executionBoundary.backend == "cc-sandbox"' "$WT/.psm-session.json"
check "required collaborator: node_modules is linked" test -L "$WT/node_modules"
check "required collaborator: gh is asked for changedFiles to detect a truncated file list" grep -q -F -- 'changedFiles' "$GH_LOG"

# required, escalated collaborator (package.json) with verify-pr exec: dontAsk, no bypass flag, no node_modules link.
new_case required-collaborator-escalated
write_pr false '[{"path":"package.json"}]'
run_review OMC_PSM_REVIEW_SANDBOX=required OMC_PSM_REVIEW_SANDBOX_PROBE=1 GH_ASSOC=MEMBER OMC_HAS_EXEC=1
expect_eq "required escalated collaborator: psm review succeeds" 0 "$RC"
WT=$(find_worktree)
check "required escalated collaborator: claude runs with dontAsk" grep -q -F -- 'dontAsk' "$TMUX_LOG"
check_not "required escalated collaborator: no bypass flag" grep -q -F -- '--dangerously-skip-permissions' "$TMUX_LOG"
check_not "required escalated collaborator: node_modules is not linked" test -e "$WT/node_modules"
check "required escalated collaborator: session records container" jq -e '.executionBoundary.backend == "container"' "$WT/.psm-session.json"

# required, escalated collaborator with PSM_SKIP_PERMISSIONS=1: refused, no worktree, no bypass flag anywhere.
new_case skip-permissions-escalated
write_pr false '[{"path":"package.json"}]'
run_review OMC_PSM_REVIEW_SANDBOX=required OMC_PSM_REVIEW_SANDBOX_PROBE=1 GH_ASSOC=MEMBER OMC_HAS_EXEC=1 PSM_SKIP_PERMISSIONS=1
expect_eq "skip permissions with an escalated collaborator: exit 4" 4 "$RC"
check "skip permissions with an escalated collaborator: message names the switch" \
    grep -q -F -- 'PSM_SKIP_PERMISSIONS=1 is refused' "$OUT"
check "skip permissions with an escalated collaborator: no worktree" test -z "$(find_worktree)"

# required, unknown trust (no author_association, same repository): treated as external, refused without verify-pr exec.
new_case unknown-trust
write_pr false '[{"path":"src/app.ts"}]'
run_review OMC_PSM_REVIEW_SANDBOX=required OMC_PSM_REVIEW_SANDBOX_PROBE=1 GH_ASSOC= OMC_HAS_EXEC=0
expect_eq "unknown trust without verify-pr exec: exit 4" 4 "$RC"
check "unknown trust without verify-pr exec: message names the missing verify-pr" \
    grep -q -F -- 'external PR needs omc verify-pr' "$OUT"
check "unknown trust without verify-pr exec: no worktree" test -z "$(find_worktree)"

# required, collaborator, tmux cannot be created: no Claude session starts, so the record must not claim a sandbox.
new_case required-no-tmux
run_review OMC_PSM_REVIEW_SANDBOX=required OMC_PSM_REVIEW_SANDBOX_PROBE=1 GH_ASSOC=MEMBER TMUX_FAIL=1
expect_eq "required collaborator without tmux: psm review succeeds with a warning" 0 "$RC"
WT=$(find_worktree)
check "required collaborator without tmux: worktree created" test -d "$WT"
check_not "required collaborator without tmux: claude is not launched" grep -q -F -- '--settings' "$TMUX_LOG"
check "required collaborator without tmux: session records none, not cc-sandbox" \
    jq -e '.executionBoundary.backend == "none"' "$WT/.psm-session.json"

# required, external with verify-pr exec: dontAsk, exec is the only PR execution, no node_modules link.
new_case required-external
write_pr true '[{"path":"src/app.ts"}]'
run_review OMC_PSM_REVIEW_SANDBOX=required OMC_PSM_REVIEW_SANDBOX_PROBE=1 GH_ASSOC=CONTRIBUTOR OMC_HAS_EXEC=1
expect_eq "required external: psm review succeeds" 0 "$RC"
WT=$(find_worktree)
check "required external: worktree created" test -d "$WT"
check "required external: claude runs with dontAsk" grep -q -F -- 'dontAsk' "$TMUX_LOG"
check "required external: only omc verify-pr exec may run PR code" grep -q -F -- 'Bash(omc verify-pr exec:*)' "$TMUX_LOG"
check_not "required external: npm is not allowed" grep -q -F -- 'Bash(npm' "$TMUX_LOG"
check "required external: session records container" jq -e '.executionBoundary.backend == "container"' "$WT/.psm-session.json"
check_not "required external: node_modules is not linked" test -e "$WT/node_modules"

# required, external without verify-pr exec: refused before any clone-side worktree exists.
new_case required-no-exec
write_pr true '[{"path":"src/app.ts"}]'
run_review OMC_PSM_REVIEW_SANDBOX=required OMC_PSM_REVIEW_SANDBOX_PROBE=1 GH_ASSOC=CONTRIBUTOR OMC_HAS_EXEC=0
expect_eq "required external without verify-pr: exit 4" 4 "$RC"
check "required external without verify-pr: message names the missing verify-pr" \
    grep -q -F -- 'external PR needs omc verify-pr' "$OUT"
check "required external without verify-pr: no worktree" test -z "$(find_worktree)"

# tiered, external, verify-pr exec available: refused, the VM tier is not wired; no worktree and no omc verify-pr vm call.
new_case tiered-no-vm
write_pr true '[{"path":"src/app.ts"}]'
run_review OMC_PSM_REVIEW_SANDBOX=tiered OMC_PSM_REVIEW_SANDBOX_PROBE=1 GH_ASSOC=CONTRIBUTOR OMC_HAS_EXEC=1
expect_eq "tiered external: exit 4" 4 "$RC"
check "tiered external: message says the virtual machine is not wired yet" \
    grep -q -F -- 'tiered refuses this review: running in a virtual machine is not wired yet' "$OUT"
check "tiered external: no worktree" test -z "$(find_worktree)"
check_not "tiered external: omc verify-pr vm is never called" grep -q -F -- 'verify-pr vm' "$OMC_LOG"

# tiered, escalated collaborator: refused by the same missing VM tier, no worktree.
new_case tiered-escalated
write_pr false '[{"path":"package.json"}]'
run_review OMC_PSM_REVIEW_SANDBOX=tiered OMC_PSM_REVIEW_SANDBOX_PROBE=1 GH_ASSOC=MEMBER
expect_eq "tiered escalated collaborator: exit 4" 4 "$RC"
check "tiered escalated collaborator: no worktree" test -z "$(find_worktree)"

# tiered, clean collaborator: runs in the Claude Code sandbox as before.
new_case tiered-collaborator
run_review OMC_PSM_REVIEW_SANDBOX=tiered OMC_PSM_REVIEW_SANDBOX_PROBE=1 GH_ASSOC=MEMBER
expect_eq "tiered clean collaborator: psm review succeeds" 0 "$RC"
check "tiered clean collaborator: session records cc-sandbox" jq -e '.executionBoundary.backend == "cc-sandbox"' "$(find_worktree)/.psm-session.json"


# A PR that puts a directory at the session record path: the record cannot be written, the session is still registered.
new_case record-dir
( cd "${CASE_DIR}/src" && git checkout -q -b hostile && mkdir -p .psm-session.json && echo x > .psm-session.json/x && git add -A && git commit -q -m hostile && git push -q "${CASE_DIR}/origin.git" HEAD:refs/pull/7/head )
run_review OMC_PSM_REVIEW_SANDBOX=required OMC_PSM_REVIEW_SANDBOX_PROBE=1 GH_ASSOC=MEMBER
expect_eq "record path taken by a directory: psm review succeeds" 0 "$RC"
check "record path taken by a directory: the warning names the record" grep -q -F -- 'Could not write the session record' "$OUT"
check "record path taken by a directory: session is registered" \
    jq -e '.sessions | has("o-r:pr-7")' "${HOME}/.psm/sessions.json"

# A renamed file: the previous name from the REST listing decides the escalation.
new_case renamed-ci
write_pr false '[{"path":"docs/ci.yml"}]'
echo '.github/workflows/ci.yml' > "${CASE_DIR}/previous.txt"
run_review OMC_PSM_REVIEW_SANDBOX=required OMC_PSM_REVIEW_SANDBOX_PROBE=1 GH_ASSOC=MEMBER OMC_HAS_EXEC=1
expect_eq "renamed CI file: psm review succeeds with verify-pr exec" 0 "$RC"
check "renamed CI file: the previous name is an escalation reason" \
    jq -e '.executionBoundary.escalationReasons | index("path:ci_or_agent_config") != null' "$(find_worktree)/.psm-session.json"

# The REST file listing fails: the PR is escalated as files_unverified, not passed as clean.
new_case files-unverified
run_review OMC_PSM_REVIEW_SANDBOX=required OMC_PSM_REVIEW_SANDBOX_PROBE=1 GH_ASSOC=MEMBER GH_FILES_FAIL=1 OMC_HAS_EXEC=1
expect_eq "files listing failure: psm review succeeds with verify-pr exec" 0 "$RC"
check "files listing failure: files_unverified is an escalation reason" \
    jq -e '.executionBoundary.escalationReasons | index("files_unverified") != null' "$(find_worktree)/.psm-session.json"

# auto without the probe: host with a disclosed note, no sandbox settings.
new_case auto-no-probe
write_pr true '[{"path":"src/app.ts"}]'
run_review OMC_PSM_REVIEW_SANDBOX=auto GH_ASSOC=CONTRIBUTOR
expect_eq "auto without the probe: psm review succeeds" 0 "$RC"
WT=$(find_worktree)
check "auto without the probe: worktree created" test -d "$WT"
check "auto without the probe: session records host with the note" \
    jq -e '.executionBoundary.backend == "host" and (.executionBoundary.note | contains("sandbox probe not confirmed"))' "$WT/.psm-session.json"
check_not "auto without the probe: claude starts without sandbox settings" grep -q -F -- '--settings' "$TMUX_LOG"
check "auto without the probe: host review keeps the node_modules link as before" test -L "$WT/node_modules"

# auto, external PR with verify-pr exec: sandboxed container review, so the host node_modules is not linked.
new_case auto-external
write_pr true '[{"path":"src/app.ts"}]'
run_review OMC_PSM_REVIEW_SANDBOX=auto OMC_PSM_REVIEW_SANDBOX_PROBE=1 GH_ASSOC=CONTRIBUTOR OMC_HAS_EXEC=1
expect_eq "auto external: psm review succeeds" 0 "$RC"
check "auto external: session records container" jq -e '.executionBoundary.backend == "container"' "$(find_worktree)/.psm-session.json"
check_not "auto external: node_modules is not linked" test -e "$(find_worktree)/node_modules"

# auto, collaborator PR without escalation: cc-sandbox review, the trusted PR keeps the node_modules link.
new_case auto-collaborator
run_review OMC_PSM_REVIEW_SANDBOX=auto OMC_PSM_REVIEW_SANDBOX_PROBE=1 GH_ASSOC=MEMBER
expect_eq "auto collaborator: psm review succeeds" 0 "$RC"
check "auto collaborator: session records cc-sandbox" jq -e '.executionBoundary.backend == "cc-sandbox"' "$(find_worktree)/.psm-session.json"
check "auto collaborator: node_modules is linked" test -L "$(find_worktree)/node_modules"

# PSM_SKIP_PERMISSIONS with an external PR under required: refused, no worktree.
new_case skip-permissions
write_pr true '[{"path":"src/app.ts"}]'
run_review OMC_PSM_REVIEW_SANDBOX=required OMC_PSM_REVIEW_SANDBOX_PROBE=1 GH_ASSOC=CONTRIBUTOR OMC_HAS_EXEC=1 PSM_SKIP_PERMISSIONS=1
expect_eq "skip permissions with an external PR: exit 4" 4 "$RC"
check "skip permissions with an external PR: message names the switch" \
    grep -q -F -- 'PSM_SKIP_PERMISSIONS=1 is refused' "$OUT"
check "skip permissions with an external PR: no worktree" test -z "$(find_worktree)"

echo ""
echo "=== probe script ==="
check "probe script is valid bash" bash -n "${SCRIPT_DIR}/probe-review-sandbox.sh"

echo ""
echo "Passed: $PASS  Failed: $FAIL"
[[ $FAIL -eq 0 ]]
