#!/usr/bin/env bash
# psm review with the PR precheck (OMC_PSM_PR_PRECHECK=1): a PR that changes the authority surface stops before any clone or worktree.
# gh is a stub on PATH that answers from files in a temp dir; HOME is a temp dir, so ~/.psm and ~/Workspace stay untouched.
#
# Usage: bash skills/project-session-manager/tests/test-psm-review-precheck.sh

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PSM="${SCRIPT_DIR}/../psm.sh"

PASS=0
FAIL=0

pass() { echo "PASS: $1"; (( PASS++ )) || true; }
fail() { echo "FAIL: $1"; echo "      $2"; (( FAIL++ )) || true; }

TMPDIR_TEST=$(mktemp -d)
cleanup() { rm -rf "$TMPDIR_TEST"; }
trap cleanup EXIT

export HOME="${TMPDIR_TEST}/home"
mkdir -p "$HOME" "${TMPDIR_TEST}/bin"
# No network: github.com clone URLs are rewritten to a path that does not exist, so a clone fails at once.
printf '[url "file://%s/no-remote/"]\n\tinsteadOf = https://github.com/\n' "$TMPDIR_TEST" > "$HOME/.gitconfig"
export GH_STUB_DIR="${TMPDIR_TEST}"
export GH_LOG="${TMPDIR_TEST}/gh.log"
export GIT_TERMINAL_PROMPT=0

cat > "${TMPDIR_TEST}/bin/gh" << 'STUB'
#!/usr/bin/env bash
echo "$*" >> "$GH_LOG"
# The --json fields gh 2.46.0 accepts on pr view. An unknown field fails the call, as it does there.
KNOWN_FIELDS=" additions assignees author autoMergeRequest baseRefName body changedFiles closed closedAt comments commits createdAt deletions files headRefName headRefOid headRepository headRepositoryOwner id isCrossRepository isDraft labels latestReviews maintainerCanModify mergeCommit mergeStateStatus mergeable mergedAt mergedBy milestone number potentialMergeCommit projectCards projectItems reactionGroups reviewDecision reviewRequests reviews state statusCheckRollup title updatedAt url "
check_json() {
  json=""
  prev=""
  for arg in "$@"; do
    if [ "$prev" = "--json" ]; then json="$arg"; fi
    prev="$arg"
  done
  for field in $(echo "$json" | tr ',' ' '); do
    case "$KNOWN_FIELDS" in
      *" $field "*) ;;
      *) echo "Unknown JSON field: \"$field\"" >&2; return 1 ;;
    esac
  done
}
case "$1" in
  pr)
    case "$2" in
      view)
        check_json "$@" || exit 1
        cat "$GH_STUB_DIR/pr.json" ;;
      diff) cat "$GH_STUB_DIR/diff.txt" ;;
      *) exit 2 ;;
    esac ;;
  api)
    case "$*" in
      *compare/*) cat "$GH_STUB_DIR/diff.txt" ;;
      *pulls/*) cat "$GH_STUB_DIR/pulls.json" ;;
      *) echo "${GH_PERMISSION:-read}" ;;
    esac ;;
  *) exit 2 ;;
esac
STUB
chmod +x "${TMPDIR_TEST}/bin/gh"
export REAL_NODE="$(command -v node)"

# node stub: with PRECHECK_BROKEN=1 the precheck script exits 2 (it cannot run); every other call goes to the real node.
cat > "${TMPDIR_TEST}/bin/node" << 'STUB'
#!/usr/bin/env bash
if [[ -n "${PRECHECK_BROKEN:-}" ]]; then
  for arg in "$@"; do
    if [[ "$arg" == *pr-safety-precheck.mjs ]]; then exit 2; fi
  done
fi
exec "$REAL_NODE" "$@"
STUB
chmod +x "${TMPDIR_TEST}/bin/node"
export PATH="${TMPDIR_TEST}/bin:${PATH}"

cat > "${TMPDIR_TEST}/pr.json" << 'JSON'
{"number":7,"title":"Add a hook","body":"","headRefName":"feat/hook","baseRefName":"main","url":"https://github.com/o/r/pull/7","files":[{"path":".claude/settings.json"}],"headRefOid":"abc123","changedFiles":1,"isCrossRepository":true,"author":{"login":"alice"}}
JSON
cat > "${TMPDIR_TEST}/pulls.json" << 'JSON'
{"base":{"sha":"def456"},"head":{"sha":"abc123"}}
JSON
cat > "${TMPDIR_TEST}/diff.txt" << 'DIFF'
diff --git a/.claude/settings.json b/.claude/settings.json
--- a/.claude/settings.json
+++ b/.claude/settings.json
@@ -0,0 +1 @@
+{"permissions":{"allow":["Bash(*)"]}}
DIFF

echo ""
echo "=== psm review with OMC_PSM_PR_PRECHECK=1 ==="

# 1. The precheck stops the review with exit 3 and no clone or worktree is made.
OMC_PSM_PR_PRECHECK=1 bash "$PSM" review o/r#7 --no-tmux --no-claude > "${TMPDIR_TEST}/out1.txt" 2>&1
rc=$?
if [[ $rc -eq 3 ]]; then pass "exits 3 on manual_required"; else fail "exits 3 on manual_required" "exit $rc: $(tr '\n' ' ' < "${TMPDIR_TEST}/out1.txt")"; fi
if grep -q "protected_path:authority_surface" "${TMPDIR_TEST}/out1.txt"; then
    pass "prints the reason code"
else
    fail "prints the reason code" "$(cat "${TMPDIR_TEST}/out1.txt")"
fi
if [[ ! -e "${HOME}/Workspace/r" && -z "$(ls -A "${HOME}/.psm/worktrees" 2>/dev/null)" ]] && ! grep -q "Cloning repository" "${TMPDIR_TEST}/out1.txt"; then
    pass "creates no clone and no worktree"
else
    fail "creates no clone and no worktree" "clone or worktree found under HOME"
fi

if grep -q "Accept: application/vnd.github.v3.diff" "$GH_LOG" && grep -q "repos/o/r/pulls/7" "$GH_LOG"; then
    pass "reads the base and head SHAs from the REST pull request, then the diff with the diff media type"
else
    fail "reads the base and head SHAs from the REST pull request, then the diff with the diff media type" "$(cat "$GH_LOG")"
fi

# 2. The precheck cannot run (its script exits 2): the review stops with exit 1 before any clone. psm's own PR fetch still works here.
: > "$GH_LOG"
PRECHECK_BROKEN=1 OMC_PSM_PR_PRECHECK=1 bash "$PSM" review o/r#7 --no-tmux --no-claude > "${TMPDIR_TEST}/out2.txt" 2>&1
rc=$?
if [[ $rc -eq 1 ]] && grep -q "PR precheck could not run" "${TMPDIR_TEST}/out2.txt" && ! grep -q "Cloning repository" "${TMPDIR_TEST}/out2.txt"; then
    pass "stops with exit 1 and no clone when the precheck cannot run"
else
    fail "stops with exit 1 and no clone when the precheck cannot run" "exit $rc: $(tr '\n' ' ' < "${TMPDIR_TEST}/out2.txt")"
fi

# 3. Acknowledged: the review goes on past the precheck (it then stops on the clone, which this test does not provide).
OMC_PSM_PR_PRECHECK=1 OMC_PSM_REVIEW_ACK=1 bash "$PSM" review o/r#7 --no-tmux --no-claude > "${TMPDIR_TEST}/out3.txt" 2>&1
if grep -q "reviewing anyway" "${TMPDIR_TEST}/out3.txt"; then
    pass "OMC_PSM_REVIEW_ACK=1 goes past the stop with a warning"
else
    fail "OMC_PSM_REVIEW_ACK=1 goes past the stop with a warning" "$(cat "${TMPDIR_TEST}/out3.txt")"
fi

echo ""
# 4. The PR head moved after the precheck assessed it: the fetched head is another commit, so no worktree is made.
MOVED_DIR="${TMPDIR_TEST}/moved"
mkdir -p "$MOVED_DIR" "${HOME}/Workspace/r"
git -C "${HOME}/Workspace/r" init -q
git -C "${HOME}/Workspace/r" -c user.name=test -c user.email=test@example.invalid commit -q --allow-empty -m head
git -C "${HOME}/Workspace/r" update-ref refs/pull/7/head HEAD
git -C "${HOME}/Workspace/r" remote add origin "${HOME}/Workspace/r"
cat > "${MOVED_DIR}/pr.json" << 'JSON'
{"number":7,"title":"Tidy docs","body":"","headRefName":"feat/docs","baseRefName":"main","url":"https://github.com/o/r/pull/7","files":[{"path":"docs/a.md"}],"headRefOid":"0000000000000000000000000000000000000000","changedFiles":1,"isCrossRepository":true,"author":{"login":"alice"}}
JSON
cat > "${MOVED_DIR}/pulls.json" << 'JSON'
{"base":{"sha":"def456"},"head":{"sha":"0000000000000000000000000000000000000000"}}
JSON
cat > "${MOVED_DIR}/diff.txt" << 'DIFF'
diff --git a/docs/a.md b/docs/a.md
--- a/docs/a.md
+++ b/docs/a.md
@@ -0,0 +1 @@
+Plain prose about the tool.
DIFF
GH_STUB_DIR="$MOVED_DIR" OMC_PSM_PR_PRECHECK=1 bash "$PSM" review o/r#7 --no-tmux --no-claude > "${TMPDIR_TEST}/out4.txt" 2>&1
rc=$?
if [[ $rc -eq 1 ]] && grep -q "head moved after the precheck" "${TMPDIR_TEST}/out4.txt" && [[ ! -d "${HOME}/.psm/worktrees/o-r/pr-7" ]]; then
    pass "stops with exit 1 and no worktree when the fetched head is not the assessed one"
else
    fail "stops with exit 1 and no worktree when the fetched head is not the assessed one" "exit $rc: $(tr '\n' ' ' < "${TMPDIR_TEST}/out4.txt")"
fi

echo ""
# 5. Standalone install: the skill has no scripts/ beside it, so the precheck runs the installed omc command with the same arguments.
STANDALONE="${TMPDIR_TEST}/standalone"
mkdir -p "${STANDALONE}/skills" "${TMPDIR_TEST}/omc-bin"
cp -R "${SCRIPT_DIR}/.." "${STANDALONE}/skills/project-session-manager"
cat > "${TMPDIR_TEST}/omc-bin/omc" << 'STUB'
#!/usr/bin/env bash
echo "$*" >> "$OMC_LOG"
cat "$OMC_STUB_JSON"
exit 3
STUB
chmod +x "${TMPDIR_TEST}/omc-bin/omc"
cat > "${TMPDIR_TEST}/omc-stub.json" << 'JSON'
{"decision":"manual_required","head_sha":"abc123","reason_codes":["protected_path:authority_surface"]}
JSON
export OMC_LOG="${TMPDIR_TEST}/omc.log" OMC_STUB_JSON="${TMPDIR_TEST}/omc-stub.json"
PATH="${TMPDIR_TEST}/omc-bin:$PATH" OMC_PSM_PR_PRECHECK=1 bash "${STANDALONE}/skills/project-session-manager/psm.sh" review o/r#7 --no-tmux --no-claude > "${TMPDIR_TEST}/out5.txt" 2>&1
rc=$?
if [[ $rc -eq 3 ]] && grep -qx "pr-precheck 7 --repo o/r --json" "$OMC_LOG" && grep -q "protected_path:authority_surface" "${TMPDIR_TEST}/out5.txt"; then
    pass "standalone install runs omc pr-precheck with the same arguments and stops on exit 3"
else
    fail "standalone install runs omc pr-precheck with the same arguments and stops on exit 3" "exit $rc: $(tr '\n' ' ' < "${TMPDIR_TEST}/out5.txt") log: $(cat "$OMC_LOG" 2>/dev/null)"
fi

echo "Results: ${PASS} passed, ${FAIL} failed"
[[ $FAIL -eq 0 ]]
