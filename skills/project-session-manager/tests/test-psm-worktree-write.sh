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

echo ""
echo "Results: ${PASS} passed, ${FAIL} failed"

if (( FAIL > 0 )); then
    exit 1
fi
