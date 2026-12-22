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
    if printf '%s' "$haystack" | grep -qF -- "$needle"; then
        pass "$desc"
    else
        fail "$desc" "expected to contain: '$needle'"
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
assert_contains "refused review names the refused file" "Refusing to write .psm/review.md" "$(cat "${home}/stderr")"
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

# Runs the bash block of SKILL.md that follows <!-- MARKER --> for project demo, PR 1 and the
# feature name in $BLOCK_FEATURE_NAME, with the given HOME. The gh in PATH prints pr.json, or fails
# when CTX_GH_FAIL is set. Sets BLOCK_RC to its exit status and BLOCK_OUT to its output.
run_skill_block() {
    local marker="$1" case_dir="$2" home="$3" repo="$4"
    local skill_md="${SCRIPT_DIR}/../SKILL.md"
    local script="${case_dir}/skill-block.sh"
    local gh_bin="${case_dir}/gh-bin"
    jq -n --arg title "${CTX_TITLE-Fixture}" --arg author "${CTX_AUTHOR-fixture}" --arg head "${CTX_HEAD-pr}" \
        '{number: 1, title: $title, author: {login: $author}, headRefName: $head, baseRefName: "main", url: "https://github.com/example/demo/pull/1"}' \
        > "${case_dir}/pr.json"
    mkdir -p "$gh_bin"
    {
        echo '#!/usr/bin/env bash'
        if [[ -n "${CTX_GH_FAIL:-}" ]]; then
            echo 'echo "stub: gh refused" >&2'
            echo 'exit 1'
        else
            echo "cat \"${case_dir}/pr.json\""
        fi
    } > "${gh_bin}/gh"
    chmod +x "${gh_bin}/gh"
    {
        echo "project_alias=demo"
        echo "project=demo"
        echo "pr_number=1"
        echo "feature_name=\"${BLOCK_FEATURE_NAME-}\""
        echo "local_path=\"${repo}\""
        echo "source \"${SCRIPT_DIR}/../lib/config.sh\""
        echo "psm_init >/dev/null"
        awk -v marker="$marker" '
            $0 ~ ("^ *<!-- " marker " -->$") { armed = 1; next }
            armed && /^ *```bash$/ { inside = 1; armed = 0; next }
            inside && /^ *```$/ { exit }
            inside { sub(/^   /, ""); print }
        ' "$skill_md" | sed "s|<skill directory>|${SCRIPT_DIR}/..|"
        echo 'exit "$rc"'
    } > "$script"
    BLOCK_RC=0
    BLOCK_OUT="$(HOME="$home" PATH="${gh_bin}:${BLOCK_PATH_PREFIX:+${BLOCK_PATH_PREFIX}:}$PATH" bash "$script" 2>&1)" || BLOCK_RC=$?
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
echo "Results: ${PASS} passed, ${FAIL} failed"

if (( FAIL > 0 )); then
    exit 1
fi
