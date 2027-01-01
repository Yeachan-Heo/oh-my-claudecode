#!/usr/bin/env bash
# Regression tests for writing PSM context files into a worktree (review and fix).
# The worktree comes from a pull request, so a .psm link or file, a link at the
# target file, or a directory at the target must never be written through.
#
# Usage: bash skills/project-session-manager/tests/test-psm-worktree-write.sh

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PSM_LIB_DIR="${SCRIPT_DIR}/../lib"

# ── Test counters ─────────────────────────────────────────────────────────────

PASS=0
FAIL=0

pass() { echo "PASS: $1"; (( PASS++ )) || true; }
fail() { echo "FAIL: $1"; echo "      $2"; (( FAIL++ )) || true; }

assert_equals() {
    local desc="$1" expected="$2" actual="$3"
    if [[ "$expected" == "$actual" ]]; then
        pass "$desc"
    else
        fail "$desc" "expected='$expected' actual='$actual'"
    fi
}

assert_contains() {
    local desc="$1" needle="$2" haystack="$3"
    if [[ "$haystack" == *"$needle"* ]]; then
        pass "$desc"
    else
        fail "$desc" "expected to contain: '$needle'"
    fi
}

assert_not_contains() {
    local desc="$1" needle="$2" haystack="$3"
    if [[ "$haystack" != *"$needle"* ]]; then
        pass "$desc"
    else
        fail "$desc" "expected not to contain: '$needle'"
    fi
}

# ── Setup ─────────────────────────────────────────────────────────────────────

TMP_ROOT="$(mktemp -d)"
trap 'rm -rf "$TMP_ROOT"' EXIT

# Creates <name>/worktree and <name>/outside and prints the case directory.
new_case() {
    local case_dir="${TMP_ROOT}/$1"
    mkdir -p "${case_dir}/worktree" "${case_dir}/outside"
    echo "$case_dir"
}

# Prints "link" for a symlink, "file" for a regular file, "dir" for a directory.
kind_of() {
    if [[ -L "$1" ]]; then echo link
    elif [[ -d "$1" ]]; then echo dir
    elif [[ -f "$1" ]]; then echo file
    else echo missing
    fi
}

# Number of entries directly inside a directory, hidden files included.
entry_count() {
    ls -A "$1" | wc -l | tr -d ' '
}

source "${PSM_LIB_DIR}/worktree.sh"
source "${PSM_LIB_DIR}/session.sh"

# ── Plain writes ──────────────────────────────────────────────────────────────

echo ""
echo "=== plain writes (review and fix context) ==="

for rel in .psm/review.md .psm/fix.md; do
    case_dir="$(new_case "plain-${rel//\//_}")"
    wt="${case_dir}/worktree"

    rc=0
    psm_write_worktree_file "$wt" "$rel" echo "context for $rel" || rc=$?
    assert_equals "plain write to $rel succeeds" "0" "$rc"
    assert_equals "plain write to $rel stores the content" "context for $rel" "$(cat "${wt}/${rel}")"
    assert_equals "plain write to $rel is a regular file" "file" "$(kind_of "${wt}/${rel}")"
    assert_equals "plain write to $rel leaves no temp file" "1" "$(entry_count "${wt}/.psm")"
done

# ── Link at the target file ───────────────────────────────────────────────────

echo ""
echo "=== link at the target file ==="

for rel in .psm/review.md .psm/fix.md; do
    case_dir="$(new_case "link-file-${rel//\//_}")"
    wt="${case_dir}/worktree"
    outside="${case_dir}/outside"

    echo "original" > "${outside}/target.md"
    mkdir -p "${wt}/.psm"
    ln -s "${outside}/target.md" "${wt}/${rel}"

    rc=0
    psm_write_worktree_file "$wt" "$rel" echo "new context" || rc=$?
    assert_equals "link at $rel: write succeeds" "0" "$rc"
    assert_equals "link at $rel: link target untouched" "original" "$(cat "${outside}/target.md")"
    assert_equals "link at $rel: link replaced by a regular file" "file" "$(kind_of "${wt}/${rel}")"
    assert_equals "link at $rel: file holds the new content" "new context" "$(cat "${wt}/${rel}")"
done

# ── Link at the target file pointing to a directory ───────────────────────────

echo ""
echo "=== link at the target file pointing to a directory ==="

for rel in .psm/review.md .psm/fix.md; do
    case_dir="$(new_case "link-to-dir-${rel//\//_}")"
    wt="${case_dir}/worktree"
    outside="${case_dir}/outside"

    mkdir -p "${outside}/dir" "${wt}/.psm"
    ln -s "${outside}/dir" "${wt}/${rel}"

    rc=0
    psm_write_worktree_file "$wt" "$rel" echo "new context" || rc=$?
    assert_equals "link to dir at $rel: write succeeds" "0" "$rc"
    assert_equals "link to dir at $rel: nothing written into the directory" "0" "$(entry_count "${outside}/dir")"
    assert_equals "link to dir at $rel: link replaced by a regular file" "file" "$(kind_of "${wt}/${rel}")"
    assert_equals "link to dir at $rel: file holds the new content" "new context" "$(cat "${wt}/${rel}")"
done

# ── Link or file at the .psm directory ────────────────────────────────────────

echo ""
echo "=== .psm is a link or a file ==="

for rel in .psm/review.md .psm/fix.md; do
    case_dir="$(new_case "link-dir-${rel//\//_}")"
    wt="${case_dir}/worktree"
    outside="${case_dir}/outside"

    mkdir -p "${outside}/psm-target"
    ln -s "${outside}/psm-target" "${wt}/.psm"

    rc=0
    err="$(psm_write_worktree_file "$wt" "$rel" echo "context" 2>&1)" || rc=$?
    assert_equals "link .psm dir with $rel: refused with code 3" "3" "$rc"
    assert_contains "link .psm dir with $rel: error names the path" "Refusing to write ${rel}" "$err"
    assert_equals "link .psm dir with $rel: nothing written outside" "0" "$(entry_count "${outside}/psm-target")"
    assert_equals "link .psm dir with $rel: .psm is still a link" "link" "$(kind_of "${wt}/.psm")"

    case_dir="$(new_case "link-to-file-${rel//\//_}")"
    wt="${case_dir}/worktree"
    outside="${case_dir}/outside"

    echo "secret-bashrc" > "${outside}/bashrc"
    ln -s "${outside}/bashrc" "${wt}/.psm"

    rc=0
    psm_write_worktree_file "$wt" "$rel" echo "context" 2>/dev/null || rc=$?
    assert_equals "link .psm to a file with $rel: refused with code 3" "3" "$rc"
    assert_equals "link .psm to a file with $rel: target untouched" "secret-bashrc" "$(cat "${outside}/bashrc")"

    case_dir="$(new_case "plain-file-${rel//\//_}")"
    wt="${case_dir}/worktree"

    echo "plain" > "${wt}/.psm"

    rc=0
    psm_write_worktree_file "$wt" "$rel" echo "context" 2>/dev/null || rc=$?
    assert_equals "regular file .psm with $rel: refused with code 3" "3" "$rc"
    assert_equals "regular file .psm with $rel: file untouched" "plain" "$(cat "${wt}/.psm")"
done

# ── Directory at the target file ──────────────────────────────────────────────

echo ""
echo "=== directory where the file goes ==="

for rel in .psm/review.md .psm/fix.md; do
    case_dir="$(new_case "dir-at-target-${rel//\//_}")"
    wt="${case_dir}/worktree"

    mkdir -p "${wt}/${rel}"

    rc=0
    psm_write_worktree_file "$wt" "$rel" echo "context" 2>/dev/null || rc=$?
    assert_equals "directory at $rel: refused with code 3" "3" "$rc"
    assert_equals "directory at $rel: still a directory" "dir" "$(kind_of "${wt}/${rel}")"
    assert_equals "directory at $rel: no temp file left beside it" "1" "$(entry_count "${wt}/.psm")"
done

# ── Failing command ───────────────────────────────────────────────────────────

echo ""
echo "=== failing command ==="

case_dir="$(new_case "failing-command")"
wt="${case_dir}/worktree"

rc=0
psm_write_worktree_file "$wt" .psm/review.md false || rc=$?
assert_equals "failing command returns 1" "1" "$rc"
assert_equals "failing command creates no review.md" "missing" "$(kind_of "${wt}/.psm/review.md")"
assert_equals "failing command leaves no temp file" "0" "$(entry_count "${wt}/.psm")"

# ── Session metadata ──────────────────────────────────────────────────────────

echo ""
echo "=== .psm-session.json ==="

case_dir="$(new_case "session-link")"
wt="${case_dir}/worktree"
outside="${case_dir}/outside"

echo "secret-session" > "${outside}/secret.json"
ln -s "${outside}/secret.json" "${wt}/.psm-session.json"

rc=0
psm_write_session_metadata "$wt" '{"id":"omc:pr-1"}' || rc=$?
assert_equals "session metadata over a link succeeds" "0" "$rc"
assert_equals "session metadata link target untouched" "secret-session" "$(cat "${outside}/secret.json")"
assert_equals "session metadata is a regular file afterwards" "file" "$(kind_of "${wt}/.psm-session.json")"
assert_equals "session metadata reads back" '{"id":"omc:pr-1"}' "$(psm_read_session_metadata "$wt")"

case_dir="$(new_case "session-read-link")"
wt="${case_dir}/worktree"
outside="${case_dir}/outside"

echo "secret-session" > "${outside}/secret.json"
ln -s "${outside}/secret.json" "${wt}/.psm-session.json"

assert_equals "reading session metadata through a link returns nothing" "" "$(psm_read_session_metadata "$wt")"

# ── Review refusal through psm review ─────────────────────────────────────────

PSM_SH="${SCRIPT_DIR}/../psm.sh"

# Builds a PR repo whose head holds a .psm link to <outside> and a clone of it with
# a node_modules directory and the same package.json. Prints the clone path.
make_review_fixture() {
    local case_dir="$1"
    local outside="$2"
    local origin="${case_dir}/origin.git"
    local seed="${case_dir}/seed"
    local repo="${case_dir}/local"

    git init -q --bare -b main "$origin"
    git init -q -b main "$seed"
    echo '{"name":"demo"}' > "${seed}/package.json"
    git -C "$seed" add package.json
    git -C "$seed" -c user.name=test -c user.email=test@example.com commit -q -m base
    git -C "$seed" push -q "$origin" main
    git -C "$seed" checkout -q -b pr
    ln -s "$outside" "${seed}/.psm"
    git -C "$seed" add .psm
    git -C "$seed" -c user.name=test -c user.email=test@example.com commit -q -m pr
    git -C "$seed" push -q "$origin" HEAD:refs/pull/1/head

    git clone -q "$origin" "$repo"
    mkdir -p "${repo}/node_modules"
    echo marker > "${repo}/node_modules/marker"
    echo "$repo"
}

# Writes a gh stub that answers `gh pr view` with a fixed PR record.
make_gh_stub() {
    local bin="$1"
    mkdir -p "$bin"
    cat > "${bin}/gh" << 'EOF'
#!/usr/bin/env bash
cat << 'JSON'
{"number":1,"title":"Fixture","author":{"login":"fixture"},"headRefName":"pr","baseRefName":"main","body":"","files":[],"url":"https://github.com/example/demo/pull/1"}
JSON
EOF
    chmod +x "${bin}/gh"
}

# Registers the demo alias in a fresh HOME; the worktree root defaults to ~/.psm/worktrees.
write_projects() {
    local home="$1"
    local repo="$2"
    mkdir -p "${home}/.psm"
    jq -n --arg repo "$repo" '{aliases: {demo: {repo: "example/demo", local: $repo, default_base: "main"}}, defaults: {worktree_root: "~/.psm/worktrees"}}' > "${home}/.psm/projects.json"
}

# Runs `psm review demo#1` with the given HOME and gh stub. Sets RUN_RC; stderr goes to <home>/stderr.
run_psm_review() {
    local home="$1"
    local bin="$2"
    RUN_RC=0
    HOME="$home" PATH="${bin}:${PATH}" bash "$PSM_SH" review demo#1 >/dev/null 2>"${home}/stderr" || RUN_RC=$?
}

echo ""
echo "=== review refusal removes the fresh worktree ==="

case_dir="$(new_case "review-refusal")"
home="${case_dir}/home"
outside="${case_dir}/outside"
bin="${case_dir}/bin"
repo="$(make_review_fixture "$case_dir" "$outside")"
make_gh_stub "$bin"
write_projects "$home" "$repo"
wt="${home}/.psm/worktrees/demo/pr-1"

run_psm_review "$home" "$bin"
assert_equals "refused review exits 1" "1" "$RUN_RC"
assert_contains "refused review names the tracked .psm" "This PR tracks files under .psm/; review refused." "$(cat "${home}/stderr")"
if [[ -e "$wt" || -L "$wt" ]]; then
    fail "refused review removes the fresh worktree" "still at $wt"
else
    pass "refused review removes the fresh worktree"
fi
assert_equals "refused review leaves the source node_modules alone" "marker" "$(cat "${repo}/node_modules/marker")"
assert_equals "refused review writes nothing outside the worktree" "0" "$(entry_count "$outside")"
assert_equals "refused review registers no session" "0" "$(jq '.sessions | length' "${home}/.psm/sessions.json")"

run_psm_review "$home" "$bin"
assert_equals "second refused review exits 1 again" "1" "$RUN_RC"
if [[ -e "$wt" || -L "$wt" ]]; then
    fail "second refused review removes the fresh worktree" "still at $wt"
else
    pass "second refused review removes the fresh worktree"
fi

echo ""
echo "=== existing review worktree is never removed ==="

case_dir="$(new_case "review-existing")"
home="${case_dir}/home"
outside="${case_dir}/outside"
bin="${case_dir}/bin"
repo="$(make_review_fixture "$case_dir" "$outside")"
make_gh_stub "$bin"
write_projects "$home" "$repo"
wt="${home}/.psm/worktrees/demo/pr-1"
mkdir -p "$wt"
echo keep > "${wt}/keep.txt"

run_psm_review "$home" "$bin"
assert_equals "existing review worktree: review exits 0" "0" "$RUN_RC"
assert_equals "existing review worktree is kept" "keep" "$(cat "${wt}/keep.txt")"

echo ""
echo "=== discard refuses a path outside the worktree root ==="

case_dir="$(new_case "discard-outside-root")"
home="${case_dir}/home"
repo="${case_dir}/local"
outside_root="${case_dir}/outside/pr-1"
mkdir -p "$repo" "$outside_root"
echo keep > "${outside_root}/keep.txt"

rc=0
(
    export HOME="$home"
    source "${PSM_LIB_DIR}/config.sh"
    source "${PSM_LIB_DIR}/worktree.sh"
    psm_init >/dev/null
    psm_discard_new_worktree "$repo" "$outside_root"
) >/dev/null 2>&1 || rc=$?
assert_equals "discard outside the root returns 1" "1" "$rc"
assert_equals "discard outside the root keeps the directory" "keep" "$(cat "${outside_root}/keep.txt")"

echo ""
echo "=== psm_add_session keeps metadata as given and defaults to {} ==="

case_dir="$(new_case "add-session-metadata")"
home="${case_dir}/home"
mkdir -p "$home"

rc=0
(
    export HOME="$home"
    source "${PSM_LIB_DIR}/config.sh"
    source "${PSM_LIB_DIR}/session.sh"
    psm_init >/dev/null
    psm_add_session "omc:meta" review demo pr-1 feat base sess wt src '{"a":1}' || exit 1
    psm_add_session "omc:none" review demo pr-2 feat base sess wt src || exit 1
) >/dev/null 2>&1 || rc=$?
assert_equals "psm_add_session with and without metadata succeeds" "0" "$rc"
assert_equals "psm_add_session keeps metadata JSON unchanged" '{"a":1}' "$(jq -c '.sessions["omc:meta"].metadata' "${home}/.psm/sessions.json")"
assert_equals "psm_add_session without metadata stores {}" '{}' "$(jq -c '.sessions["omc:none"].metadata' "${home}/.psm/sessions.json")"

echo ""
echo "=== library and entry script bind no zsh-special names ==="

# `local path` binds PATH and `local status` binds the read-only status parameter in zsh.
zsh_bound_hits="$(cd "${SCRIPT_DIR}/.." && grep -rnE '(local|declare|typeset)[[:space:]]+([^;#]*[[:space:]])?(path|status|cdpath|fpath|manpath)([[:space:]=]|$)' psm.sh lib || true)"
assert_equals "psm.sh and lib declare no path, status, cdpath, fpath or manpath" "" "$zsh_bound_hits"

# Writes a PR repo and a clone of it. Prints the clone path. With the argument "refuse", the PR
# head holds .psm-session.json as a directory, so writing the session metadata is refused.
make_context_fixture() {
    local case_dir="$1" mode="${2:-}"
    local origin="${case_dir}/origin.git"
    local seed="${case_dir}/seed"
    local repo="${case_dir}/local"

    git init -q --bare -b main "$origin"
    git init -q -b main "$seed"
    echo '{"name":"demo"}' > "${seed}/package.json"
    git -C "$seed" add package.json
    git -C "$seed" -c user.name=test -c user.email=test@example.com commit -q -m base
    git -C "$seed" push -q "$origin" main
    git -C "$seed" checkout -q -b pr
    echo pr > "${seed}/pr.txt"
    git -C "$seed" add pr.txt
    if [[ "$mode" == "refuse" ]]; then
        mkdir -p "${seed}/.psm-session.json"
        echo keep > "${seed}/.psm-session.json/keep"
        git -C "$seed" add .psm-session.json
    fi
    git -C "$seed" -c user.name=test -c user.email=test@example.com commit -q -m pr
    git -C "$seed" push -q "$origin" HEAD:refs/pull/1/head

    git clone -q "$origin" "$repo"
    echo "$repo"
}

REPO_SLUG="example/demo"

# Prints the bash block of SKILL.md that follows <!-- MARKER --> with its 3-space list indent removed.
extract_skill_block() {
    awk -v marker="$1" '
        $0 ~ ("^ *<!-- " marker " -->$") { armed = 1; next }
        armed && /^ *```bash$/ { inside = 1; armed = 0; next }
        inside && /^ *```$/ { exit }
        inside { sub(/^   /, ""); print }
    ' "${SCRIPT_DIR}/../SKILL.md" | sed "s|<skill directory>|${SCRIPT_DIR}/..|"
}

# Writes a tmux stub into $1 that reports Claude's prompt at once and appends each send-keys call to $2.
make_tmux_stub() {
    local bin_dir="$1" log="$2"
    mkdir -p "$bin_dir"
    {
        echo '#!/usr/bin/env bash'
        echo 'case "$1" in'
        echo '    capture-pane) echo ">" ;;'
        echo "    new-session) echo new-session >> \"${log}\" ;;"
        echo "    send-keys) echo \"send-keys \$*\" >> \"${log}\" ;;"
        echo 'esac'
        echo 'exit 0'
    } > "${bin_dir}/tmux"
    chmod +x "${bin_dir}/tmux"
}

# Runs the bash block of SKILL.md that follows <!-- MARKER --> for project demo, PR 1, issue 1 and the
# feature name in $BLOCK_FEATURE_NAME, with the given HOME. pr.json and issue.json hold $CTX_TITLE,
# $CTX_AUTHOR and $CTX_HEAD. The gh in PATH answers only "<pr|issue> view 1 --repo $REPO_SLUG --json
# <fields>" and prints just those fields; it fails when CTX_GH_FAIL is set. A tmux in
# $BLOCK_PATH_PREFIX is put first in PATH when that is set. CTX_PR_EXTRA (a JSON object) is merged into pr.json. The
# gh also answers `api repos/<repo> --jq .permissions.push`: true for the repositories listed in CTX_PUSH_REPOS (space-
# separated). BLOCK_BASE is the alias default_base, empty when unset. Sets BLOCK_RC and BLOCK_OUT.
run_skill_block() {
    local marker="$1" case_dir="$2" home="$3" repo="$4"
    local script="${case_dir}/skill-block.sh"
    local gh_bin="${case_dir}/gh-bin"
    local extra_json="${CTX_PR_EXTRA-}"
    [[ -n "$extra_json" ]] || extra_json='{}'
    jq -n --arg title "${CTX_TITLE-Fixture}" --arg author "${CTX_AUTHOR-fixture}" --arg head "${CTX_HEAD-pr}" \
        --argjson extra "$extra_json" \
        '{number: 1, title: $title, author: {login: $author}, headRefName: $head, baseRefName: "main", url: "https://github.com/example/demo/pull/1"} + $extra' \
        > "${case_dir}/pr.json"
    jq -n --arg title "${CTX_TITLE-Fixture}" \
        '{number: 1, title: $title, body: "", labels: [], url: "https://github.com/example/demo/issues/1"}' \
        > "${case_dir}/issue.json"
    mkdir -p "$gh_bin"
    {
        echo '#!/usr/bin/env bash'
        if [[ -n "${CTX_GH_FAIL:-}" ]]; then
            echo 'echo "stub: gh refused" >&2'
            echo 'exit 1'
        else
            cat <<'PERMISSION'
if [[ "$1" == api && "$2" == repos/* && "$3" == --jq && "$4" == .permissions.push ]]; then
    if [[ " ${PSM_TEST_PUSH_REPOS:-} " == *" ${2#repos/} "* ]]; then echo true; else echo false; fi
    exit 0
fi
PERMISSION
            cat <<STUB
if [[ "\$3" != 1 || "\$4" != --repo || "\$5" != "${REPO_SLUG}" || "\$6" != --json || -z "\$7" ]]; then
    echo "stub: unexpected gh arguments: \$*" >&2
    exit 1
fi
case "\$1 \$2" in
    "pr view") src="${case_dir}/pr.json" ;;
    "issue view") src="${case_dir}/issue.json" ;;
    *) echo "stub: unexpected gh call: \$*" >&2; exit 1 ;;
esac
jq -c --arg fields "\$7" 'with_entries(select(.key as \$k | ((\$fields | split(",")) | any(. == \$k))))' "\$src"
STUB
        fi
    } > "${gh_bin}/gh"
    chmod +x "${gh_bin}/gh"
    {
        echo "project_alias=demo"
        echo "project=demo"
        echo "repo=\"${REPO_SLUG}\""
        echo "pr_number=1"
        echo "issue_number=1"
        echo "feature_name=\"${BLOCK_FEATURE_NAME-}\""
        echo "local_path=\"${repo}\""
        echo "base=\"${BLOCK_BASE-}\""
        echo "no_claude=\"${BLOCK_NO_CLAUDE:-false}\""
        extract_skill_block "$marker"
    } > "$script"
    BLOCK_RC=0
    BLOCK_OUT="$(HOME="$home" PSM_TEST_PUSH_REPOS="${CTX_PUSH_REPOS-}" PATH="${gh_bin}:${BLOCK_PATH_PREFIX:+${BLOCK_PATH_PREFIX}:}$PATH" bash "$script" 2>&1)" || BLOCK_RC=$?
}

# The review block of SKILL.md for project demo and PR 1.
run_context_block() {
    run_skill_block psm-review-context "$@"
}

echo ""
echo "=== review block: an existing worktree is kept ==="

case_dir="$(new_case "context-existing")"
home="${case_dir}/home"
repo="$(make_context_fixture "$case_dir")"
wt="${home}/.psm/worktrees/demo/pr-1"
mkdir -p "$home"
git -C "$repo" worktree add -q "$wt" -b user-work
echo mine > "${wt}/user-work.txt"

run_context_block "$case_dir" "$home" "$repo"
assert_equals "existing worktree: block stops with 1" "1" "$BLOCK_RC"
assert_contains "existing worktree: block names it" "Worktree already exists" "$BLOCK_OUT"
assert_equals "existing worktree: user file is kept" "mine" "$(cat "${wt}/user-work.txt")"

echo ""
echo "=== review block: a failed add discards nothing ==="

case_dir="$(new_case "context-add-fails")"
home="${case_dir}/home"
repo="$(make_context_fixture "$case_dir")"
mkdir -p "${home}/.psm/worktrees"
echo blocker > "${home}/.psm/worktrees/demo"

run_context_block "$case_dir" "$home" "$repo"
assert_equals "failed add: block stops with 1" "1" "$BLOCK_RC"
assert_equals "failed add: nothing is removed" "0" "$(printf '%s\n' "$BLOCK_OUT" | grep -c '^removed|')"

echo ""
echo "=== review block: refused new worktree is discarded, other worktrees keep their entries ==="

case_dir="$(new_case "context-discard")"
home="${case_dir}/home"
repo="$(make_context_fixture "$case_dir" refuse)"
mkdir -p "$home"
other="${home}/.psm/worktrees/demo/other"
git -C "$repo" worktree add -q "$other" -b other-work
rm -rf "$other"

run_context_block "$case_dir" "$home" "$repo"
assert_equals "refused new worktree: block returns 3" "3" "$BLOCK_RC"
assert_equals "refused new worktree is removed" "missing" "$(kind_of "${home}/.psm/worktrees/demo/pr-1")"
assert_contains "refused new worktree: discard reports removal" "removed|" "$BLOCK_OUT"
assert_contains "missing other worktree keeps its registration" "$other" "$(git -C "$repo" worktree list --porcelain)"

echo ""
echo "=== review block: PR text is stored as data and never run ==="

case_dir="$(new_case "context-hostile-metadata")"
home="${case_dir}/home"
repo="$(make_context_fixture "$case_dir")"
mkdir -p "$home"
hostile_title='$(touch PWN-ONE) `touch PWN-TWO` "quoted" '"'"'single'"'"' $HOME'$'\n''line two'
hostile_author='$(touch PWN-THREE)'
hostile_branch='$(touch PWN-FOUR)'

CTX_TITLE="$hostile_title" CTX_AUTHOR="$hostile_author" CTX_HEAD="$hostile_branch" \
    run_context_block "$case_dir" "$home" "$repo"
meta="${home}/.psm/worktrees/demo/pr-1/.psm-session.json"
assert_equals "hostile metadata: block succeeds" "0" "$BLOCK_RC"
assert_equals "hostile title is stored verbatim" "$hostile_title" "$(jq -r '.github.pr_title' "$meta")"
assert_equals "hostile author is stored verbatim" "$hostile_author" "$(jq -r '.github.pr_author' "$meta")"
assert_equals "hostile branch is stored verbatim" "$hostile_branch" "$(jq -r '.branch' "$meta")"
assert_equals "hostile metadata: no injected command ran" "0" "$(find "$case_dir" -name 'PWN-*' | wc -l)"

echo ""
echo "=== review block: a refused worktree is deleted by hand when git worktree remove fails ==="

case_dir="$(new_case "context-discard-remove-fails")"
home="${case_dir}/home"
home_link="${case_dir}/home-link"
repo="$(make_context_fixture "$case_dir" refuse)"
mkdir -p "$home"
ln -s "$home" "$home_link"
other="${home}/.psm/worktrees/demo/other"
git -C "$repo" worktree add -q "$other" -b other-work
rm -rf "$other"

# A git that refuses only `worktree remove`, so psm_discard_new_worktree takes its fallback.
stub_bin="${case_dir}/bin"
mkdir -p "$stub_bin"
real_git="$(command -v git)"
cat > "${stub_bin}/git" << EOF
#!/usr/bin/env bash
if [[ "\$1" == worktree && "\$2" == remove ]]; then
    echo "stub: worktree remove refused" >&2
    exit 1
fi
exec "${real_git}" "\$@"
EOF
chmod +x "${stub_bin}/git"

# HOME is a symlink, so the recorded gitdir and the path from HOME can differ.
BLOCK_PATH_PREFIX="$stub_bin" run_context_block "$case_dir" "$home_link" "$repo"
assert_equals "remove refused: block returns 3" "3" "$BLOCK_RC"
assert_equals "remove refused: worktree directory is deleted" "missing" "$(kind_of "${home}/.psm/worktrees/demo/pr-1")"
assert_contains "remove refused: discard reports removal" "removed|" "$BLOCK_OUT"
assert_equals "remove refused: own registration is forgotten" "0" "$(git -C "$repo" worktree list --porcelain | grep -c 'worktrees/demo/pr-1$' || true)"
assert_contains "remove refused: missing other worktree keeps its registration" "$other" "$(git -C "$repo" worktree list --porcelain)"

echo ""
echo "=== review block: a gh failure and an empty PR field stop before any worktree ==="

case_dir="$(new_case "context-gh-fails")"
home="${case_dir}/home"
repo="$(make_context_fixture "$case_dir")"
mkdir -p "$home"
CTX_GH_FAIL=1 run_context_block "$case_dir" "$home" "$repo"
assert_equals "gh fails: block stops with 1" "1" "$BLOCK_RC"
assert_contains "gh fails: block names the failure" "gh pr view failed" "$BLOCK_OUT"
assert_equals "gh fails: no worktree is created" "missing" "$(kind_of "${home}/.psm/worktrees/demo/pr-1")"

case_dir="$(new_case "context-empty-title")"
home="${case_dir}/home"
repo="$(make_context_fixture "$case_dir")"
mkdir -p "$home"
CTX_TITLE="" run_context_block "$case_dir" "$home" "$repo"
assert_equals "empty title: block stops with 1" "1" "$BLOCK_RC"
assert_contains "empty title: block names the empty field" "empty PR field" "$BLOCK_OUT"
assert_equals "empty title: no worktree is created" "missing" "$(kind_of "${home}/.psm/worktrees/demo/pr-1")"

echo ""
echo "=== feature block: a slash is kept, a dot-dot is refused ==="

case_dir="$(new_case "feature-slash")"
home="${case_dir}/home"
repo="$(make_context_fixture "$case_dir")"
mkdir -p "$home"
BLOCK_FEATURE_NAME="auth/oauth" run_skill_block psm-feature-branch "$case_dir" "$home" "$repo"
assert_equals "feature with slash: block succeeds" "0" "$BLOCK_RC"
assert_contains "feature with slash: branch is created" "feature/auth/oauth" "$(git -C "$repo" branch --list 'feature/auth/oauth')"

case_dir="$(new_case "feature-dotdot")"
home="${case_dir}/home"
repo="$(make_context_fixture "$case_dir")"
mkdir -p "$home"
BLOCK_FEATURE_NAME="auth/../x" run_skill_block psm-feature-branch "$case_dir" "$home" "$repo"
assert_equals "feature with dot-dot: block stops with 1" "1" "$BLOCK_RC"
assert_contains "feature with dot-dot: block names the name" "invalid feature name" "$BLOCK_OUT"
assert_equals "feature with dot-dot: no feature branch is created" "0" "$(git -C "$repo" branch --list 'feature/*' | wc -l | tr -d ' ')"

echo ""
echo "=== fix block: hostile issue title is data; a gh error and an empty title stop before any worktree ==="

case_dir="$(new_case "fix-hostile")"
home="${case_dir}/home"
repo="$(make_context_fixture "$case_dir")"
hostile_title='Evil $(touch PWN-fix) `touch PWN-fix` "quoted" \ back'
CTX_TITLE="$hostile_title" run_skill_block psm-fix-branch "$case_dir" "$home" "$repo"
meta="${home}/.psm/worktrees/demo/issue-1/.psm-session.json"
assert_equals "hostile issue title: fix block succeeds" "0" "$BLOCK_RC"
assert_equals "hostile issue title: no command ran" "0" "$(find "$case_dir" -name 'PWN-*' | wc -l | tr -d ' ')"
assert_equals "fix block: the new worktree is clean after .psm-session.json is written" "" "$(git -C "${home}/.psm/worktrees/demo/issue-1" status --porcelain)"
assert_equals "hostile issue title: branch name is a-z0-9 and dashes" "1" "$(git -C "$repo" for-each-ref --format='%(refname:short)' 'refs/heads/fix/1-*' | grep -cE '^fix/1-[a-z0-9-]+$')"
assert_equals "hostile issue title is stored verbatim" "$hostile_title" "$(jq -r '.github.issue_title' "$meta")"

case_dir="$(new_case "fix-gh-fails")"
home="${case_dir}/home"
repo="$(make_context_fixture "$case_dir")"
CTX_GH_FAIL=1 run_skill_block psm-fix-branch "$case_dir" "$home" "$repo"
assert_equals "fix gh fails: block stops with 1" "1" "$BLOCK_RC"
assert_contains "fix gh fails: block names the failure" "gh issue view failed" "$BLOCK_OUT"
assert_equals "fix gh fails: no worktree is created" "missing" "$(kind_of "${home}/.psm/worktrees/demo/issue-1")"

case_dir="$(new_case "fix-empty-title")"
home="${case_dir}/home"
repo="$(make_context_fixture "$case_dir")"
CTX_TITLE="" run_skill_block psm-fix-branch "$case_dir" "$home" "$repo"
assert_equals "fix empty title: block stops with 1" "1" "$BLOCK_RC"
assert_contains "fix empty title: block names the empty field" "empty issue field" "$BLOCK_OUT"
assert_equals "fix empty title: no worktree is created" "missing" "$(kind_of "${home}/.psm/worktrees/demo/issue-1")"

case_dir="$(new_case "fix-broken-root")"
home="${case_dir}/home"
repo="$(make_context_fixture "$case_dir")"
mkdir -p "${home}/.psm"
printf '{ broken' > "${home}/.psm/projects.json"
run_skill_block psm-fix-branch "$case_dir" "$home" "$repo"
assert_equals "fix broken projects.json: block stops with a non-zero code" "yes" "$([[ "$BLOCK_RC" != 0 ]] && echo yes || echo no)"
assert_contains "fix broken projects.json: block names defaults.worktree_root" "defaults.worktree_root" "$BLOCK_OUT"
assert_equals "fix broken projects.json: no session metadata is written" "0" "$(find "$case_dir" -name '.psm-session.json' | wc -l | tr -d ' ')"
assert_equals "fix broken projects.json: no fix branch is created" "0" "$(git -C "$repo" for-each-ref --format='%(refname)' 'refs/heads/fix/1-*' | wc -l | tr -d ' ')"

echo ""
echo "=== fix and feature blocks use defaults.worktree_root from projects.json ==="

case_dir="$(new_case "fix-custom-root")"
home="${case_dir}/home"
custom="${case_dir}/custom-root"
repo="$(make_context_fixture "$case_dir")"
mkdir -p "${home}/.psm"
jq -n --arg root "$custom" '{aliases: {}, defaults: {worktree_root: $root}}' > "${home}/.psm/projects.json"
make_tmux_stub "${case_dir}/tmux-bin" "${case_dir}/tmux.log"
run_skill_block psm-fix-branch "$case_dir" "$home" "$repo"
assert_equals "fix custom root: branch block succeeds" "0" "$BLOCK_RC"
assert_equals "fix custom root: metadata is written under the configured root" "file" "$(kind_of "${custom}/demo/issue-1/.psm-session.json")"
assert_equals "fix custom root: no worktree under HOME" "missing" "$(kind_of "${home}/.psm/worktrees/demo/issue-1")"
BLOCK_PATH_PREFIX="${case_dir}/tmux-bin" run_skill_block psm-fix-send "$case_dir" "$home" "$repo"
log="$(cat "${case_dir}/tmux.log")"
assert_equals "fix custom root: send block succeeds" "0" "$BLOCK_RC"
assert_contains "fix custom root: send block finds the metadata under the configured root" "Fix issue #1. Read .psm-session.json" "$log"

case_dir="$(new_case "feature-custom-root")"
home="${case_dir}/home"
custom="${case_dir}/custom-root"
repo="$(make_context_fixture "$case_dir")"
mkdir -p "${home}/.psm"
jq -n --arg root "$custom" '{aliases: {}, defaults: {worktree_root: $root}}' > "${home}/.psm/projects.json"
make_tmux_stub "${case_dir}/tmux-bin" "${case_dir}/tmux.log"
BLOCK_FEATURE_NAME="auth/oauth" run_skill_block psm-feature-branch "$case_dir" "$home" "$repo"
assert_equals "feature custom root: branch block succeeds" "0" "$BLOCK_RC"
assert_equals "feature custom root: worktree is under the configured root" "dir" "$(kind_of "${custom}/demo/feat-auth/oauth")"
assert_equals "feature custom root: no worktree under HOME" "missing" "$(kind_of "${home}/.psm/worktrees/demo/feat-auth/oauth")"
BLOCK_FEATURE_NAME="auth/oauth" BLOCK_PATH_PREFIX="${case_dir}/tmux-bin" run_skill_block psm-feature-send "$case_dir" "$home" "$repo"
log="$(cat "${case_dir}/tmux.log")"
assert_equals "feature custom root: send block succeeds" "0" "$BLOCK_RC"
assert_contains "feature custom root: send block finds the worktree under the configured root" "Branch: feature/auth/oauth." "$log"

echo ""
echo "=== send blocks: the prompt names the number and the metadata file, never PR or issue text ==="

case_dir="$(new_case "send-review")"
home="${case_dir}/home"
repo="$(make_context_fixture "$case_dir")"
make_tmux_stub "${case_dir}/tmux-bin" "${case_dir}/tmux.log"
CTX_TITLE='Evil $(touch PWN-send) "quoted"' CTX_AUTHOR=mallory-hostile CTX_HEAD=hostile/branch run_context_block "$case_dir" "$home" "$repo"
assert_equals "send review: context block prepares the worktree" "0" "$BLOCK_RC"
BLOCK_PATH_PREFIX="${case_dir}/tmux-bin" run_skill_block psm-review-send "$case_dir" "$home" "$repo"
log="$(cat "${case_dir}/tmux.log")"
assert_equals "send review: block succeeds" "0" "$BLOCK_RC"
assert_contains "send review: prompt names the PR number and the metadata file" "Review PR #1. Read .psm-session.json" "$log"
assert_contains "send review: Enter is sent as its own key" "send-keys -t psm_demo_pr-1 Enter" "$log"
assert_equals "send review: no title, author, branch or URL reaches the pane" "0" "$(printf '%s\n' "$log" | grep -cE 'PWN|mallory|hostile|https://' || true)"

case_dir="$(new_case "send-fix")"
home="${case_dir}/home"
repo="$(make_context_fixture "$case_dir")"
make_tmux_stub "${case_dir}/tmux-bin" "${case_dir}/tmux.log"
CTX_TITLE='Evil $(touch PWN-send) "quoted"' run_skill_block psm-fix-branch "$case_dir" "$home" "$repo"
assert_equals "send fix: fix block prepares the worktree" "0" "$BLOCK_RC"
BLOCK_PATH_PREFIX="${case_dir}/tmux-bin" CTX_TITLE='Evil $(touch PWN-send) "quoted"' run_skill_block psm-fix-send "$case_dir" "$home" "$repo"
log="$(cat "${case_dir}/tmux.log")"
assert_equals "send fix: block succeeds" "0" "$BLOCK_RC"
assert_contains "send fix: prompt names the issue number and the metadata file" "Fix issue #1. Read .psm-session.json" "$log"
assert_equals "send fix: session is registered once" "1" "$(jq '.sessions | length' "${home}/.psm/sessions.json")"
assert_equals "send fix: no title, branch or URL reaches the pane" "0" "$(printf '%s\n' "$log" | grep -cE 'PWN|Evil|fix/|https://' || true)"

case_dir="$(new_case "send-feature")"
home="${case_dir}/home"
repo="$(make_context_fixture "$case_dir")"
make_tmux_stub "${case_dir}/tmux-bin" "${case_dir}/tmux.log"
mkdir -p "${home}/.psm/worktrees/demo/feat-auth/oauth"
BLOCK_FEATURE_NAME="auth/oauth" BLOCK_PATH_PREFIX="${case_dir}/tmux-bin" run_skill_block psm-feature-send "$case_dir" "$home" "$repo"
log="$(cat "${case_dir}/tmux.log")"
assert_equals "send feature: block succeeds" "0" "$BLOCK_RC"
assert_contains "send feature: branch is computed in the send block" "Branch: feature/auth/oauth." "$log"
assert_equals "send feature: session is registered as a feature" "feature" "$(jq -r '.sessions["demo:feat-auth/oauth"].type' "${home}/.psm/sessions.json")"

case_dir="$(new_case "send-feature-dotdot")"
home="${case_dir}/home"
repo="$(make_context_fixture "$case_dir")"
make_tmux_stub "${case_dir}/tmux-bin" "${case_dir}/tmux.log"
BLOCK_FEATURE_NAME="auth/../x" BLOCK_PATH_PREFIX="${case_dir}/tmux-bin" run_skill_block psm-feature-send "$case_dir" "$home" "$repo"
assert_equals "send feature with dot-dot: block stops with 1" "1" "$BLOCK_RC"
assert_equals "send feature with dot-dot: nothing is sent to tmux" "0" "$(cat "${case_dir}/tmux.log" 2>/dev/null | wc -l | tr -d ' ')"

echo ""
case_dir="$(new_case "send-feature-no-worktree")"
home="${case_dir}/home"
repo="$(make_context_fixture "$case_dir")"
make_tmux_stub "${case_dir}/tmux-bin" "${case_dir}/tmux.log"
BLOCK_FEATURE_NAME="login" BLOCK_PATH_PREFIX="${case_dir}/tmux-bin" run_skill_block psm-feature-send "$case_dir" "$home" "$repo"
assert_equals "send feature without worktree: block stops with 1" "1" "$BLOCK_RC"
assert_contains "send feature without worktree: block names the missing worktree" "missing worktree" "$BLOCK_OUT"
assert_equals "send feature without worktree: nothing is registered" "0" "$(jq '.sessions | length' "${home}/.psm/sessions.json")"
assert_equals "send feature without worktree: no session is counted as created" "0" "$(jq '.stats.total_created' "${home}/.psm/sessions.json")"
assert_equals "send feature without worktree: tmux is not called" "" "$(cat "${case_dir}/tmux.log" 2>/dev/null || true)"

case_dir="$(new_case "send-feature-no-claude")"
home="${case_dir}/home"
repo="$(make_context_fixture "$case_dir")"
make_tmux_stub "${case_dir}/tmux-bin" "${case_dir}/tmux.log"
mkdir -p "${home}/.psm/worktrees/demo/feat-login"
BLOCK_NO_CLAUDE=true BLOCK_FEATURE_NAME="login" BLOCK_PATH_PREFIX="${case_dir}/tmux-bin" run_skill_block psm-feature-send "$case_dir" "$home" "$repo"
assert_equals "send feature with --no-claude: block succeeds" "0" "$BLOCK_RC"
assert_contains "send feature with --no-claude: block reports the skip" "skipped|--no-claude" "$BLOCK_OUT"
assert_equals "send feature with --no-claude: only new-session reaches tmux" "new-session" "$(cat "${case_dir}/tmux.log")"
assert_equals "send feature with --no-claude: session is registered" "feature" "$(jq -r '.sessions["demo:feat-login"].type' "${home}/.psm/sessions.json")"

echo "=== send blocks name no title, author, URL or PR branch variable ==="

for marker in psm-review-send psm-fix-send psm-feature-send; do
    leak="$(extract_skill_block "$marker" | grep -nE 'title|author|_url|head_branch|base_branch' || true)"
    assert_equals "$marker names no title, author, URL or PR branch" "" "$leak"
done

echo ""
echo "=== prompt detection: the box form ❯ counts only while claude runs in the pane ==="

# Writes a tmux stub that draws $dir/pane.txt, reports $dir/command.txt as the pane command and logs send-keys.
make_prompt_stub() {
    local dir="$1"
    mkdir -p "${dir}/prompt-bin"
    cat > "${dir}/prompt-bin/tmux" <<STUB
#!/usr/bin/env bash
case "\$1" in
    capture-pane) cat "${dir}/pane.txt" ;;
    display-message) cat "${dir}/command.txt" ;;
    send-keys) echo "send-keys \$*" >> "${dir}/tmux.log" ;;
esac
exit 0
STUB
    chmod +x "${dir}/prompt-bin/tmux"
}

# Runs psm_wait_for_claude_prompt (mode wait) or psm_launch_claude (mode launch) against the stub in $dir; prints the exit code.
prompt_check() {
    local dir="$1" mode="$2"
    (
        PATH="${dir}/prompt-bin:${PATH}"
        source "${SCRIPT_DIR}/../lib/tmux.sh"
        if [[ "$mode" == launch ]]; then
            psm_launch_claude "psm_demo_pr-1" "Review PR #1. Read .psm-session.json in the worktree root for the task context, then begin."
        else
            psm_wait_for_claude_prompt "psm_demo_pr-1" 1
        fi
    ) > /dev/null 2>&1 && echo 0 || echo $?
}

case_dir="$(new_case "prompt-claude")"
make_prompt_stub "$case_dir"
recorded_pane="${SCRIPT_DIR}/../../../src/team/__tests__/fixtures/pane-frames/claude/2.1.325/idle.txt"
[[ -f "$recorded_pane" ]] || { echo "missing recording: $recorded_pane"; exit 1; }
cp "$recorded_pane" "${case_dir}/pane.txt"
echo claude > "${case_dir}/command.txt"
assert_equals "prompt box with claude running: wait returns 0" "0" "$(prompt_check "$case_dir" wait)"
assert_equals "prompt box with claude running: launch returns 0" "0" "$(prompt_check "$case_dir" launch)"
assert_contains "prompt box with claude running: prompt is sent literally" "send-keys -t psm_demo_pr-1 -l -- Review PR #1." "$(cat "${case_dir}/tmux.log")"

case_dir="$(new_case "prompt-zsh")"
make_prompt_stub "$case_dir"
cp "$recorded_pane" "${case_dir}/pane.txt"
echo zsh > "${case_dir}/command.txt"
assert_equals "prompt box in a zsh pane: wait returns 1" "1" "$(prompt_check "$case_dir" wait)"
assert_equals "prompt box in a zsh pane: launch returns 1" "1" "$(prompt_check "$case_dir" launch)"
assert_equals "prompt box in a zsh pane: the prompt is not sent" "0" "$(grep -c -- ' -l ' "${case_dir}/tmux.log" 2>/dev/null || true)"

echo ""
echo "=== registry lock without flock on PATH (macOS has no flock) ==="

nolock_case="$(new_case "lock-no-flock")"
nolock_home="${nolock_case}/home"
nolock_bin="${nolock_case}/bin"
lock_dir="${nolock_home}/.psm/.psm-lock.d"
mkdir -p "$nolock_bin" "$nolock_home"
for tool in mkdir rmdir sleep; do
    ln -s "$(command -v "$tool")" "${nolock_bin}/${tool}"
done

# Runs psm_with_lock with the given command, in a bash whose PATH has no flock. Sets LOCK_RC and LOCK_OUT.
run_locked() {
    LOCK_RC=0
    LOCK_OUT="$(PATH="$nolock_bin" HOME="$nolock_home" PSM_LOCK_TIMEOUT=1 "$BASH" -c 'source "$1"; shift; psm_with_lock "$@"' _ "${SCRIPT_DIR}/../lib/session.sh" "$@" 2>&1)" || LOCK_RC=$?
}

run_locked echo locked
assert_equals "lock without flock: the command returns 0" "0" "$LOCK_RC"
assert_equals "lock without flock: the command runs" "locked" "$LOCK_OUT"
assert_equals "lock without flock: the lock directory is removed after success" "no" "$([[ -e "$lock_dir" ]] && echo yes || echo no)"

run_locked false
assert_equals "lock without flock: a failing command returns its code" "1" "$LOCK_RC"
assert_equals "lock without flock: the lock directory is removed after a failure" "no" "$([[ -e "$lock_dir" ]] && echo yes || echo no)"

mkdir "$lock_dir"
run_locked echo never
assert_equals "lock without flock: a held lock stops after the timeout" "1" "$LOCK_RC"
assert_contains "lock without flock: the timeout is reported" "error|Failed to acquire lock after 1s" "$LOCK_OUT"
assert_contains "lock without flock: the message names the lock directory and the rmdir command" "rmdir -- \"${lock_dir}\"" "$LOCK_OUT"
assert_equals "lock without flock: a lock held by someone else is kept" "yes" "$([[ -d "$lock_dir" ]] && echo yes || echo no)"
rmdir "$lock_dir"

# ── recorded Claude Code panes ────────────────────────────────────────────────

source "${PSM_LIB_DIR}/tmux.sh"

echo ""
echo "=== recorded Claude Code panes: the input box is ready, dialogs and shells are not ==="

RECORDED_PANES="${SCRIPT_DIR}/../../../src/team/__tests__/fixtures/pane-frames/claude"

# Recordings (paths under claude/) that show Claude's input prompt ready to type into. Every other
# recording is expected not to match. A busy screen counts when its empty input box is drawn.
recorded_pane_is_ready() {
    case "$1" in
        2.1.142/idle-bypass.txt|2.1.142/idle-gutter.txt) return 0 ;;
        2.1.325/busy-*.txt|2.1.325/done*.txt|2.1.325/idle*.txt) return 0 ;;
        2.1.328/idle-after-fullscreen-renderer.txt) return 0 ;;
        synthetic/loading-in-scrollback.txt|synthetic/output-quoting-first-run-dialogs.txt) return 0 ;;
        unversioned/idle-welcome-greater-than.txt) return 0 ;;
    esac
    return 1
}

# Prints the recordings whose result differs from the expectation, under the current locale.
recorded_pane_mismatches() {
    local file rel pane expected got
    while IFS= read -r file; do
        rel="${file#"$RECORDED_PANES"/}"
        expected=1
        if recorded_pane_is_ready "$rel"; then expected=0; fi
        pane="$(cat "$file")"
        got=1
        if _psm_pane_has_claude_prompt "$pane" claude; then got=0; fi
        if [[ "$got" != "$expected" ]]; then echo "$rel"; fi
    done < <(find "$RECORDED_PANES" -type f -name '*.txt' | sort)
}

assert_equals "recordings are present" "yes" "$([[ -n "$(find "$RECORDED_PANES" -type f -name '*.txt' -print -quit)" ]] && echo yes || echo no)"
assert_equals "recorded panes: every result matches the expectation" "" "$(recorded_pane_mismatches)"
assert_equals "recorded panes: every result matches under LC_ALL=C" "" "$(export LC_ALL=C; recorded_pane_mismatches)"

frame_pane="$(cat "${RECORDED_PANES}/2.1.325/idle.txt")"
if _psm_pane_has_claude_prompt "$frame_pane" zsh; then
    fail "recorded input box in a zsh pane is not the prompt" "matched"
else
    pass "recorded input box in a zsh pane is not the prompt"
fi

echo ""
echo "=== a relative defaults.worktree_root counts from HOME, whatever the directory ==="

case_dir="$(new_case "relative-root")"
home="${case_dir}/home"
mkdir -p "${home}/.psm"
jq -n '{aliases: {}, defaults: {worktree_root: "custom/wt"}}' > "${home}/.psm/projects.json"
root_here="$(cd "$case_dir" && export HOME="$home" && source "${PSM_LIB_DIR}/config.sh" && psm_get_worktree_root)"
root_elsewhere="$(cd / && export HOME="$home" && source "${PSM_LIB_DIR}/config.sh" && psm_get_worktree_root)"
assert_equals "relative root from the case directory is HOME/custom/wt" "${home}/custom/wt" "$root_here"
assert_equals "relative root from / is HOME/custom/wt" "${home}/custom/wt" "$root_elsewhere"

jq -n '{aliases: {}, defaults: {worktree_root: "D:/psm"}}' > "${home}/.psm/projects.json"
root_drive="$(cd / && export HOME="$home" && source "${PSM_LIB_DIR}/config.sh" && psm_get_worktree_root)"
assert_equals "drive-letter root D:/psm is absolute and unchanged" "D:/psm" "$root_drive"

jq -n --arg root 'C:\psm' '{aliases: {}, defaults: {worktree_root: $root}}' > "${home}/.psm/projects.json"
root_backslash_drive="$(cd / && export HOME="$home" && source "${PSM_LIB_DIR}/config.sh" && psm_get_worktree_root)"
assert_equals "drive-letter root C:\\psm is absolute and unchanged" 'C:\psm' "$root_backslash_drive"

jq -n --arg root '\\server\share\psm' '{aliases: {}, defaults: {worktree_root: $root}}' > "${home}/.psm/projects.json"
root_unc="$(cd / && export HOME="$home" && source "${PSM_LIB_DIR}/config.sh" && psm_get_worktree_root)"
assert_equals "UNC root \\\\server\\share\\psm is absolute and unchanged" '\\server\share\psm' "$root_unc"

echo ""
echo "=== an unreadable or empty defaults.worktree_root is refused; a missing key keeps the default ==="

case_dir="$(new_case "root-no-file")"
home="${case_dir}/home"
rc=0
root_nofile="$(cd / && export HOME="$home" && source "${PSM_LIB_DIR}/config.sh" && psm_get_worktree_root 2>/dev/null)" || rc=$?
assert_equals "missing projects.json: psm_get_worktree_root exits 1" "1" "$rc"
assert_equals "missing projects.json: psm_get_worktree_root prints no root" "" "$root_nofile"

case_dir="$(new_case "root-broken-json")"
home="${case_dir}/home"
mkdir -p "${home}/.psm"
printf '{ broken' > "${home}/.psm/projects.json"
rc=0
root_broken="$(cd / && export HOME="$home" && source "${PSM_LIB_DIR}/config.sh" && psm_get_worktree_root 2>/dev/null)" || rc=$?
assert_equals "broken projects.json: psm_get_worktree_root exits 1" "1" "$rc"
assert_equals "broken projects.json: psm_get_worktree_root prints no root" "" "$root_broken"

case_dir="$(new_case "root-empty")"
home="${case_dir}/home"
mkdir -p "${home}/.psm"
jq -n '{aliases: {}, defaults: {worktree_root: ""}}' > "${home}/.psm/projects.json"
rc=0
root_empty="$(cd / && export HOME="$home" && source "${PSM_LIB_DIR}/config.sh" && psm_get_worktree_root 2>/dev/null)" || rc=$?
assert_equals "empty worktree_root: psm_get_worktree_root exits 1" "1" "$rc"
assert_equals "empty worktree_root: psm_get_worktree_root prints no root" "" "$root_empty"

case_dir="$(new_case "root-missing-key")"
home="${case_dir}/home"
mkdir -p "${home}/.psm"
jq -n '{aliases: {}, defaults: {}}' > "${home}/.psm/projects.json"
rc=0
root_default="$(cd / && export HOME="$home" && source "${PSM_LIB_DIR}/config.sh" && psm_get_worktree_root)" || rc=$?
assert_equals "missing worktree_root: psm_get_worktree_root exits 0" "0" "$rc"
assert_equals "missing worktree_root: the default is HOME/.psm/worktrees" "${home}/.psm/worktrees" "$root_default"

echo ""
echo "=== psm status with a broken projects.json: a readable error and no root from an empty value ==="

case_dir="$(new_case "status-broken-root")"
home="${case_dir}/home"
mkdir -p "${home}/.psm"
printf '{ broken' > "${home}/.psm/projects.json"
echo '{"version":1,"sessions":{},"stats":{"total_created":0,"total_cleaned":0}}' > "${home}/.psm/sessions.json"
printf '{"marker":"status-session-of-empty-root"}\n' > "${case_dir}/.psm-session.json"
status_rc=0
status_out="$(cd "$case_dir" && HOME="$home" bash "$PSM_SH" status 2>"${home}/stderr")" || status_rc=$?
status_err="$(cat "${home}/stderr")"
assert_equals "psm status with broken projects.json exits 1" "1" "$status_rc"
assert_contains "psm status with broken projects.json names defaults.worktree_root" "Cannot read defaults.worktree_root" "$status_err"
assert_not_contains "psm status with broken projects.json prints no session" "status-session-of-empty-root" "$status_out"

# ── Base and push target over GitHub addresses ────────────────────────────────

# Writes a fork clone and prints its path. origin is alice/demo and upstream is example/demo, both on GitHub; each address
# reaches a local bare repository through url.<path>.insteadOf, so no check reaches GitHub. Upstream holds main (commit
# upstream-main), dev (commit dev) and refs/pull/7/head (commit dev). Upstream HEAD is <upstream_head>; origin holds only
# main, with commit base.
# Usage: make_fork_fixture <case_dir> <upstream_head_branch>
make_fork_fixture() {
    local case_dir="$1" upstream_head="$2"
    local seed="${case_dir}/seed"
    local repo="${case_dir}/local"
    local alice="${case_dir}/github/alice/demo.git"
    local example="${case_dir}/github/example/demo.git"

    mkdir -p "${case_dir}/github/alice" "${case_dir}/github/example"
    git init -q --bare -b main "$alice"
    git init -q --bare -b main "$example"
    git init -q -b main "$seed"
    git -C "$seed" -c user.name=test -c user.email=test@example.com commit -q --allow-empty -m base
    git -C "$seed" push -q "$alice" main
    git -C "$seed" -c user.name=test -c user.email=test@example.com commit -q --allow-empty -m upstream-main
    git -C "$seed" push -q "$example" main
    git -C "$seed" checkout -q -b dev HEAD~1
    git -C "$seed" -c user.name=test -c user.email=test@example.com commit -q --allow-empty -m dev
    git -C "$seed" push -q "$example" dev
    git -C "$seed" push -q "$example" HEAD:refs/pull/7/head
    git -C "$example" symbolic-ref HEAD "refs/heads/${upstream_head}"

    git clone -q "$alice" "$repo"
    git -C "$repo" remote set-url origin https://github.com/alice/demo.git
    git -C "$repo" config "url.${alice}.insteadOf" https://github.com/alice/demo.git
    git -C "$repo" remote add upstream https://github.com/example/demo.git
    git -C "$repo" config "url.${example}.insteadOf" https://github.com/example/demo.git
    echo "$repo"
}

# Writes a gh stub that answers only `gh api repos/<owner/repo> --jq .permissions.push`: true for the repositories in
# $PSM_TEST_PUSH_REPOS (space-separated), false for the others. Any other gh call fails.
# Usage: make_permission_stub <bin_dir>
make_permission_stub() {
    local bin_dir="$1"
    mkdir -p "$bin_dir"
    cat > "${bin_dir}/gh" << 'STUB'
#!/usr/bin/env bash
if [[ "$1" == api && "$2" == repos/* && "$3" == --jq && "$4" == .permissions.push ]]; then
    if [[ " ${PSM_TEST_PUSH_REPOS:-} " == *" ${2#repos/} "* ]]; then echo true; else echo false; fi
    exit 0
fi
echo "stub: unexpected gh call: $*" >&2
exit 1
STUB
    chmod +x "${bin_dir}/gh"
}

# Runs PSM library functions with HOME set to <home> and prints the stdout of the function: psm_in_home <home> <cmd> [args].
psm_in_home() {
    local home="$1"
    shift
    (
        export HOME="$home"
        source "${PSM_LIB_DIR}/config.sh"
        source "${PSM_LIB_DIR}/parse.sh"
        source "${PSM_LIB_DIR}/worktree.sh"
        psm_init >/dev/null
        "$@"
    )
}

echo ""
echo "=== fix block: a fork starts from the upstream default branch, or from the base the alias sets ==="

case_dir="$(new_case "base-fork-default")"
home="${case_dir}/home"
repo="$(make_fork_fixture "$case_dir" main)"
mkdir -p "$home"
run_skill_block psm-fix-branch "$case_dir" "$home" "$repo"
assert_equals "fork default: fix block succeeds" "0" "$BLOCK_RC"
assert_equals "fork default: HEAD is the commit of upstream main, not origin main" \
    "$(git -C "${case_dir}/github/example/demo.git" rev-parse main)" \
    "$(git -C "${home}/.psm/worktrees/demo/issue-1" rev-parse HEAD)"

case_dir="$(new_case "base-fork-dev")"
home="${case_dir}/home"
repo="$(make_fork_fixture "$case_dir" dev)"
mkdir -p "$home"
make_tmux_stub "${case_dir}/tmux-bin" "${case_dir}/tmux.log"
run_skill_block psm-fix-branch "$case_dir" "$home" "$repo"
assert_equals "fork HEAD dev: fix block succeeds" "0" "$BLOCK_RC"
assert_equals "fork HEAD dev: HEAD is the commit of upstream dev" \
    "$(git -C "${case_dir}/github/example/demo.git" rev-parse dev)" \
    "$(git -C "${home}/.psm/worktrees/demo/issue-1" rev-parse HEAD)"
assert_equals "fork HEAD dev: the metadata base is dev" "dev" "$(jq -r '.base' "${home}/.psm/worktrees/demo/issue-1/.psm-session.json")"
assert_equals "fork HEAD dev: psmBase of the fix branch is dev" "dev" "$(git -C "$repo" config --get "branch.$(jq -r '.branch' "${home}/.psm/worktrees/demo/issue-1/.psm-session.json").psmBase")"
BLOCK_PATH_PREFIX="${case_dir}/tmux-bin" run_skill_block psm-fix-send "$case_dir" "$home" "$repo"
assert_equals "fork HEAD dev: fix send succeeds" "0" "$BLOCK_RC"
assert_equals "fork HEAD dev: the session is registered with base dev" "dev" "$(jq -r '.sessions["demo:issue-1"].base' "${home}/.psm/sessions.json")"

case_dir="$(new_case "base-default-base-wins")"
home="${case_dir}/home"
repo="$(make_fork_fixture "$case_dir" main)"
mkdir -p "$home"
BLOCK_BASE=dev run_skill_block psm-fix-branch "$case_dir" "$home" "$repo"
assert_equals "default_base dev over upstream main: fix block succeeds" "0" "$BLOCK_RC"
assert_equals "default_base dev over upstream main: HEAD is the commit of dev" \
    "$(git -C "${case_dir}/github/example/demo.git" rev-parse dev)" \
    "$(git -C "${home}/.psm/worktrees/demo/issue-1" rev-parse HEAD)"

case_dir="$(new_case "base-origin-pinned")"
home="${case_dir}/home"
repo="$(make_fork_fixture "$case_dir" main)"
git -C "$repo" config omc.baseRemote origin
mkdir -p "$home"
run_skill_block psm-fix-branch "$case_dir" "$home" "$repo"
assert_equals "omc.baseRemote origin: fix block succeeds" "0" "$BLOCK_RC"
assert_equals "omc.baseRemote origin: HEAD is the commit of origin main" \
    "$(git -C "${case_dir}/github/alice/demo.git" rev-parse main)" \
    "$(git -C "${home}/.psm/worktrees/demo/issue-1" rev-parse HEAD)"

echo ""
echo "=== issue worktree from a fork: upstream commit, base recorded in git config ==="

case_dir="$(new_case "base-issue-direct")"
home="${case_dir}/home"
repo="$(make_fork_fixture "$case_dir" main)"
mkdir -p "$home"
issue_out="$(psm_in_home "$home" psm_create_issue_worktree "$repo" demo 1 slug "" 2>/dev/null)"
assert_contains "issue worktree from a fork: created" "created|" "$issue_out"
assert_equals "issue worktree from a fork: HEAD is the commit of upstream main" \
    "$(git -C "${case_dir}/github/example/demo.git" rev-parse main)" \
    "$(git -C "${home}/.psm/worktrees/demo/issue-1" rev-parse HEAD)"
assert_equals "issue worktree from a fork: psmBase is main" "main" "$(git -C "$repo" config --get branch.fix/1-slug.psmBase)"

echo ""
echo "=== feature block: starts from dev, and psm-feature-send registers the session with dev ==="

case_dir="$(new_case "base-feature-dev")"
home="${case_dir}/home"
repo="$(make_fork_fixture "$case_dir" dev)"
mkdir -p "$home"
make_tmux_stub "${case_dir}/tmux-bin" "${case_dir}/tmux.log"
BLOCK_FEATURE_NAME="login" run_skill_block psm-feature-branch "$case_dir" "$home" "$repo"
assert_equals "feature on dev: branch block succeeds" "0" "$BLOCK_RC"
assert_equals "feature on dev: the branch is at the commit of upstream dev" \
    "$(git -C "${case_dir}/github/example/demo.git" rev-parse dev)" \
    "$(git -C "$repo" rev-parse feature/login)"
assert_equals "feature on dev: psmBase is dev" "dev" "$(git -C "$repo" config --get branch.feature/login.psmBase)"
BLOCK_FEATURE_NAME="login" BLOCK_PATH_PREFIX="${case_dir}/tmux-bin" run_skill_block psm-feature-send "$case_dir" "$home" "$repo"
assert_equals "feature on dev: send block succeeds" "0" "$BLOCK_RC"
assert_equals "feature on dev: sessions.json has base dev" "dev" "$(jq -r '.sessions["demo:feat-login"].base' "${home}/.psm/sessions.json")"

echo ""
echo "=== PR worktree: the repository argument selects the remote that holds the pull request ==="

case_dir="$(new_case "pr-fork-upstream")"
home="${case_dir}/home"
repo="$(make_fork_fixture "$case_dir" main)"
mkdir -p "$home"
pr_out="$(psm_in_home "$home" psm_create_pr_worktree "$repo" demo 7 dev "" 1 example/demo 2>/dev/null)"
assert_contains "fork PR with the repository argument: created" "created|" "$pr_out"
assert_equals "fork PR with the repository argument: worktree is a directory" "dir" "$(kind_of "${home}/.psm/worktrees/demo/pr-7")"

case_dir="$(new_case "pr-fork-six-args")"
home="${case_dir}/home"
repo="$(make_fork_fixture "$case_dir" main)"
mkdir -p "$home"
pr_out="$(psm_in_home "$home" psm_create_pr_worktree "$repo" demo 7 dev "" 1 2>/dev/null)"
assert_contains "fork PR with six arguments: origin lacks the PR, so the fetch fails" "error|Failed to fetch PR #7" "$pr_out"
assert_equals "fork PR with six arguments: no worktree is created" "missing" "$(kind_of "${home}/.psm/worktrees/demo/pr-7")"

case_dir="$(new_case "pr-local-origin")"
home="${case_dir}/home"
repo="$(make_context_fixture "$case_dir")"
mkdir -p "$home"
pr_out="$(psm_in_home "$home" psm_create_pr_worktree "$repo" demo 1 pr "" 1 example/demo 2>/dev/null)"
assert_contains "local origin with the repository argument: created, no GitHub contact" "created|" "$pr_out"

case_dir="$(new_case "pr-local-origin-six-args")"
home="${case_dir}/home"
repo="$(make_context_fixture "$case_dir")"
mkdir -p "$home"
pr_out="$(psm_in_home "$home" psm_create_pr_worktree "$repo" demo 1 pr "" 1 2>/dev/null)"
assert_contains "six arguments with a local origin: created as before" "created|" "$pr_out"

echo ""
echo "=== base: origin's HEAD names no branch starts from main; a failed read of origin is an error ==="

case_dir="$(new_case "base-origin-head-detached")"
home="${case_dir}/home"
repo="$(make_fork_fixture "$case_dir" main)"
mkdir -p "$home"
git -C "$repo" config omc.baseRemote origin
git -C "${case_dir}/github/alice/demo.git" update-ref --no-deref HEAD "$(git -C "${case_dir}/github/alice/demo.git" rev-parse main)"
base_out="$(psm_in_home "$home" psm_base_source "$repo" 2>/dev/null)"
assert_equals "origin HEAD detached: starts from main" "origin|main|$(git -C "${case_dir}/github/alice/demo.git" rev-parse main)" "$base_out"

case_dir="$(new_case "base-origin-unreadable")"
home="${case_dir}/home"
repo="$(make_fork_fixture "$case_dir" main)"
mkdir -p "$home"
git -C "$repo" config omc.baseRemote origin
git -C "$repo" remote set-url origin "${case_dir}/missing.git"
base_out="$(psm_in_home "$home" psm_base_source "$repo" 2>/dev/null)"
assert_contains "origin unreadable: the error says origin cannot be read, with git's reason, not that main is missing" "error|Could not read from origin: " "$base_out"

case_dir="$(new_case "base-upstream-unreadable-hint")"
home="${case_dir}/home"
repo="$(make_fork_fixture "$case_dir" main)"
mkdir -p "$home"
git -C "$repo" remote set-url upstream https://github.com/example/gone.git
git -C "$repo" config "url.${case_dir}/gone.git.insteadOf" https://github.com/example/gone.git
base_out="$(psm_in_home "$home" psm_base_source "$repo" 2>/dev/null)"
assert_contains "upstream default branch unreadable: the error names the remote and git's reason" "error|Could not read the default branch of upstream: " "$base_out"
assert_contains "upstream default branch unreadable: the error says how to start from origin" "To start from origin, run git config omc.baseRemote origin." "$base_out"

echo ""
echo "=== existing branch: used as it is when origin cannot be read, for issue and feature worktrees ==="

case_dir="$(new_case "existing-issue-branch-origin-unreadable")"
home="${case_dir}/home"
repo="$(make_fork_fixture "$case_dir" main)"
mkdir -p "$home"
git -C "$repo" branch fix/1-slug
git -C "$repo" remote set-url origin "${case_dir}/missing.git"
issue_out="$(psm_in_home "$home" psm_create_issue_worktree "$repo" demo 1 slug "" 2>/dev/null)"
assert_contains "existing issue branch, origin unreadable: created without an error" "created|" "$issue_out"
assert_equals "existing issue branch, origin unreadable: HEAD is the existing branch" "$(git -C "$repo" rev-parse fix/1-slug)" "$(git -C "${home}/.psm/worktrees/demo/issue-1" rev-parse HEAD)"
assert_equals "existing issue branch, origin unreadable: no base is recorded" "" "$(git -C "$repo" config --get branch.fix/1-slug.psmBase)"

case_dir="$(new_case "existing-feature-branch-origin-unreadable")"
home="${case_dir}/home"
repo="$(make_fork_fixture "$case_dir" main)"
mkdir -p "$home"
git -C "$repo" branch feature/oauth
git -C "$repo" remote set-url origin "${case_dir}/missing.git"
feature_out="$(psm_in_home "$home" psm_create_feature_worktree "$repo" demo oauth "" 2>/dev/null)"
assert_contains "existing feature branch, origin unreadable: created without an error" "created|" "$feature_out"
assert_equals "existing feature branch, origin unreadable: HEAD is the existing branch" "$(git -C "$repo" rev-parse feature/oauth)" "$(git -C "${home}/.psm/worktrees/demo/feat-oauth" rev-parse HEAD)"
assert_equals "existing feature branch, origin unreadable: no base is recorded" "" "$(git -C "$repo" config --get branch.feature/oauth.psmBase)"

echo ""
echo "=== existing branch, fix: the metadata base is the recorded psmBase, else the argument, else main ==="

case_dir="$(new_case "existing-issue-branch-psmbase")"
home="${case_dir}/home"
repo="$(make_fork_fixture "$case_dir" main)"
mkdir -p "$home"
git -C "$repo" branch fix/1-fixture
git -C "$repo" config branch.fix/1-fixture.psmBase dev
run_skill_block psm-fix-branch "$case_dir" "$home" "$repo"
assert_equals "existing fix branch with psmBase: fix block succeeds" "0" "$BLOCK_RC"
assert_equals "existing fix branch with psmBase: the metadata base is the recorded psmBase" "dev" "$(jq -r '.base' "${home}/.psm/worktrees/demo/issue-1/.psm-session.json")"

case_dir="$(new_case "existing-issue-branch-argument")"
home="${case_dir}/home"
repo="$(make_fork_fixture "$case_dir" main)"
mkdir -p "$home"
git -C "$repo" branch fix/1-fixture
BLOCK_BASE=dev run_skill_block psm-fix-branch "$case_dir" "$home" "$repo"
assert_equals "existing fix branch without psmBase: fix block succeeds" "0" "$BLOCK_RC"
assert_equals "existing fix branch without psmBase: the metadata base is the argument dev" "dev" "$(jq -r '.base' "${home}/.psm/worktrees/demo/issue-1/.psm-session.json")"

echo ""
echo "=== existing branch, feature: psm-feature-send registers the base the branch has ==="

case_dir="$(new_case "existing-feature-branch-argument")"
home="${case_dir}/home"
repo="$(make_fork_fixture "$case_dir" main)"
mkdir -p "$home"
make_tmux_stub "${case_dir}/tmux-bin" "${case_dir}/tmux.log"
git -C "$repo" branch feature/oauth
BLOCK_FEATURE_NAME="oauth" run_skill_block psm-feature-branch "$case_dir" "$home" "$repo"
assert_equals "existing feature branch without psmBase: branch block succeeds" "0" "$BLOCK_RC"
BLOCK_FEATURE_NAME="oauth" BLOCK_BASE=dev BLOCK_PATH_PREFIX="${case_dir}/tmux-bin" run_skill_block psm-feature-send "$case_dir" "$home" "$repo"
assert_equals "existing feature branch without psmBase: send block succeeds" "0" "$BLOCK_RC"
assert_equals "existing feature branch without psmBase: sessions.json has the argument dev" "dev" "$(jq -r '.sessions["demo:feat-oauth"].base' "${home}/.psm/sessions.json")"

echo ""
echo "=== git's failure reason: the fatal line, with the first line when it differs ==="

case_dir="$(new_case "failure-reason")"
home="${case_dir}/home"
mkdir -p "$home"
reason_out="$(psm_in_home "$home" psm_git_failure_reason "$(printf '%s\n' 'git@example.invalid: Permission denied (publickey).' 'fatal: Could not read from remote repository.')")"
assert_equals "failure reason: the fatal line, then the first line" "fatal: Could not read from remote repository. git@example.invalid: Permission denied (publickey)" "$reason_out"
reason_out="$(psm_in_home "$home" psm_git_failure_reason 'fatal: repository not found.')"
assert_equals "failure reason: a single fatal line is not repeated" "fatal: repository not found" "$reason_out"

case_dir="$(new_case "base-ssh-permission-denied")"
home="${case_dir}/home"
repo="$(make_fork_fixture "$case_dir" main)"
mkdir -p "$home"
git -C "$repo" remote set-url origin "git@example.invalid:alice/demo.git"
ssh_stub="${case_dir}/ssh-stub"
cat > "$ssh_stub" << 'STUB'
#!/usr/bin/env bash
echo "git@example.invalid: Permission denied (publickey)." >&2
exit 255
STUB
chmod +x "$ssh_stub"
base_out="$(export GIT_SSH_COMMAND="$ssh_stub"; psm_in_home "$home" psm_base_source "$repo" 2>/dev/null)"
assert_contains "ssh origin refused: the error says origin cannot be read" "error|Could not read from origin: fatal: " "$base_out"
assert_contains "ssh origin refused: the ssh line Permission denied (publickey) is kept" "Permission denied (publickey)" "$base_out"

echo ""
echo "=== push address without a matching remote: origin's transport, SSH when origin is SSH ==="

case_dir="$(new_case "push-url-transport")"
home="${case_dir}/home"
repo="${case_dir}/local"
mkdir -p "$home"
git init -q "$repo"
git -C "$repo" remote add origin git@github.com:example/demo.git
assert_equals "SSH origin: the push address of another repository stays SSH" "git@github.com:alice/demo.git" "$(psm_in_home "$home" psm_push_url_for_repo "$repo" alice/demo 2>/dev/null)"
git -C "$repo" remote set-url origin https://github.com/example/demo.git
assert_equals "HTTPS origin: the push address of another repository is HTTPS" "https://github.com/alice/demo.git" "$(psm_in_home "$home" psm_push_url_for_repo "$repo" alice/demo 2>/dev/null)"

case_dir="$(new_case "push-url-narrow-insteadof")"
home="${case_dir}/home"
repo="${case_dir}/local"
mkdir -p "$home"
git init -q "$repo"
git -C "$repo" remote add origin git@github.com:example/demo.git
# Only example/ is rewritten to HTTPS, so git fetches origin over HTTPS while its configured address is SSH.
git -C "$repo" config "url.https://github.com/example/.insteadOf" "git@github.com:example/"
assert_equals "narrow insteadOf: the push address of another repository follows origin's resolved HTTPS, not its SSH config" "https://github.com/alice/demo.git" "$(psm_in_home "$home" psm_push_url_for_repo "$repo" alice/demo 2>/dev/null)"

echo ""
echo "=== push target: a PR from a fork whose author remote is already named alice ==="

case_dir="$(new_case "push-target-named-remote")"
repo="$(make_fork_fixture "$case_dir" main)"
git -C "$repo" remote rename origin alice
git -C "$repo" remote rename upstream origin
# alice has no insteadOf route here: her remote keeps only a pushurl, the SSH address. The HTTPS origin's fallback would differ from it.
git -C "$repo" config --unset "url.${case_dir}/github/alice/demo.git.insteadOf"
git -C "$repo" config remote.alice.pushurl git@github.com:alice/demo.git
git -C "$repo" config "url.${case_dir}/github/alice/demo.git.pushInsteadOf" git@github.com:alice/demo.git
make_permission_stub "${case_dir}/perm-bin"
git -C "$repo" checkout -q -b psm-pr-1-review
pr_json='{"number":1,"url":"https://github.com/example/demo/pull/1","headRefName":"pr","isCrossRepository":true,"headRepository":{"name":"demo"},"headRepositoryOwner":{"login":"alice"},"maintainerCanModify":true}'
(
    export PATH="${case_dir}/perm-bin:${PATH}" PSM_TEST_PUSH_REPOS="alice/demo"
    psm_set_pr_push_target "$repo" 1 psm-pr-1-review "$pr_json"
) 2>"${case_dir}/stderr" >/dev/null
assert_equals "named remote: the push target is the pushurl address, not the remote name" "git@github.com:alice/demo.git" "$(git -C "$repo" config --get remote.omc-pr-1.url)"
assert_contains "named remote: the target is reported" "git push from this worktree goes to alice/demo, branch pr." "$(cat "${case_dir}/stderr")"
dry="$(git -C "$repo" push --dry-run --porcelain 2>&1)"
assert_contains "named remote: dry-run pushes the review branch to the PR branch" "refs/heads/psm-pr-1-review:refs/heads/pr" "$dry"
assert_contains "named remote: dry-run goes to alice/demo" "/alice/demo.git" "$dry"
assert_not_contains "named remote: dry-run does not go to example/demo" "/example/demo.git" "$dry"

echo ""
echo "=== push target: a pushurl that names no repository sets no target and no fallback address ==="

case_dir="$(new_case "push-target-pushurl-no-push")"
repo="$(make_fork_fixture "$case_dir" main)"
git -C "$repo" remote rename origin alice
git -C "$repo" remote rename upstream origin
git -C "$repo" config remote.alice.pushurl no_push
make_permission_stub "${case_dir}/perm-bin"
git -C "$repo" checkout -q -b psm-pr-1-review
pr_json='{"number":1,"url":"https://github.com/example/demo/pull/1","headRefName":"pr","isCrossRepository":true,"headRepository":{"name":"demo"},"headRepositoryOwner":{"login":"alice"},"maintainerCanModify":true}'
(
    export PATH="${case_dir}/perm-bin:${PATH}" PSM_TEST_PUSH_REPOS="alice/demo"
    psm_set_pr_push_target "$repo" 1 psm-pr-1-review "$pr_json"
) 2>"${case_dir}/stderr" >/dev/null
assert_contains "pushurl no_push: stderr names the remote whose pushurl does not point to alice/demo" "Remote alice has a pushurl that does not point to alice/demo." "$(cat "${case_dir}/stderr")"
assert_contains "pushurl no_push: stderr says no push target was set" "Could not set the push target for PR #1. No push target was set." "$(cat "${case_dir}/stderr")"
assert_equals "pushurl no_push: no omc-pr-1 remote is added" "" "$(git -C "$repo" config --get remote.omc-pr-1.url || true)"
assert_equals "pushurl no_push: no pushRemote is set" "" "$(git -C "$repo" config --get branch.psm-pr-1-review.pushRemote || true)"

echo ""
echo "=== review block: a PR from alice, author allows edits, write access to example/demo ==="

case_dir="$(new_case "push-target-review-block")"
home="${case_dir}/home"
repo="$(make_context_fixture "$case_dir")"
mkdir -p "${case_dir}/github/alice" "$home"
git init -q --bare -b main "${case_dir}/github/alice/repo.git"
git -C "$repo" config "url.${case_dir}/github/alice/repo.git.insteadOf" https://github.com/alice/repo.git
CTX_PR_EXTRA='{"isCrossRepository":true,"headRepository":{"name":"repo"},"headRepositoryOwner":{"login":"alice"},"maintainerCanModify":true}' \
    CTX_PUSH_REPOS="example/demo" run_context_block "$case_dir" "$home" "$repo"
assert_equals "review block with a PR from alice: block succeeds" "0" "$BLOCK_RC"
assert_contains "review block with a PR from alice: the target is reported" "git push from this worktree goes to alice/repo, branch pr." "$BLOCK_OUT"
dry="$(git -C "${home}/.psm/worktrees/demo/pr-1" push --dry-run --porcelain 2>&1)"
assert_contains "review block with a PR from alice: dry-run pushes the review branch to the PR branch" "refs/heads/psm-pr-1-review:refs/heads/pr" "$dry"
assert_contains "review block with a PR from alice: dry-run goes to alice/repo" "/alice/repo.git" "$dry"

echo ""
echo "=== push target: the author did not allow edits by maintainers ==="

case_dir="$(new_case "push-target-no-maintainer")"
repo="$(make_fork_fixture "$case_dir" main)"
make_permission_stub "${case_dir}/perm-bin"
pr_json='{"number":7,"url":"https://github.com/example/demo/pull/7","headRefName":"feat","isCrossRepository":true,"headRepository":{"name":"demo"},"headRepositoryOwner":{"login":"alice"},"maintainerCanModify":false}'
(
    export PATH="${case_dir}/perm-bin:${PATH}" PSM_TEST_PUSH_REPOS=""
    psm_set_pr_push_target "$repo" 7 psm-pr-7-review "$pr_json"
) 2>"${case_dir}/stderr" >/dev/null
assert_contains "no maintainer edits: stderr says the author did not allow edits" "did not allow edits by maintainers" "$(cat "${case_dir}/stderr")"
assert_equals "no maintainer edits: no pushRemote is set" "" "$(git -C "$repo" config --get branch.psm-pr-7-review.pushRemote || true)"
assert_equals "no maintainer edits: no remote is added" "" "$(git -C "$repo" config --get remote.omc-pr-7.url || true)"

echo ""
echo "=== push target: a PR branch named with a command substitution is data, never run ==="

case_dir="$(new_case "push-target-hostile-branch")"
repo="$(make_fork_fixture "$case_dir" main)"
make_permission_stub "${case_dir}/perm-bin"
# git refuses a space in a ref name, so the name uses ${IFS} where a space would be.
pr_json='{"number":1,"url":"https://github.com/example/demo/pull/1","headRefName":"$(touch${IFS}PWN)","isCrossRepository":true,"headRepository":{"name":"demo"},"headRepositoryOwner":{"login":"alice"},"maintainerCanModify":true}'
(
    export PATH="${case_dir}/perm-bin:${PATH}" PSM_TEST_PUSH_REPOS="alice/demo"
    cd "$case_dir" && psm_set_pr_push_target "$repo" 1 psm-pr-1-review "$pr_json"
) >/dev/null 2>&1
assert_equals "hostile PR branch: no PWN file is created" "0" "$(find "$case_dir" -name PWN | wc -l | tr -d ' ')"
assert_equals "hostile PR branch: the push refspec keeps the name as text" 'refs/heads/psm-pr-1-review:refs/heads/$(touch${IFS}PWN)' "$(git -C "$repo" config --get remote.omc-pr-1.push || true)"

echo "Results: ${PASS} passed, ${FAIL} failed"

if (( FAIL > 0 )); then
    exit 1
fi
