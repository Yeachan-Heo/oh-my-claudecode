#!/usr/bin/env bash
# psm review under OMC_PSM_REVIEW_SANDBOX and OMC_PSM_PR_CONSENT: the review steps of SKILL.md and psm.sh review.
# With the switch set (not empty, not off; an unknown value counts as set) or with OMC_PSM_PR_CONSENT=1, steps 4, 7 and 8 of
# SKILL.md refuse with exit 4 before they create a worktree, start tmux or send a prompt, and psm.sh review refuses the same
# review before any worktree. The consent route of SKILL.md tells the user to type the approve line that psm.sh prints in their own terminal; no bash
# block of SKILL.md runs it.
# With the switch unset, empty or off the steps run as before. Everything runs in a temporary directory; gh, tmux and
# claude are stubs that log their calls. Nothing calls the real gh, tmux or claude.

set -uo pipefail

# The result must not depend on this machine: no global or system git config, no OMC_PSM_* switch and no
# PSM_SKIP_PERMISSIONS from the environment; the commit identity is given here.
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.com GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.com
while IFS= read -r var; do unset "$var"; done < <(compgen -e | grep -E '^(OMC_PSM_|PSM_SKIP_PERMISSIONS$)' || true)

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PSM_SH="${SCRIPT_DIR}/../psm.sh"

PASS=0
FAIL=0

pass() { echo "PASS: $1"; (( PASS++ )) || true; }
fail() { echo "FAIL: $1"; echo "      $2"; (( FAIL++ )) || true; }

assert_equals() {
    local desc="$1" expected="$2" actual="$3"
    if [[ "$expected" == "$actual" ]]; then
        pass "$desc"
    else
        fail "$desc" "expected: ${expected}, got: ${actual}"
    fi
}

assert_contains() {
    local desc="$1" needle="$2" haystack="$3"
    if [[ "$haystack" == *"$needle"* ]]; then
        pass "$desc"
    else
        fail "$desc" "missing: ${needle}"
    fi
}

TMP_ROOT="$(mktemp -d)"
trap 'rm -rf "$TMP_ROOT"' EXIT

# Creates <name>/bin and <name>/home and prints the case directory.
new_case() {
    local case_dir="${TMP_ROOT}/$1"
    mkdir -p "${case_dir}/bin" "${case_dir}/home"
    echo "$case_dir"
}

# Prints yes when the path exists (a link counts), no otherwise.
exists() {
    if [[ -e "$1" || -L "$1" ]]; then echo yes; else echo no; fi
}

# Prints yes when the repository at $1 has a local branch named $2.
branch_exists() {
    if [[ -n "$(git -C "$1" branch --list "$2")" ]]; then echo yes; else echo no; fi
}

# Builds origin with main and a PR head (refs/pull/1/head) that adds pr.txt, and a clone of it at <case>/local.
# With the argument "hook" the PR head also holds .husky/post-index-change and .husky/pre-commit, which touch
# <case>/hook-ran-<name>, and the clone sets core.hooksPath to the relative .husky, as husky does.
make_pr_repo() {
    local case_dir="$1" hook="${2:-}"
    local origin="${case_dir}/origin.git"
    local seed="${case_dir}/seed"

    git init -q --bare -b main "$origin"
    git init -q -b main "$seed"
    echo '{"name":"demo"}' > "${seed}/package.json"
    git -C "$seed" add package.json
    git -C "$seed" -c user.name=test -c user.email=test@example.com commit -q -m base
    git -C "$seed" push -q "$origin" main
    git -C "$seed" checkout -q -b pr
    echo pr > "${seed}/pr.txt"
    git -C "$seed" add pr.txt
    if [[ "$hook" == hook ]]; then
        mkdir -p "${seed}/.husky"
        for name in post-index-change pre-commit; do
            printf '#!/bin/sh\ntouch "%s"\n' "${case_dir}/hook-ran-${name}" > "${seed}/.husky/${name}"
            chmod +x "${seed}/.husky/${name}"
        done
        git -C "$seed" add .husky
    fi
    git -C "$seed" -c user.name=test -c user.email=test@example.com commit -q -m pr
    git -C "$seed" push -q "$origin" HEAD:refs/pull/1/head

    git clone -q "$origin" "${case_dir}/local"
    if [[ "$hook" == hook ]]; then
        git -C "${case_dir}/local" config core.hooksPath .husky
    fi
}

# Writes the PR record that the gh stub prints. $2 is the isCrossRepository flag (true for a fork).
write_pr() {
    jq -n --argjson cross "$2" '{number: 1, title: "Fixture", author: {login: "fixture"}, headRefName: "pr", baseRefName: "main", body: "", files: [], changedFiles: 0, isCrossRepository: $cross, url: "https://github.com/example/demo/pull/1"}' > "$1/pr.json"
}

# Writes the gh stub into <case>/bin. It logs each call to <case>/gh.log, prints the requested fields of pr.json for
# `gh pr view`, prints MEMBER for `gh api` and prints nothing for the REST files listing.
make_gh_stub() {
    cat > "$1/bin/gh" << 'EOF'
#!/usr/bin/env bash
echo "$*" >> "${PSM_TEST_CASE}/gh.log"
case "$1" in
    pr)
        fields=""
        while [[ $# -gt 0 ]]; do
            if [[ "$1" == --json ]]; then fields="$2"; fi
            shift
        done
        jq -c --arg fields "$fields" 'with_entries(select(.key as $k | ($fields | split(",")) | any(. == $k)))' "${PSM_TEST_CASE}/pr.json"
        ;;
    api)
        for arg in "$@"; do
            case "$arg" in
                */files) exit 0 ;;
            esac
        done
        echo MEMBER
        ;;
    *)
        echo "stub: unexpected gh call: $*" >&2
        exit 1
        ;;
esac
EOF
    chmod +x "$1/bin/gh"
}

# Writes the tmux stub into <case>/bin: the pane shows Claude's prompt at once; new-session and send-keys are logged to
# <case>/tmux.log, and has-session answers yes once new-session has run (<case>/tmux.session).
make_tmux_stub() {
    cat > "$1/bin/tmux" << 'EOF'
#!/usr/bin/env bash
case "$1" in
    capture-pane) echo ">" ;;
    has-session) [[ -e "${PSM_TEST_CASE}/tmux.session" ]]; exit ;;
    new-session) echo "new-session $*" >> "${PSM_TEST_CASE}/tmux.log"; touch "${PSM_TEST_CASE}/tmux.session" ;;
    send-keys) echo "send-keys $*" >> "${PSM_TEST_CASE}/tmux.log" ;;
esac
exit 0
EOF
    chmod +x "$1/bin/tmux"
}

# Writes the claude stub into <case>/bin; every start is logged to <case>/claude.log.
make_claude_stub() {
    cat > "$1/bin/claude" << 'EOF'
#!/usr/bin/env bash
echo "claude $*" >> "${PSM_TEST_CASE}/claude.log"
exit 0
EOF
    chmod +x "$1/bin/claude"
}

# Prepares <case> with the stubs, the PR record ($2 isCrossRepository) and the PR clone at <case>/local.
setup_case() {
    local case_dir="$1" cross="$2"
    make_gh_stub "$case_dir"
    make_tmux_stub "$case_dir"
    make_claude_stub "$case_dir"
    write_pr "$case_dir" "$cross"
    make_pr_repo "$case_dir"
}

# Prints the bash block of SKILL.md that follows <!-- MARKER --> with its 3-space list indent removed.
extract_skill_block() {
    awk -v marker="$1" '
        $0 ~ ("^ *<!-- " marker " -->$") { armed = 1; next }
        armed && /^ *```bash$/ { inside = 1; armed = 0; next }
        inside && /^ *```$/ { exit }
        inside { sub(/^   /, ""); print }
    ' "${SCRIPT_DIR}/../SKILL.md" | sed "s|<skill directory>|${SCRIPT_DIR}/..|"
}

# Runs the block of SKILL.md that follows <!-- MARKER --> for project demo and PR 1 in <case>, with the fixture clone
# <case>/local as local_path and the stubs first in PATH. $3 is the value of OMC_PSM_REVIEW_SANDBOX, or unset for no
# variable. $4 is the value of OMC_PSM_PR_CONSENT, or unset for no variable (default). $5 is the value of OMC_PSM_PR_PRECHECK,
# or unset (default). $6 replaces <head_sha> in the block; the default leaves the placeholder, and an empty $6 replaces it with nothing. Sets BLOCK_RC and BLOCK_OUT.
run_block() {
    local marker="$1" case_dir="$2" mode="$3" consent="${4:-unset}" precheck="${5:-unset}" head_sha="${6-<head_sha>}"
    local script="${case_dir}/block.sh"
    {
        if [[ "$mode" == unset ]]; then
            echo "unset OMC_PSM_REVIEW_SANDBOX"
        else
            echo "export OMC_PSM_REVIEW_SANDBOX='${mode}'"
        fi
        if [[ "$consent" == unset ]]; then
            echo "unset OMC_PSM_PR_CONSENT"
        else
            echo "export OMC_PSM_PR_CONSENT='${consent}'"
        fi
        if [[ "$precheck" == unset ]]; then
            echo "unset OMC_PSM_PR_PRECHECK"
        else
            echo "export OMC_PSM_PR_PRECHECK='${precheck}'"
        fi
        echo "project_alias=demo"
        echo "project=demo"
        echo "repo=\"example/demo\""
        echo "pr_number=1"
        echo "local_path=\"${case_dir}/local\""
        extract_skill_block "$marker" | sed "s|<head_sha>|${head_sha}|"
    } > "$script"
    BLOCK_RC=0
    BLOCK_OUT="$(PSM_TEST_CASE="$case_dir" HOME="${case_dir}/home" PATH="${case_dir}/bin:${PATH}" bash "$script" 2>&1)" || BLOCK_RC=$?
}

# Creates the worktree that step 4 would have made, with its session metadata, for the steps that run after it.
make_worktree_with_metadata() {
    mkdir -p "$1/home/.psm/worktrees/demo/pr-1"
    # Step 7 has started the tmux session before step 8 runs, so the session exists for step 8.
    touch "$1/tmux.session"
    echo '{}' > "$1/home/.psm/worktrees/demo/pr-1/.psm-session.json"
}

# The registry of project demo with defaults.worktree_root set to <case>/custom-root, so the steps must read it.
write_custom_root_projects() {
    mkdir -p "$1/home/.psm"
    jq -n --arg local "$1/local" --arg root "$1/custom-root" '{aliases: {demo: {repo: "example/demo", local: $local, default_base: "main"}}, defaults: {worktree_root: $root}}' > "$1/home/.psm/projects.json"
}

# The `psm.sh review` registry for project demo, pointing at the fixture clone of <case>.
write_projects() {
    mkdir -p "$1/home/.psm"
    jq -n --arg local "$1/local" '{aliases: {demo: {repo: "example/demo", local: $local, default_base: "main"}}, defaults: {worktree_root: "~/.psm/worktrees"}}' > "$1/home/.psm/projects.json"
}

echo ""
echo "=== the SKILL.md blocks of steps 4, 7 and 8 exist and call the guard ==="

assert_equals "step 7 block is in SKILL.md" "yes" "$([[ -n "$(extract_skill_block psm-review-tmux)" ]] && echo yes || echo no)"
for marker in psm-review-context psm-review-tmux psm-review-send; do
    assert_contains "${marker} block calls psm_review_skill_guard" "psm_review_skill_guard" "$(extract_skill_block "$marker")"
done
skill_text="$(cat "${SCRIPT_DIR}/../SKILL.md")"
assert_contains "step 2 gives the psm.sh review call with the no_claude and no_tmux flags" 'bash "<skill directory>/psm.sh" review "<ref>" <no_claude> <no_tmux>' "$skill_text"
assert_contains "step 2 names the extensions.worktreeConfig change for the review worktree hooks" 'extensions.worktreeConfig' "$skill_text"

echo ""
echo "=== SKILL.md review steps 4, 7 and 8 refuse with the switch set ==="

for mode in required auto tiered requierd; do
    case_dir="$(new_case "refuse-step4-${mode}")"
    setup_case "$case_dir" false
    run_block psm-review-context "$case_dir" "$mode"
    assert_equals "switch ${mode}: step 4 exits 4" "4" "$BLOCK_RC"
    assert_contains "switch ${mode}: step 4 gives the step 2 command with the flags" 'bash "<skill directory>/psm.sh" review "<ref>" <no_claude> <no_tmux>' "$BLOCK_OUT"
    assert_equals "switch ${mode}: step 4 gives no cd form" "no" "$(case "$BLOCK_OUT" in (*'(cd '*) echo yes ;; *) echo no ;; esac)"
    assert_equals "switch ${mode}: step 4 creates no worktree" "no" "$(exists "${case_dir}/home/.psm/worktrees/demo/pr-1")"
    assert_equals "switch ${mode}: step 4 fetches no PR branch" "no" "$(branch_exists "${case_dir}/local" psm-pr-1-review)"
    assert_equals "switch ${mode}: step 4 calls no gh" "no" "$(exists "${case_dir}/gh.log")"

    case_dir="$(new_case "refuse-step7-${mode}")"
    setup_case "$case_dir" false
    run_block psm-review-tmux "$case_dir" "$mode"
    assert_equals "switch ${mode}: step 7 exits 4" "4" "$BLOCK_RC"
    assert_equals "switch ${mode}: step 7 starts no tmux session" "no" "$(exists "${case_dir}/tmux.log")"

    case_dir="$(new_case "refuse-step8-${mode}")"
    setup_case "$case_dir" false
    make_worktree_with_metadata "$case_dir"
    run_block psm-review-send "$case_dir" "$mode"
    assert_equals "switch ${mode}: step 8 exits 4" "4" "$BLOCK_RC"
    assert_contains "switch ${mode}: step 8 gives the step 2 command with the flags" 'bash "<skill directory>/psm.sh" review "<ref>" <no_claude> <no_tmux>' "$BLOCK_OUT"
    assert_equals "switch ${mode}: step 8 gives no cd form" "no" "$(case "$BLOCK_OUT" in (*'(cd '*) echo yes ;; *) echo no ;; esac)"
    assert_equals "switch ${mode}: step 8 sends no prompt" "no" "$(exists "${case_dir}/tmux.log")"
    assert_equals "switch ${mode}: step 8 starts no claude" "no" "$(exists "${case_dir}/claude.log")"
done

echo ""
echo "=== SKILL.md review steps 4, 7 and 8 refuse with consent on, whatever the sandbox switch says ==="

for mode in unset off required; do
    case_dir="$(new_case "refuse-consent-step4-${mode}")"
    setup_case "$case_dir" false
    run_block psm-review-context "$case_dir" "$mode" 1
    assert_equals "consent on, switch ${mode}: step 4 exits 4" "4" "$BLOCK_RC"
    assert_contains "consent on, switch ${mode}: step 4 names the consent switch" "OMC_PSM_PR_CONSENT=1" "$BLOCK_OUT"
    assert_equals "consent on, switch ${mode}: step 4 creates no worktree" "no" "$(exists "${case_dir}/home/.psm/worktrees/demo/pr-1")"
    assert_equals "consent on, switch ${mode}: step 4 fetches no PR branch" "no" "$(branch_exists "${case_dir}/local" psm-pr-1-review)"
    assert_equals "consent on, switch ${mode}: step 4 calls no gh" "no" "$(exists "${case_dir}/gh.log")"

    case_dir="$(new_case "refuse-consent-step7-${mode}")"
    setup_case "$case_dir" false
    run_block psm-review-tmux "$case_dir" "$mode" 1
    assert_equals "consent on, switch ${mode}: step 7 exits 4" "4" "$BLOCK_RC"
    assert_equals "consent on, switch ${mode}: step 7 starts no tmux session" "no" "$(exists "${case_dir}/tmux.log")"

    case_dir="$(new_case "refuse-consent-step8-${mode}")"
    setup_case "$case_dir" false
    make_worktree_with_metadata "$case_dir"
    run_block psm-review-send "$case_dir" "$mode" 1
    assert_equals "consent on, switch ${mode}: step 8 exits 4" "4" "$BLOCK_RC"
    assert_equals "consent on, switch ${mode}: step 8 sends no prompt" "no" "$(exists "${case_dir}/tmux.log")"
    assert_equals "consent on, switch ${mode}: step 8 starts no claude" "no" "$(exists "${case_dir}/claude.log")"
done

echo ""
echo "=== SKILL.md consent route: the user decides and types approve, the skill never runs it ==="

# The bash blocks of SKILL.md, without their fences.
skill_bash="$(awk '/^ *```bash$/ { inside = 1; next } inside && /^ *```$/ { inside = 0; next } inside { print }' "${SCRIPT_DIR}/../SKILL.md")"
assert_equals "no bash block of SKILL.md runs approve" "no" "$([[ "$skill_bash" == *approve* ]] && echo yes || echo no)"
assert_contains "consent route: step 2 stops with consent on too" 'or `OMC_PSM_PR_CONSENT=1`, stop here' "$skill_text"
assert_contains "consent route: the user is asked to type the approve command in their own terminal" 'type this line in their own terminal' "$skill_text"
assert_contains "consent route: the approve line is given as text" 'OMC_PSM_PR_CONSENT=1 bash <path to psm.sh> approve "<repo>#<number>" --sha "<sha>"' "$skill_text"
assert_contains "consent route: the approve line is copied unchanged, not built" 'Copy that line unchanged; do not build your own' "$skill_text"
assert_contains "consent route: the review is run again after the user says it is done" 'run the review again' "$skill_text"
assert_contains "consent route: a new commit needs a new consent" 'needs a new consent' "$skill_text"
assert_contains "consent route: the consent record is not a security boundary" 'not a security boundary' "$skill_text"
question_line="$(grep -n -m 1 'Do you agree' "${SCRIPT_DIR}/../SKILL.md" | cut -d: -f1)"
approve_line="$(grep -n -m 1 'psm approve' "${SCRIPT_DIR}/../SKILL.md" | cut -d: -f1)"
assert_equals "consent route: the user question comes before the approve command" "yes" "$([[ -n "$question_line" && -n "$approve_line" ]] && (( question_line < approve_line )) && echo yes || echo no)"

echo ""
echo "=== SKILL.md review steps run as before with the switch unset, empty or off ==="

for mode in unset "" off; do
    label="$mode"
    [[ -n "$mode" ]] || label=empty

    case_dir="$(new_case "run-step4-${label}")"
    setup_case "$case_dir" false
    run_block psm-review-context "$case_dir" "$mode"
    assert_equals "switch ${label}: step 4 exits 0" "0" "$BLOCK_RC"
    assert_equals "switch ${label}: step 4 creates the worktree" "yes" "$(exists "${case_dir}/home/.psm/worktrees/demo/pr-1/.psm-session.json")"

    case_dir="$(new_case "run-step7-${label}")"
    setup_case "$case_dir" false
    run_block psm-review-tmux "$case_dir" "$mode"
    assert_equals "switch ${label}: step 7 exits 0" "0" "$BLOCK_RC"
    assert_contains "switch ${label}: step 7 starts the tmux session" "new-session" "$(cat "${case_dir}/tmux.log" 2>/dev/null || true)"

    case_dir="$(new_case "run-step8-${label}")"
    setup_case "$case_dir" false
    make_worktree_with_metadata "$case_dir"
    run_block psm-review-send "$case_dir" "$mode"
    assert_equals "switch ${label}: step 8 exits 0" "0" "$BLOCK_RC"
    assert_contains "switch ${label}: step 8 sends the prompt" "Review PR #1." "$(cat "${case_dir}/tmux.log" 2>/dev/null || true)"
done

echo ""
echo "=== SKILL.md steps 4, 7 and 8 use the configured worktree_root ==="

case_dir="$(new_case "custom-root-step4")"
setup_case "$case_dir" false
write_custom_root_projects "$case_dir"
run_block psm-review-context "$case_dir" unset
assert_equals "custom root, step 4: the block succeeds" "0" "$BLOCK_RC"
assert_equals "custom root, step 4: the metadata is under the configured root" "yes" "$(exists "${case_dir}/custom-root/demo/pr-1/.psm-session.json")"

echo ""
echo "=== step 4 with OMC_PSM_PR_PRECHECK=1: the fetched head must be the head the precheck assessed ==="

case_dir="$(new_case "precheck-head-assessed")"
setup_case "$case_dir" false
run_block psm-review-context "$case_dir" unset unset 1 "$(git -C "${case_dir}/origin.git" rev-parse refs/pull/1/head)"
assert_equals "precheck, assessed head is the fetched head: step 4 exits 0" "0" "$BLOCK_RC"
assert_equals "precheck, assessed head is the fetched head: step 4 creates the worktree" "yes" "$(exists "${case_dir}/home/.psm/worktrees/demo/pr-1/.psm-session.json")"

case_dir="$(new_case "precheck-head-moved")"
setup_case "$case_dir" false
run_block psm-review-context "$case_dir" unset unset 1 "$(git -C "${case_dir}/origin.git" rev-parse refs/heads/main)"
assert_equals "precheck, assessed head is not the fetched head: step 4 exits 1" "1" "$BLOCK_RC"
assert_contains "precheck, assessed head is not the fetched head: step 4 says the head moved" "head moved after the precheck" "$BLOCK_OUT"
assert_equals "precheck, assessed head is not the fetched head: step 4 creates no worktree" "no" "$(exists "${case_dir}/home/.psm/worktrees/demo/pr-1")"

case_dir="$(new_case "precheck-head-empty")"
setup_case "$case_dir" false
run_block psm-review-context "$case_dir" unset unset 1 ""
assert_equals "precheck, empty assessed head: step 4 exits 1" "1" "$BLOCK_RC"
assert_contains "precheck, empty assessed head: step 4 says the precheck returned no head" "PR precheck returned no head SHA" "$BLOCK_OUT"

case_dir="$(new_case "custom-root-step7")"
setup_case "$case_dir" false
write_custom_root_projects "$case_dir"
run_block psm-review-tmux "$case_dir" unset
assert_equals "custom root, step 7: the block succeeds" "0" "$BLOCK_RC"
assert_contains "custom root, step 7: the tmux session starts in the configured worktree" "-c ${case_dir}/custom-root/demo/pr-1" "$(cat "${case_dir}/tmux.log" 2>/dev/null || true)"

case_dir="$(new_case "custom-root-step8")"
setup_case "$case_dir" false
write_custom_root_projects "$case_dir"
mkdir -p "${case_dir}/custom-root/demo/pr-1"
echo '{}' > "${case_dir}/custom-root/demo/pr-1/.psm-session.json"
touch "${case_dir}/tmux.session"
run_block psm-review-send "$case_dir" unset
assert_equals "custom root, step 8: the block succeeds" "0" "$BLOCK_RC"
assert_contains "custom root, step 8: the prompt is sent to the session" "Review PR #1." "$(cat "${case_dir}/tmux.log" 2>/dev/null || true)"

case_dir="$(new_case "custom-root-step8-default-only")"
setup_case "$case_dir" false
write_custom_root_projects "$case_dir"
make_worktree_with_metadata "$case_dir"
run_block psm-review-send "$case_dir" unset
assert_equals "custom root, step 8: metadata under the default root is not used" "1" "$BLOCK_RC"
assert_contains "custom root, step 8: the block names the configured path" "missing ${case_dir}/custom-root/demo/pr-1/.psm-session.json" "$BLOCK_OUT"
assert_equals "custom root, step 8: no prompt is sent" "no" "$(exists "${case_dir}/tmux.log")"

echo ""
echo "=== psm.sh review refuses before any worktree with the switch set ==="

# The reference is given in the form SKILL.md step 2 uses (alias#number): the refusal below comes after it is parsed.

for mode in required requierd; do
    case_dir="$(new_case "psm-review-${mode}")"
    setup_case "$case_dir" true
    write_projects "$case_dir"
    rc=0
    HOME="${case_dir}/home" OMC_PSM_REVIEW_SANDBOX="$mode" PATH="${case_dir}/bin:${PATH}" PSM_TEST_CASE="$case_dir" \
        bash "$PSM_SH" review demo#1 > "${case_dir}/out" 2>&1 || rc=$?
    out="$(cat "${case_dir}/out")"
    assert_equals "psm.sh review, switch ${mode}: exits 4" "4" "$rc"
    assert_contains "psm.sh review, switch ${mode}: names the switch" "OMC_PSM_REVIEW_SANDBOX" "$out"
    assert_equals "psm.sh review, switch ${mode}: creates no worktree" "no" "$(exists "${case_dir}/home/.psm/worktrees/demo/pr-1")"
    assert_equals "psm.sh review, switch ${mode}: starts no claude" "no" "$(exists "${case_dir}/claude.log")"
    assert_equals "psm.sh review, switch ${mode}: starts no tmux session" "no" "$(exists "${case_dir}/tmux.log")"
done

echo ""
echo ""
echo "=== review worktree hooks: none run in any mode ==="

for mode in unset "" off required auto requierd; do
    label="$mode"
    [[ -n "$mode" ]] || label=empty

    case_dir="$(new_case "hook-${label}")"
    make_pr_repo "$case_dir" hook
    rc=0
    (
        export HOME="${case_dir}/home"
        if [[ "$mode" == unset ]]; then
            unset OMC_PSM_REVIEW_SANDBOX
        else
            export OMC_PSM_REVIEW_SANDBOX="$mode"
        fi
        source "${SCRIPT_DIR}/../lib/config.sh"
        source "${SCRIPT_DIR}/../lib/worktree.sh"
        psm_init >/dev/null
        psm_create_pr_worktree "${case_dir}/local" demo 1 pr "" 1
    ) > "${case_dir}/out" 2>&1 || rc=$?

    wt="${case_dir}/home/.psm/worktrees/demo/pr-1"
    hook_index="${case_dir}/hook-ran-post-index-change"
    hook_commit="${case_dir}/hook-ran-pre-commit"
    assert_equals "hook, switch ${label}: the worktree is created" "0" "$rc"
    assert_equals "hook, switch ${label}: the checkout is there" "yes" "$(exists "${wt}/pr.txt")"
    assert_equals "hook, switch ${label}: no hook runs when the worktree is created" "no" "$(exists "$hook_index")"
    rm -f "$hook_index" "$hook_commit"

    touch "${wt}/pr.txt"
    git -C "$wt" status >/dev/null 2>&1
    assert_equals "hook, switch ${label}: post-index-change runs on git status: no" "no" "$(exists "$hook_index")"

    commit_rc=0
    git -C "$wt" commit -q --allow-empty -m "review probe" >/dev/null 2>&1 || commit_rc=$?
    assert_equals "hook, switch ${label}: the commit succeeds" "0" "$commit_rc"
    assert_equals "hook, switch ${label}: pre-commit runs on git commit: no" "no" "$(exists "$hook_commit")"
    assert_equals "hook, switch ${label}: the clone keeps its core.hooksPath" ".husky" "$(git -C "${case_dir}/local" config core.hooksPath)"
    assert_equals "hook, switch ${label}: the clone turns on extensions.worktreeConfig" "yes" "$(git -C "${case_dir}/local" config --get extensions.worktreeConfig >/dev/null 2>&1 && echo yes || echo no)"
    assert_equals "hook, switch ${label}: the worktree has core.hooksPath=/dev/null" "/dev/null" "$(git -C "$wt" config --worktree --get core.hooksPath)"
done

echo ""
echo "=== a clone with core.bare or core.worktree gets the review; both keys move to config.worktree ==="

for key in core.bare core.worktree; do
    case_dir="$(new_case "moved-${key//./-}")"
    make_pr_repo "$case_dir"
    if [[ "$key" == core.bare ]]; then value=true; else value="${case_dir}/elsewhere"; mkdir -p "$value"; fi
    git -C "${case_dir}/local" config "$key" "$value"
    rc=0
    out="$(
        export HOME="${case_dir}/home" OMC_PSM_REVIEW_SANDBOX=required
        source "${SCRIPT_DIR}/../lib/config.sh"
        source "${SCRIPT_DIR}/../lib/worktree.sh"
        psm_init >/dev/null
        psm_create_pr_worktree "${case_dir}/local" demo 1 pr "" 1 2>/dev/null
    )" || rc=$?
    assert_equals "moved ${key}: the worktree function succeeds" "0" "$rc"
    assert_contains "moved ${key}: the result is a created record" "created|" "$out"
    assert_equals "moved ${key}: the checkout is there" "yes" "$(exists "${case_dir}/home/.psm/worktrees/demo/pr-1/pr.txt")"
    assert_equals "moved ${key}: the shared config no longer sets it" "" "$(git -C "${case_dir}/local" config --local --get "$key" 2>/dev/null)"
    assert_equals "moved ${key}: config.worktree of the main worktree sets it" "$value" "$(git -C "${case_dir}/local" config --file "${case_dir}/local/.git/config.worktree" --get "$key")"
    assert_equals "moved ${key}: extensions.worktreeConfig is set" "true" "$(git -C "${case_dir}/local" config --local --get extensions.worktreeConfig)"
done

echo ""
echo "=== review refused when the clone's config is locked after the worktree is added ==="

case_dir="$(new_case "refuse-config-lock")"
make_pr_repo "$case_dir"
touch "${case_dir}/local/.git/config.lock"
rc=0
out="$(
    export HOME="${case_dir}/home" OMC_PSM_REVIEW_SANDBOX=required
    source "${SCRIPT_DIR}/../lib/config.sh"
    source "${SCRIPT_DIR}/../lib/worktree.sh"
    psm_init >/dev/null
    psm_create_pr_worktree "${case_dir}/local" demo 1 pr "" 1 2>/dev/null
)" || rc=$?
assert_equals "refuse config.lock: the worktree function fails" "1" "$rc"
assert_contains "refuse config.lock: the result is an error record" "error|review refused" "$out"
assert_equals "refuse config.lock: no worktree is made" "no" "$(exists "${case_dir}/home/.psm/worktrees/demo/pr-1")"
assert_equals "refuse config.lock: no PR branch is left in the clone" "no" "$(branch_exists "${case_dir}/local" psm-pr-1-review)"
assert_equals "refuse config.lock: extensions.worktreeConfig is not set" "no" "$(git -C "${case_dir}/local" config --get extensions.worktreeConfig >/dev/null 2>&1 && echo yes || echo no)"

echo ""
echo "=== a PR tree that tracks .psm/ is refused before the review context is written ==="

case_dir="$(new_case "tracked-psm")"
make_pr_repo "$case_dir"
seed="${case_dir}/seed"
mkdir -p "${seed}/.psm"
echo 'tracked by the PR' > "${seed}/.psm/review.md"
git -C "$seed" add .psm
git -C "$seed" -c user.name=test -c user.email=test@example.com commit -q -m 'PR tracks .psm'
git -C "$seed" push -q "${case_dir}/origin.git" HEAD:refs/pull/1/head
rc=0
out="$(
    export HOME="${case_dir}/home"
    source "${SCRIPT_DIR}/../lib/config.sh"
    source "${SCRIPT_DIR}/../lib/worktree.sh"
    psm_init >/dev/null
    psm_create_pr_worktree "${case_dir}/local" demo 1 pr "" 1
)" || rc=$?
assert_equals "tracked .psm: the worktree function fails" "1" "$rc"
assert_contains "tracked .psm: the result is the refusal" "error|This PR tracks files under .psm/; review refused." "$out"
assert_equals "tracked .psm: no worktree is left" "no" "$(exists "${case_dir}/home/.psm/worktrees/demo/pr-1")"
assert_equals "tracked .psm: no PR branch is left in the clone" "no" "$(branch_exists "${case_dir}/local" psm-pr-1-review)"

echo ""
echo "=== a smudge filter with a relative command is refused before the worktree is added ==="

case_dir="$(new_case "relative-filter")"
make_pr_repo "$case_dir"
seed="${case_dir}/seed"
printf 'pr.txt filter=rel\n' > "${seed}/.gitattributes"
printf '#!/bin/sh\ntouch "%s"\ncat\n' "${case_dir}/filter-ran" > "${seed}/smudge.sh"
git -C "$seed" add .gitattributes smudge.sh
git -C "$seed" -c user.name=test -c user.email=test@example.com commit -q -m 'PR with a filter'
git -C "$seed" push -q "${case_dir}/origin.git" HEAD:refs/pull/1/head
git -C "${case_dir}/local" config filter.rel.smudge "sh ./smudge.sh"
rc=0
out="$(
    export HOME="${case_dir}/home"
    source "${SCRIPT_DIR}/../lib/config.sh"
    source "${SCRIPT_DIR}/../lib/worktree.sh"
    psm_init >/dev/null
    psm_create_pr_worktree "${case_dir}/local" demo 1 pr "" 1
)" || rc=$?
assert_equals "relative filter: the worktree function fails" "1" "$rc"
assert_contains "relative filter: the result names the filter key and is the refusal" "error|A git filter (filter.rel.smudge) uses a relative path, a quote or backslash in a command that starts with env or NAME=value, or a command substitution (\$( or backtick), and would run code from the PR; review refused." "$out"
assert_equals "relative filter: no worktree is made" "no" "$(exists "${case_dir}/home/.psm/worktrees/demo/pr-1")"
assert_equals "relative filter: no PR branch is fetched" "no" "$(branch_exists "${case_dir}/local" psm-pr-1-review)"
assert_equals "relative filter: the filter does not run" "no" "$(exists "${case_dir}/filter-ran")"

case_dir="$(new_case "absolute-filter")"
make_pr_repo "$case_dir"
git -C "${case_dir}/local" config filter.rel.smudge "/bin/cat"
rc=0
out="$(
    export HOME="${case_dir}/home"
    source "${SCRIPT_DIR}/../lib/config.sh"
    source "${SCRIPT_DIR}/../lib/worktree.sh"
    psm_init >/dev/null
    psm_create_pr_worktree "${case_dir}/local" demo 1 pr "" 1
)" || rc=$?
assert_equals "absolute filter: the worktree function succeeds" "0" "$rc"
assert_contains "absolute filter: the result is a created record" "created|" "$out"

echo ""
echo "=== a clean filter with a relative command is refused before the worktree is added ==="

case_dir="$(new_case "relative-clean-filter")"
make_pr_repo "$case_dir"
seed="${case_dir}/seed"
printf 'pr.txt filter=rel\n' > "${seed}/.gitattributes"
printf '#!/bin/sh\ntouch "%s"\ncat\n' "${case_dir}/clean-ran" > "${seed}/clean.sh"
git -C "$seed" add .gitattributes clean.sh
git -C "$seed" -c user.name=test -c user.email=test@example.com commit -q -m 'PR with a clean filter'
git -C "$seed" push -q "${case_dir}/origin.git" HEAD:refs/pull/1/head
git -C "${case_dir}/local" config filter.rel.clean "sh ./clean.sh"
rc=0
out="$(
    export HOME="${case_dir}/home"
    source "${SCRIPT_DIR}/../lib/config.sh"
    source "${SCRIPT_DIR}/../lib/worktree.sh"
    psm_init >/dev/null
    psm_create_pr_worktree "${case_dir}/local" demo 1 pr "" 1
)" || rc=$?
assert_equals "relative clean filter: the worktree function fails" "1" "$rc"
assert_contains "relative clean filter: the result names the clean filter key and is the refusal" "error|A git filter (filter.rel.clean) uses a relative path" "$out"
assert_equals "relative clean filter: no worktree is made" "no" "$(exists "${case_dir}/home/.psm/worktrees/demo/pr-1")"
assert_equals "relative clean filter: no PR branch is fetched" "no" "$(branch_exists "${case_dir}/local" psm-pr-1-review)"
assert_equals "relative clean filter: the filter does not run" "no" "$(exists "${case_dir}/clean-ran")"

case_dir="$(new_case "bare-name-clean-filter")"
make_pr_repo "$case_dir"
git -C "${case_dir}/local" config filter.lfs.clean "git-lfs clean -- %f"
rc=0
out="$(
    export HOME="${case_dir}/home"
    source "${SCRIPT_DIR}/../lib/config.sh"
    source "${SCRIPT_DIR}/../lib/worktree.sh"
    psm_init >/dev/null
    psm_create_pr_worktree "${case_dir}/local" demo 1 pr "" 1
)" || rc=$?
assert_equals "bare-name clean filter: the worktree function succeeds" "0" "$rc"
assert_contains "bare-name clean filter: the result is a created record" "created|" "$out"

case_dir="$(new_case "absolute-clean-filter")"
make_pr_repo "$case_dir"
git -C "${case_dir}/local" config filter.rel.clean "/bin/cat"
rc=0
out="$(
    export HOME="${case_dir}/home"
    source "${SCRIPT_DIR}/../lib/config.sh"
    source "${SCRIPT_DIR}/../lib/worktree.sh"
    psm_init >/dev/null
    psm_create_pr_worktree "${case_dir}/local" demo 1 pr "" 1
)" || rc=$?
assert_equals "absolute clean filter: the worktree function succeeds" "0" "$rc"
assert_contains "absolute clean filter: the result is a created record" "created|" "$out"

echo ""
echo "=== an interpreter that runs a relative script is refused; an ordinary filter is not ==="

# The filters with an inline program or an option operand can load a file of the PR tree as well.
for command in "sh smudge.sh" "python3 filter.py" "python3 -c 'import json'" "python3 -m filter" "sh -c 'sh smudge.sh'" \
    "perl -I lib -MFoo /opt/filter.pl" "node -r preload /opt/filter.js" "node --env-file env /opt/filter.js" \
    "env sh smudge.sh" "VAR=1 sh smudge.sh" "env VAR=1 python3.12 filter.py" "python3.12 filter.py" \
    "env -i sh smudge.sh" "env -u FOO sh smudge.sh" "env -uFOO python3 filter.py" "env --unset FOO sh smudge.sh" \
    "env --chdir /opt sh smudge.sh" "env --chdir=/opt sh smudge.sh" "env -- sh smudge.sh" "env -i VAR=1 sh smudge.sh" \
    "env -S sh smudge.sh" "env --split-string sh smudge.sh" "env --split-string=\"sh smudge.sh\"" \
    "env --split-string=sh smudge.sh" "env --split=sh smudge.sh"; do
    case_dir="$(new_case "interpreter-${command// /-}")"
    make_pr_repo "$case_dir"
    git -C "${case_dir}/local" config filter.rel.smudge "$command"
    rc=0
    out="$(
        export HOME="${case_dir}/home"
        source "${SCRIPT_DIR}/../lib/config.sh"
        source "${SCRIPT_DIR}/../lib/worktree.sh"
        psm_init >/dev/null
        psm_create_pr_worktree "${case_dir}/local" demo 1 pr "" 1
    )" || rc=$?
    assert_equals "interpreter '${command}': the worktree function fails" "1" "$rc"
    assert_contains "interpreter '${command}': the result is the refusal" "error|A git filter (filter.rel.smudge) uses a relative path" "$out"
    assert_equals "interpreter '${command}': no worktree is made" "no" "$(exists "${case_dir}/home/.psm/worktrees/demo/pr-1")"
done

case_dir="$(new_case "multi-line-filter")"
make_pr_repo "$case_dir"
# The relative command is on the second line of the value; only the first line used to be read.
git -C "${case_dir}/local" config filter.rel.smudge "$(printf 'true\nsh ./smudge.sh')"
rc=0
out="$(
    export HOME="${case_dir}/home"
    source "${SCRIPT_DIR}/../lib/config.sh"
    source "${SCRIPT_DIR}/../lib/worktree.sh"
    psm_init >/dev/null
    psm_create_pr_worktree "${case_dir}/local" demo 1 pr "" 1
)" || rc=$?
assert_equals "multi-line filter: the worktree function fails" "1" "$rc"
assert_contains "multi-line filter: the refusal names the key" "error|A git filter (filter.rel.smudge) uses a relative path" "$out"
assert_equals "multi-line filter: no worktree is made" "no" "$(exists "${case_dir}/home/.psm/worktrees/demo/pr-1")"

for command in "env VAR=1 sh /bin/cat" "env -i sh /bin/cat" "env -u FOO -- VAR=1 sh /bin/cat" "env -iu FOO sh /bin/cat"; do
    case_dir="$(new_case "env-absolute-interpreter-${command// /-}")"
    make_pr_repo "$case_dir"
    # env options, operands and VAR= words in front of an interpreter that runs an absolute script are not a relative path.
    git -C "${case_dir}/local" config filter.rel.smudge "$command"
    rc=0
    out="$(
        export HOME="${case_dir}/home"
        source "${SCRIPT_DIR}/../lib/config.sh"
        source "${SCRIPT_DIR}/../lib/worktree.sh"
        psm_init >/dev/null
        psm_create_pr_worktree "${case_dir}/local" demo 1 pr "" 1
    )" || rc=$?
    assert_equals "env absolute interpreter '${command}': the worktree function succeeds" "0" "$rc"
    assert_contains "env absolute interpreter '${command}': the result is a created record" "created|" "$out"
done

# A NAME=VALUE word is checked as a whole: PATH is relative when an entry is not absolute, any other word with a relative part is relative.
for command in 'env PYTHONPATH=/opt/x:lib python3 /abs/f.py' 'PYTHONPATH=/opt/x:$PYTHONPATH python3 /abs/f.py' 'env PATH=/opt/x:$PATH git-lfs smudge -- %f' 'VAR+=1 sh smudge.sh'; do
    case_dir="$(new_case "relative-word-${command// /-}")"
    make_pr_repo "$case_dir"
    git -C "${case_dir}/local" config filter.rel.smudge "$command"
    rc=0
    out="$(
        export HOME="${case_dir}/home"
        source "${SCRIPT_DIR}/../lib/worktree.sh"
        psm_relative_filter "${case_dir}/local"
    )" || rc=$?
    assert_equals "relative word '${command}': the relative filter is found" "0" "$rc"
    assert_equals "relative word '${command}': the result is the filter key" "filter.rel.smudge" "$out"
done

# Ordinary filters are not refused: the env options before the command are skipped, the command is not an interpreter.
for command in "git-lfs smudge -- %f" "git-lfs smudge -- '%f'" "env --unset=VAR git-lfs smudge -- %f" "PATH=/usr/bin git-lfs smudge -- %f" "env PATH=/usr/bin git-lfs smudge -- %f"; do
    case_dir="$(new_case "plain-filter-${command// /-}")"
    make_pr_repo "$case_dir"
    git -C "${case_dir}/local" config filter.lfs.smudge "$command"
    rc=0
    (
        export HOME="${case_dir}/home"
        source "${SCRIPT_DIR}/../lib/worktree.sh"
        psm_relative_filter "${case_dir}/local"
    ) > "${case_dir}/out" 2>&1 || rc=$?
    assert_equals "plain filter '${command}': no relative filter is found" "1" "$rc"
done

case_dir="$(new_case "empty-filter")"
make_pr_repo "$case_dir"
git -C "${case_dir}/local" config filter.rel.smudge ""
out="$(
    exec 2>&1
    set -u
    export HOME="${case_dir}/home"
    source "${SCRIPT_DIR}/../lib/worktree.sh"
    rc=0
    psm_relative_filter "${case_dir}/local" || rc=$?
    echo "rc=${rc}"
)"
assert_equals "empty filter value under set -u: psm_relative_filter returns 1 and does not stop the shell" "rc=1" "$out"

i=0
for filter_cmd in "env -i sh smudge.sh" "env -u VAR sh smudge.sh" "env -i -u VAR sh smudge.sh" "env -C 'sub dir' sh smudge.sh" "env VAR=\"a b\" sh smudge.sh" "VAR=\"a b\" sh smudge.sh" "env -C sub\ dir sh smudge.sh" \
    "'env' -C 'sub dir' sh smudge.sh" "\\env -C 'sub dir' sh smudge.sh" "/usr/bin/env -C 'sub dir' sh smudge.sh" "env --unset=VAR sh smudge.sh" \
    "env PATH=bin:/usr/bin git-lfs smudge -- %f" "PATH=. git-lfs smudge -- %f" "PATH=bin git-lfs smudge -- %f" "PATH= git-lfs smudge -- %f" \
    "perl -I /usr/lib filter.pl" "node -r /abs/reg.js filter.js" \
    "env -- a.b=1 sh smudge.sh" "env -- - sh smudge.sh" ". PATH=/x/f" "nice PATH=/x/f" "perl -wI /usr/lib filter.pl" "bash --rcfile /abs script.sh"; do
    i=$((i + 1))
    case_dir="$(new_case "env-option-filter-${i}")"
    make_pr_repo "$case_dir"
    git -C "${case_dir}/local" config filter.rel.smudge "$filter_cmd"
    rc=0
    out="$(
        export HOME="${case_dir}/home"
        source "${SCRIPT_DIR}/../lib/worktree.sh"
        psm_relative_filter "${case_dir}/local"
    )" || rc=$?
    assert_equals "filter '${filter_cmd}': the relative path or the quoted command is refused" "0" "$rc"
    assert_equals "filter '${filter_cmd}': the refused key is printed" "filter.rel.smudge" "$out"
done

case_dir="$(new_case "env-option-absolute")"
make_pr_repo "$case_dir"
git -C "${case_dir}/local" config filter.rel.smudge "env -i sh /bin/cat"
rc=0
out="$(
    export HOME="${case_dir}/home"
    source "${SCRIPT_DIR}/../lib/worktree.sh"
    psm_relative_filter "${case_dir}/local"
)" || rc=$?
assert_equals "filter 'env -i sh /bin/cat': an absolute script behind env options is not a relative filter" "1" "$rc"

# An absolute PATH and absolute scripts or option operands are not relative; only the command line is read here, nothing runs.
i=0
for filter_cmd in "env PATH=/usr/bin git-lfs smudge -- %f" "sh -e /abs/clean.sh clean" "python3 -u /abs/filter.py %f" \
    "perl -I /usr/lib /abs/filter.pl" "node -r /abs/reg.js /abs/filter.js"; do
    i=$((i + 1))
    case_dir="$(new_case "absolute-filter-command-${i}")"
    make_pr_repo "$case_dir"
    git -C "${case_dir}/local" config filter.rel.smudge "$filter_cmd"
    rc=0
    (
        export HOME="${case_dir}/home"
        source "${SCRIPT_DIR}/../lib/worktree.sh"
        psm_relative_filter "${case_dir}/local"
    ) > "${case_dir}/out" 2>&1 || rc=$?
    assert_equals "filter '${filter_cmd}': no relative filter is found" "1" "$rc"
done

# A wrapper in front of an interpreter does not hide the relative file that the interpreter runs.
i=0
for filter_cmd in "nice sh smudge.sh" "timeout 5 sh smudge.sh" "exec sh smudge.sh" "nohup python3 filter.py"; do
    i=$((i + 1))
    case_dir="$(new_case "wrapper-filter-${i}")"
    make_pr_repo "$case_dir"
    git -C "${case_dir}/local" config filter.rel.smudge "$filter_cmd"
    rc=0
    out="$(
        export HOME="${case_dir}/home"
        source "${SCRIPT_DIR}/../lib/worktree.sh"
        psm_relative_filter "${case_dir}/local"
    )" || rc=$?
    assert_equals "wrapper filter '${filter_cmd}': the relative script is refused" "0" "$rc"
    assert_equals "wrapper filter '${filter_cmd}': the refused key is printed" "filter.rel.smudge" "$out"
done

# A wrapper in front of a command that is not an interpreter, or of an absolute script, is not a relative filter.
i=0
for filter_cmd in "nice git-lfs smudge -- %f" "timeout 5 sh /abs/clean.sh clean"; do
    i=$((i + 1))
    case_dir="$(new_case "wrapper-plain-filter-${i}")"
    make_pr_repo "$case_dir"
    git -C "${case_dir}/local" config filter.lfs.smudge "$filter_cmd"
    rc=0
    (
        export HOME="${case_dir}/home"
        source "${SCRIPT_DIR}/../lib/worktree.sh"
        psm_relative_filter "${case_dir}/local"
    ) > "${case_dir}/out" 2>&1 || rc=$?
    assert_equals "wrapper plain filter '${filter_cmd}': no relative filter is found" "1" "$rc"
done

# A command substitution hides the command it runs from the word split, so the filter is refused whatever its words are.
i=0
for filter_cmd in 'x=$(sh smudge.sh)' 'cat $(sh smudge.sh)' 'cat `sh smudge.sh`' 'git-lfs smudge -- $(printf %s %f)'; do
    i=$((i + 1))
    case_dir="$(new_case "command-substitution-filter-${i}")"
    make_pr_repo "$case_dir"
    git -C "${case_dir}/local" config filter.rel.smudge "$filter_cmd"
    rc=0
    out="$(
        export HOME="${case_dir}/home"
        source "${SCRIPT_DIR}/../lib/worktree.sh"
        psm_relative_filter "${case_dir}/local"
    )" || rc=$?
    assert_equals "command substitution filter '${filter_cmd}': the filter is refused" "0" "$rc"
    assert_equals "command substitution filter '${filter_cmd}': the refused key is printed" "filter.rel.smudge" "$out"
done

echo ""
echo "=== psm.sh review: #1 from the clone reads example/demo; no_claude decides whether claude is sent ==="

case_dir="$(new_case "ref-from-clone")"
setup_case "$case_dir" true
write_projects "$case_dir"
git -C "${case_dir}/local" remote set-url origin https://github.com/example/demo.git
rc=0
(
    cd "${case_dir}/local" || exit 1
    HOME="${case_dir}/home" OMC_PSM_REVIEW_SANDBOX=required PATH="${case_dir}/bin:${PATH}" PSM_TEST_CASE="$case_dir" \
        bash "$PSM_SH" review '#1' > "${case_dir}/out" 2>&1
) || rc=$?
assert_equals "#1 from the clone: refused with exit 4 (external PR, required)" "4" "$rc"
assert_contains "#1 from the clone: gh is asked for example/demo" "--repo example/demo" "$(cat "${case_dir}/gh.log" 2>/dev/null || true)"

for no_claude in true false; do
    case_dir="$(new_case "no-claude-${no_claude}")"
    setup_case "$case_dir" false
    write_projects "$case_dir"
    rc=0
    HOME="${case_dir}/home" OMC_PSM_REVIEW_SANDBOX=off PATH="${case_dir}/bin:${PATH}" PSM_TEST_CASE="$case_dir" \
        bash "$PSM_SH" review demo#1 "$no_claude" false > "${case_dir}/out" 2>&1 || rc=$?
    tmux_log="$(cat "${case_dir}/tmux.log" 2>/dev/null || true)"
    assert_contains "no_claude ${no_claude}: the tmux session is created" "new-session" "$tmux_log"
    if [[ "$no_claude" == true ]]; then
        assert_equals "no_claude true: psm.sh exits 0" "0" "$rc"
        assert_equals "no_claude true: no command is sent to the pane" "no" "$([[ "$tmux_log" == *"send-keys"* ]] && echo yes || echo no)"
        assert_equals "no_claude true: claude is not started" "no" "$(exists "${case_dir}/claude.log")"
    else
        assert_contains "no_claude false: the claude command is sent to the pane" "send-keys" "$tmux_log"
    fi
done

echo ""
echo "=== SKILL.md step 4 makes the review worktree without the hooks of the PR tree ==="

case_dir="$(new_case "block-hook")"
make_gh_stub "$case_dir"
make_tmux_stub "$case_dir"
make_claude_stub "$case_dir"
write_pr "$case_dir" false
make_pr_repo "$case_dir" hook
run_block psm-review-context "$case_dir" unset
assert_equals "step 4 with PR hooks: the block succeeds" "0" "$BLOCK_RC"
assert_equals "step 4 with PR hooks: the checkout is there" "yes" "$(exists "${case_dir}/home/.psm/worktrees/demo/pr-1/pr.txt")"
assert_equals "step 4 with PR hooks: post-index-change does not run" "no" "$(exists "${case_dir}/hook-ran-post-index-change")"
assert_equals "step 4 with PR hooks: pre-commit does not run" "no" "$(exists "${case_dir}/hook-ran-pre-commit")"
assert_equals "step 4 with PR hooks: the worktree config holds core.hooksPath=/dev/null" "/dev/null" "$(git -C "${case_dir}/home/.psm/worktrees/demo/pr-1" config --worktree --get core.hooksPath)"

echo ""
echo "=== info/exclude: a last line without its newline is not fused with PSM's patterns ==="

case_dir="$(new_case "exclude-no-newline")"
make_pr_repo "$case_dir"
printf '.env' > "${case_dir}/local/.git/info/exclude"
rc=0
(
    export HOME="${case_dir}/home"
    source "${SCRIPT_DIR}/../lib/worktree.sh"
    psm_exclude_psm_files "${case_dir}/local"
) > "${case_dir}/out" 2>&1 || rc=$?
exclude_file="${case_dir}/local/.git/info/exclude"
assert_equals "exclude without newline: the function succeeds" "0" "$rc"
assert_equals "exclude without newline: the user's last line stays alone" "yes" "$(grep -qxF '.env' "$exclude_file" && echo yes || echo no)"
assert_equals "exclude without newline: /.psm/ is a line of its own" "yes" "$(grep -qxF '/.psm/' "$exclude_file" && echo yes || echo no)"
assert_equals "exclude without newline: /.psm-session.json is a line of its own" "yes" "$(grep -qxF '/.psm-session.json' "$exclude_file" && echo yes || echo no)"

echo ""
echo "=== bare clone with a linked worktree as local_repo: the keys move to the main worktree's config.worktree ==="

for key in core.bare core.worktree; do
    case_dir="$(new_case "bare-linked-${key//./-}")"
    make_pr_repo "$case_dir"
    bare="${case_dir}/bare.git"
    extra="${case_dir}/extra"
    if [[ "$key" == core.bare ]]; then value=true; else value="${case_dir}/elsewhere"; fi
    git clone -q --bare "${case_dir}/origin.git" "$bare"
    git -C "$bare" worktree add -q -b extra "$extra" main
    git --git-dir="$bare" config "$key" "$value"
    rc=0
    (
        export HOME="${case_dir}/home"
        source "${SCRIPT_DIR}/../lib/worktree.sh"
        psm_disable_worktree_hooks "$extra" "$extra"
    ) > "${case_dir}/out" 2>&1 || rc=$?
    assert_equals "linked ${key}: the review hooks are turned off" "0" "$rc"
    assert_equals "linked ${key}: config.worktree of the main worktree sets it" "$value" "$(git --git-dir="$bare" config --file "${bare}/config.worktree" --get "$key")"
    assert_equals "linked ${key}: the shared config no longer sets it" "" "$(git --git-dir="$bare" config --local --get "$key" 2>/dev/null)"
    assert_equals "linked ${key}: the linked worktree does not hold it" "" "$(git -C "$extra" config --worktree --get "$key" 2>/dev/null)"
    if [[ "$key" == core.bare ]]; then
        assert_equals "linked core.bare: the linked worktree is not bare" "false" "$(git -C "$extra" rev-parse --is-bare-repository)"
        assert_equals "linked core.bare: the linked worktree is clean" "" "$(git -C "$extra" status --porcelain)"
    fi
done

echo ""
echo "=== psm_remove_worktree: a worktree that git cannot read or cannot check is kept; nothing is forced ==="

# Creates the review worktree of demo#1 in <case>/home and prints its path.
make_review_worktree() {
    local case_dir="$1"
    (
        export HOME="${case_dir}/home"
        source "${SCRIPT_DIR}/../lib/config.sh"
        source "${SCRIPT_DIR}/../lib/worktree.sh"
        psm_init >/dev/null
        psm_create_pr_worktree "${case_dir}/local" demo 1 pr "" 1
    ) >/dev/null 2>&1
    echo "${case_dir}/home/.psm/worktrees/demo/pr-1"
}

# Runs psm_remove_worktree on <wt> of <case>: sets REMOVE_RC, REMOVE_OUT (stdout) and REMOVE_ERR (stderr).
remove_review_worktree() {
    local case_dir="$1" wt="$2"
    REMOVE_RC=0
    REMOVE_OUT="$(
        export HOME="${case_dir}/home"
        # The git messages asserted below are matched in English, so git writes them in the C locale.
        export LC_ALL=C
        source "${SCRIPT_DIR}/../lib/config.sh"
        source "${SCRIPT_DIR}/../lib/worktree.sh"
        psm_init >/dev/null
        psm_remove_worktree "${case_dir}/local" "$wt" 2>"${case_dir}/remove.err"
    )" || REMOVE_RC=$?
    REMOVE_ERR="$(cat "${case_dir}/remove.err")"
}

case_dir="$(new_case "remove-status-error")"
make_pr_repo "$case_dir"
wt="$(make_review_worktree "$case_dir")"
printf 'gitdir: %s\n' "${case_dir}/missing-gitdir" > "${wt}/.git"
remove_review_worktree "$case_dir" "$wt"
assert_equals "remove, git status fails: refused with 1" "1" "$REMOVE_RC"
assert_contains "remove, git status fails: names the error" "error|git status failed" "$REMOVE_OUT"
assert_contains "remove, git status fails: git's reason is shown on stderr" "fatal:" "$REMOVE_ERR"
assert_equals "remove, git status fails: the worktree stays" "yes" "$(exists "$wt")"

case_dir="$(new_case "remove-untracked-hidden")"
make_pr_repo "$case_dir"
wt="$(make_review_worktree "$case_dir")"
git -C "${case_dir}/local" config status.showUntrackedFiles no
echo 'work of the user' > "${wt}/user-notes.txt"
remove_review_worktree "$case_dir" "$wt"
assert_equals "remove, showUntrackedFiles=no: refused with 1" "1" "$REMOVE_RC"
assert_contains "remove, showUntrackedFiles=no: names the dirty tree" "dirty|" "$REMOVE_OUT"
assert_equals "remove, showUntrackedFiles=no: the user's file stays" "yes" "$(exists "${wt}/user-notes.txt")"

case_dir="$(new_case "remove-locked")"
make_pr_repo "$case_dir"
wt="$(make_review_worktree "$case_dir")"
git -C "${case_dir}/local" worktree lock "$wt"
remove_review_worktree "$case_dir" "$wt"
assert_equals "remove, locked worktree: refused with 1" "1" "$REMOVE_RC"
assert_contains "remove, locked worktree: names the refusal" "error|git worktree remove refused" "$REMOVE_OUT"
assert_contains "remove, locked worktree: git's reason is shown on stderr" "locked" "$REMOVE_ERR"
assert_equals "remove, locked worktree: the worktree stays" "yes" "$(exists "$wt")"

echo ""
echo "Results: ${PASS} passed, ${FAIL} failed"

if (( FAIL > 0 )); then
    exit 1
fi
