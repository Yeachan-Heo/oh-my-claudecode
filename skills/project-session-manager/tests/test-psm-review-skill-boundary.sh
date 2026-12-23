#!/usr/bin/env bash
# psm review under OMC_PSM_REVIEW_SANDBOX: the review steps of SKILL.md and psm.sh review.
# With the switch set (not empty, not off; an unknown value counts as set) steps 4, 7 and 8 of SKILL.md refuse with exit 4
# before they create a worktree, start tmux or send a prompt, and psm.sh review refuses the same review before any worktree.
# With the switch unset, empty or off the steps run as before. Everything runs in a temporary directory; gh, tmux and
# claude are stubs that log their calls. Nothing calls the real gh, tmux or claude.

set -uo pipefail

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
    if printf '%s' "$haystack" | grep -qF -- "$needle"; then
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
# With the argument "hook" the PR head also holds .husky/post-checkout, which touches <case>/hook-ran, and the clone sets
# core.hooksPath to the relative .husky, as husky does.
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
        printf '#!/bin/sh\ntouch "%s"\n' "${case_dir}/hook-ran" > "${seed}/.husky/post-checkout"
        chmod +x "${seed}/.husky/post-checkout"
        git -C "$seed" add .husky/post-checkout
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

# Writes the tmux stub into <case>/bin: the pane shows Claude's prompt at once; new-session and send-keys are logged to <case>/tmux.log.
make_tmux_stub() {
    cat > "$1/bin/tmux" << 'EOF'
#!/usr/bin/env bash
case "$1" in
    capture-pane) echo ">" ;;
    new-session) echo "new-session $*" >> "${PSM_TEST_CASE}/tmux.log" ;;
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
# variable. Sets BLOCK_RC and BLOCK_OUT.
run_block() {
    local marker="$1" case_dir="$2" mode="$3"
    local script="${case_dir}/block.sh"
    {
        if [[ "$mode" == unset ]]; then
            echo "unset OMC_PSM_REVIEW_SANDBOX"
        else
            echo "export OMC_PSM_REVIEW_SANDBOX='${mode}'"
        fi
        echo "project_alias=demo"
        echo "project=demo"
        echo "repo=\"example/demo\""
        echo "pr_number=1"
        echo "local_path=\"${case_dir}/local\""
        echo "worktree_path=\"${case_dir}/home/.psm/worktrees/demo/pr-1\""
        echo "source \"${SCRIPT_DIR}/../lib/config.sh\""
        echo "psm_init >/dev/null"
        extract_skill_block "$marker"
    } > "$script"
    BLOCK_RC=0
    BLOCK_OUT="$(PSM_TEST_CASE="$case_dir" HOME="${case_dir}/home" PATH="${case_dir}/bin:${PATH}" bash "$script" 2>&1)" || BLOCK_RC=$?
}

# Creates the worktree that step 4 would have made, with its session metadata, for the steps that run after it.
make_worktree_with_metadata() {
    mkdir -p "$1/home/.psm/worktrees/demo/pr-1"
    echo '{}' > "$1/home/.psm/worktrees/demo/pr-1/.psm-session.json"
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
assert_contains "step 2 tells the reader to run psm.sh review under the switch" 'bash psm.sh review <ref>' "$skill_text"

echo ""
echo "=== SKILL.md review steps 4, 7 and 8 refuse with the switch set ==="

for mode in required auto tiered requierd; do
    case_dir="$(new_case "refuse-step4-${mode}")"
    setup_case "$case_dir" false
    run_block psm-review-context "$case_dir" "$mode"
    assert_equals "switch ${mode}: step 4 exits 4" "4" "$BLOCK_RC"
    assert_contains "switch ${mode}: step 4 names psm.sh review" "psm.sh review" "$BLOCK_OUT"
    assert_equals "switch ${mode}: step 4 creates no worktree" "no" "$(exists "${case_dir}/home/.psm/worktrees/demo/pr-1")"
    assert_equals "switch ${mode}: step 4 fetches no PR branch" "no" "$(branch_exists "${case_dir}/local" pr-1-review)"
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
    assert_contains "switch ${mode}: step 8 names psm.sh review" "psm.sh review" "$BLOCK_OUT"
    assert_equals "switch ${mode}: step 8 sends no prompt" "no" "$(exists "${case_dir}/tmux.log")"
    assert_equals "switch ${mode}: step 8 starts no claude" "no" "$(exists "${case_dir}/claude.log")"
done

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
echo "=== relative core.hooksPath: the PR's hooks run only with the switch unset, empty or off ==="

for mode in unset "" off required auto; do
    label="$mode"
    [[ -n "$mode" ]] || label=empty
    want=no
    if [[ "$mode" == unset || "$mode" == "" || "$mode" == off ]]; then want=yes; fi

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
    assert_equals "hook, switch ${label}: the worktree is created" "0" "$rc"
    assert_equals "hook, switch ${label}: the checkout is there" "yes" "$(exists "${case_dir}/home/.psm/worktrees/demo/pr-1/pr.txt")"
    assert_equals "hook, switch ${label}: the PR's post-checkout hook runs: ${want}" "$want" "$(exists "${case_dir}/hook-ran")"
done

echo ""
echo "Results: ${PASS} passed, ${FAIL} failed"

if (( FAIL > 0 )); then
    exit 1
fi
