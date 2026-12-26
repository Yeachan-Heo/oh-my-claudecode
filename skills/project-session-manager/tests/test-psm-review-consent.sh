#!/usr/bin/env bash
# PSM consent record for a foreign pull request (lib/review-consent.sh): a consent matches one exact repo, PR, commit and author;
# bad input, a symlink, an unreadable file and a damaged line never give consent. HOME is a temp dir, so ~/.psm stays untouched.
# The read-only review helpers (lib/review-trust.sh, lib/worktree.sh) and the review reset are checked at the end, in the same temp HOME.
#
# Usage: bash skills/project-session-manager/tests/test-psm-review-consent.sh

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LIB_DIR="${SCRIPT_DIR}/../lib"

PASS=0
FAIL=0
SKIP=0

pass() { echo "PASS: $1"; (( PASS++ )) || true; }
fail() { echo "FAIL: $1"; echo "      $2"; (( FAIL++ )) || true; }
skip() { echo "SKIP: $1"; (( SKIP++ )) || true; }

# expect_rc <name> <expected exit> <command...>: runs the command with its output hidden and compares the exit code
expect_rc() {
    local name="$1" want="$2"
    shift 2
    "$@" >/dev/null 2>&1
    local rc=$?
    if [[ $rc -eq $want ]]; then
        pass "$name"
    else
        fail "$name" "expected exit $want, got $rc"
    fi
}

TMPDIR_TEST=$(mktemp -d)
cleanup() { rm -rf "$TMPDIR_TEST"; }
trap cleanup EXIT

export HOME="${TMPDIR_TEST}/home"
mkdir -p "$HOME"

# Set HOME first: the lock file and the consent file are both computed from it when the libraries load.
# session.sh supplies psm_with_lock, which the consent record uses.
source "${LIB_DIR}/session.sh"
source "${LIB_DIR}/review-consent.sh"

CONSENT_FILE="${HOME}/.psm/review-consents.jsonl"
SHA_A="0123456789abcdef0123456789abcdef01234567"
SHA_B="89abcdef0123456789abcdef0123456789abcdef"
SHA_UPPER="0123456789ABCDEF0123456789ABCDEF01234567"
VALID_LINE=$(jq -cn --arg sha "$SHA_A" '{repo: "o/r", pr: 7, sha: $sha, login: "alice", at: "2026-12-26T00:00:00Z"}')

reset_consents() { rm -rf -- "${HOME}/.psm"; }

# Number of JSON lines in the consent file that parse as objects; 0 when the file is missing.
valid_consent_lines() {
    [[ -f "$CONSENT_FILE" ]] || { echo 0; return; }
    jq -R -r 'fromjson? | objects | .pr' "$CONSENT_FILE" 2>/dev/null | wc -l | tr -d ' '
}

mode_of() { stat -c '%a' "$1" 2>/dev/null || stat -f '%Lp' "$1"; }

echo ""
echo "=== consent switch ==="

if OMC_PSM_PR_CONSENT=1 psm_consent_enabled; then pass "switch is on with OMC_PSM_PR_CONSENT=1"; else fail "switch is on with OMC_PSM_PR_CONSENT=1" "not enabled"; fi
for value in 0 true yes ""; do
    if OMC_PSM_PR_CONSENT="$value" psm_consent_enabled; then
        fail "switch is off for OMC_PSM_PR_CONSENT='${value}'" "enabled"
    else
        pass "switch is off for OMC_PSM_PR_CONSENT='${value}'"
    fi
done
if ( unset OMC_PSM_PR_CONSENT; psm_consent_enabled ); then fail "switch is off when unset" "enabled"; else pass "switch is off when unset"; fi

echo ""
echo "=== recorded consent matches exactly ==="

reset_consents
expect_rc "a consent is recorded" 0 psm_record_consent o/r 7 "$SHA_A" alice
expect_rc "a recorded consent matches" 0 psm_has_consent o/r 7 "$SHA_A" alice
expect_rc "another SHA does not match" 1 psm_has_consent o/r 7 "$SHA_B" alice
expect_rc "another PR does not match" 1 psm_has_consent o/r 8 "$SHA_A" alice
expect_rc "another repo does not match" 1 psm_has_consent o/other 7 "$SHA_A" alice
expect_rc "another author does not match" 1 psm_has_consent o/r 7 "$SHA_A" bob
expect_rc "a lookup without the author gives no consent" 1 psm_has_consent o/r 7 "$SHA_A"
if [[ "$(jq -r '[.repo, (.pr | tostring), .sha, .login] | join(" ")' "$CONSENT_FILE")" == "o/r 7 ${SHA_A} alice" ]]; then
    pass "the record holds repo, pr, sha and login"
else
    fail "the record holds repo, pr, sha and login" "$(cat "$CONSENT_FILE")"
fi
if jq -e '.at | test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$")' "$CONSENT_FILE" >/dev/null 2>&1; then
    pass "the record carries a UTC time"
else
    fail "the record carries a UTC time" "$(cat "$CONSENT_FILE")"
fi
if [[ "$(mode_of "$CONSENT_FILE")" == "600" ]]; then pass "the consent file has mode 600"; else fail "the consent file has mode 600" "mode $(mode_of "$CONSENT_FILE")"; fi

echo ""
echo "=== bad input is refused and writes nothing ==="

reset_consents
expect_rc "a consent is recorded before the bad input" 0 psm_record_consent o/r 7 "$SHA_A" alice
expect_rc "a short SHA is refused" 1 psm_record_consent o/r 7 "${SHA_A:0:39}" alice
expect_rc "an upper-case SHA is refused" 1 psm_record_consent o/r 7 "$SHA_UPPER" alice
expect_rc "an empty login is refused" 1 psm_record_consent o/r 7 "$SHA_A" ""
expect_rc "a login with a space is refused" 1 psm_record_consent o/r 7 "$SHA_A" "bad login"
expect_rc "a login starting with a hyphen is refused" 1 psm_record_consent o/r 7 "$SHA_A" "-alice"
expect_rc "a repo without an owner is refused" 1 psm_record_consent r 7 "$SHA_A" alice
expect_rc "a repo with three parts is refused" 1 psm_record_consent o/r/x 7 "$SHA_A" alice
expect_rc "a PR of 0 is refused" 1 psm_record_consent o/r 0 "$SHA_A" alice
expect_rc "a PR that is not a number is refused" 1 psm_record_consent o/r seven "$SHA_A" alice
expect_rc "a short SHA lookup gives no consent" 1 psm_has_consent o/r 7 "${SHA_A:0:39}" alice
expect_rc "a lookup with missing arguments gives no consent" 1 psm_has_consent o/r 7
if [[ "$(valid_consent_lines)" == "1" ]]; then pass "refused records leave the file unchanged"; else fail "refused records leave the file unchanged" "$(valid_consent_lines) valid lines"; fi

echo ""
echo "=== symlinked consent file ==="

reset_consents
mkdir -p "${HOME}/.psm"
printf '%s\n' "$VALID_LINE" > "${TMPDIR_TEST}/elsewhere.jsonl"
ln -s "${TMPDIR_TEST}/elsewhere.jsonl" "$CONSENT_FILE"
expect_rc "a symlinked consent file gives no consent, even with a matching line behind it" 1 psm_has_consent o/r 7 "$SHA_A" alice
expect_rc "a consent is refused when the file is a symlink" 1 psm_record_consent o/r 7 "$SHA_B" alice
if [[ "$(jq -s length "${TMPDIR_TEST}/elsewhere.jsonl")" == "1" ]]; then
    pass "a refused write does not touch the link target"
else
    fail "a refused write does not touch the link target" "target has $(jq -s length "${TMPDIR_TEST}/elsewhere.jsonl") lines"
fi
rm -f -- "$CONSENT_FILE"

echo ""
echo "=== unreadable consent file ==="

reset_consents
mkdir -p "${HOME}/.psm"
printf '%s\n' "$VALID_LINE" > "$CONSENT_FILE"
chmod 000 "$CONSENT_FILE"
if [[ "$(id -u)" == "0" ]]; then
    skip "an unreadable consent file gives no consent (root reads any file)"
else
    expect_rc "an unreadable consent file gives no consent" 1 psm_has_consent o/r 7 "$SHA_A" alice
fi
chmod 600 "$CONSENT_FILE"

echo ""
echo "=== damaged lines ==="

reset_consents
mkdir -p "${HOME}/.psm"
printf '%s\n' '{"repo":"o/r","pr":7,' "$VALID_LINE" > "$CONSENT_FILE"
expect_rc "a damaged line before a valid one does not hide the valid one" 0 psm_has_consent o/r 7 "$SHA_A" alice

reset_consents
mkdir -p "${HOME}/.psm"
printf '%s\n' 'not json at all' '[1,2]' '"text"' "$VALID_LINE" > "$CONSENT_FILE"
expect_rc "non-object lines before a valid one do not hide the valid one" 0 psm_has_consent o/r 7 "$SHA_A" alice

reset_consents
mkdir -p "${HOME}/.psm"
printf '%s\n' '{"repo":"o/r","pr":7,"sha":"'"$SHA_A"'","login":"alice",}' '{"repo":"o/r","pr":7,"sha":"'"$SHA_A"'"' > "$CONSENT_FILE"
expect_rc "damaged lines alone never count as consent" 1 psm_has_consent o/r 7 "$SHA_A" alice

echo ""
echo "=== parallel writes ==="

reset_consents
psm_record_consent o/r 7 "$SHA_A" alice &
psm_record_consent o/r 8 "$SHA_B" bob &
wait
if [[ "$(valid_consent_lines)" == "2" && "$(wc -l < "$CONSENT_FILE" | tr -d ' ')" == "2" ]]; then
    pass "two parallel writes leave two valid lines"
else
    fail "two parallel writes leave two valid lines" "$(cat "$CONSENT_FILE")"
fi
expect_rc "the first parallel consent matches" 0 psm_has_consent o/r 7 "$SHA_A" alice
expect_rc "the second parallel consent matches" 0 psm_has_consent o/r 8 "$SHA_B" bob

echo ""
echo "=== login with an underscore ==="

reset_consents
expect_rc "a login with an underscore inside is accepted" 0 psm_record_consent o/r 7 "$SHA_A" octo-user_acme
expect_rc "a consent with an underscore login matches" 0 psm_has_consent o/r 7 "$SHA_A" octo-user_acme
expect_rc "a login that starts with an underscore is refused" 1 psm_record_consent o/r 7 "$SHA_A" _octo

echo ""
echo "=== read-only review: no shell, no network tool, no OMC hooks ==="

# The helpers below load the same way psm.sh does: config.sh for the worktree root, tmux.sh for psm_render_template.
source "${LIB_DIR}/config.sh"
source "${LIB_DIR}/tmux.sh"
source "${LIB_DIR}/worktree.sh"
source "${LIB_DIR}/review-trust.sh"

READONLY_SETTINGS="${HOME}/.psm/review-sandbox/demo-pr-7-readonly.json"
READONLY_EXPECTED="--settings ${READONLY_SETTINGS} --setting-sources user --strict-mcp-config --permission-mode dontAsk --tools Read,Grep,Glob"

readonly_rc=0
readonly_args="$(psm_review_readonly_args demo 7)" || readonly_rc=$?
if [[ "$readonly_rc" == 0 && "$readonly_args" == "$READONLY_EXPECTED" ]]; then
    pass "the read-only arguments carry every flag"
else
    fail "the read-only arguments carry every flag" "rc ${readonly_rc}, got: ${readonly_args}"
fi
if [[ "$readonly_args" == *Bash* ]]; then
    fail "the read-only arguments name no Bash tool" "$readonly_args"
else
    pass "the read-only arguments name no Bash tool"
fi
expect_rc "the read-only settings file disables OMC hooks and project skills" 0 \
    jq -e '.env.DISABLE_OMC == "1" and .env.OMC_TRUST_PROJECT_SKILLS == "0"' "$READONLY_SETTINGS"
expect_rc "a read-only alias with a slash is refused" 1 psm_review_readonly_args "x/y" 7
expect_rc "a read-only PR number of 0 is refused" 1 psm_review_readonly_args demo 0

# A symlink where the settings file goes is refused, and the file it points to is not written.
rm -f -- "$READONLY_SETTINGS"
READONLY_TARGET="${TMPDIR_TEST}/readonly-target.json"
printf 'original\n' > "$READONLY_TARGET"
ln -s "$READONLY_TARGET" "$READONLY_SETTINGS"
readonly_rc=0
readonly_out="$(psm_review_readonly_args demo 7 2>/dev/null)" || readonly_rc=$?
if [[ "$readonly_rc" == 1 && -z "$readonly_out" ]]; then
    pass "a read-only settings file that is a symlink is refused"
else
    fail "a read-only settings file that is a symlink is refused" "rc ${readonly_rc}, stdout: ${readonly_out}"
fi
if [[ "$(cat "$READONLY_TARGET")" == "original" && -L "$READONLY_SETTINGS" ]]; then
    pass "the link target is untouched and the link stays"
else
    fail "the link target is untouched and the link stays" "$(cat "$READONLY_TARGET")"
fi
rm -f -- "$READONLY_SETTINGS"

READONLY_TEMPLATE="${TMPDIR_TEST}/readonly-template.md"
printf 'PR {{PR_NUMBER}}\n' > "$READONLY_TEMPLATE"
rendered="$(psm_render_readonly_review "$READONLY_TEMPLATE" PR_NUMBER=7)"
if [[ "$rendered" == *"PR 7"* && "$rendered" == *"no shell"* && "$rendered" == *".psm/pr.diff"* ]]; then
    pass "the read-only prompt is rendered and names the diff file and the missing shell"
else
    fail "the read-only prompt is rendered and names the diff file and the missing shell" "$rendered"
fi

echo ""
echo "=== review guard: consent refuses the SKILL.md steps ==="

if ( unset OMC_PSM_REVIEW_SANDBOX OMC_PSM_PR_CONSENT; psm_review_skill_guard 4 ) >/dev/null 2>&1; then
    pass "the guard passes with both switches unset"
else
    fail "the guard passes with both switches unset" "refused"
fi
guard_rc=0
guard_out="$( (export OMC_PSM_PR_CONSENT=1; unset OMC_PSM_REVIEW_SANDBOX; psm_review_skill_guard 7) 2>&1 )" || guard_rc=$?
if [[ "$guard_rc" == 4 && "$guard_out" == *OMC_PSM_PR_CONSENT* ]]; then
    pass "the guard refuses with exit 4 and names OMC_PSM_PR_CONSENT when consent is on"
else
    fail "the guard refuses with exit 4 and names OMC_PSM_PR_CONSENT when consent is on" "rc ${guard_rc}: ${guard_out}"
fi

echo ""
echo "=== review reset: a clean worktree and its branch go; a dirty one stays with its branch ==="

# git identity and no global config, so the commits do not depend on this machine.
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
export GIT_AUTHOR_NAME=test GIT_AUTHOR_EMAIL=test@example.com GIT_COMMITTER_NAME=test GIT_COMMITTER_EMAIL=test@example.com

# Builds origin with main and the PR head refs/pull/7/head, and a clone of it at <case>/local.
make_reset_repo() {
    local case_dir="$1"
    local origin="${case_dir}/origin.git"
    local seed="${case_dir}/seed"

    git init -q --bare -b main "$origin"
    git init -q -b main "$seed"
    echo '{"name":"demo"}' > "${seed}/package.json"
    git -C "$seed" add package.json
    git -C "$seed" commit -q -m base
    git -C "$seed" push -q "$origin" main
    git -C "$seed" checkout -q -b pr
    echo one > "${seed}/pr.txt"
    git -C "$seed" add pr.txt
    git -C "$seed" commit -q -m pr
    git -C "$seed" push -q "$origin" HEAD:refs/pull/7/head
    git clone -q "$origin" "${case_dir}/local"
}

# Rewrites the PR head the way a force-push does: the amended commit replaces the old one on refs/pull/7/head.
force_push_pr_head() {
    local case_dir="$1"
    local seed="${case_dir}/seed"

    echo two > "${seed}/pr.txt"
    git -C "$seed" add pr.txt
    git -C "$seed" commit -q --amend -m 'pr, rewritten'
    git -C "$seed" push -q -f "${case_dir}/origin.git" HEAD:refs/pull/7/head
}

# Creates the review worktree of PR 7 under the alias <alias> in the temp HOME and prints its path.
make_reset_worktree() {
    local case_dir="$1" alias="$2"

    psm_create_pr_worktree "${case_dir}/local" "$alias" 7 pr "" 1 >/dev/null 2>&1
    echo "${HOME}/.psm/worktrees/${alias}/pr-7"
}

# Prints yes when the path exists (a link counts), no otherwise.
exists_path() {
    if [[ -e "$1" || -L "$1" ]]; then echo yes; else echo no; fi
}

# Prints yes when the repository at $1 has the local branch $2, no otherwise.
has_branch() {
    if git -C "$1" show-ref --verify --quiet "refs/heads/$2"; then echo yes; else echo no; fi
}

# check_eq <name> <expected> <actual>
check_eq() {
    if [[ "$2" == "$3" ]]; then
        pass "$1"
    else
        fail "$1" "expected: $2, got: $3"
    fi
}

# The worktree of PSM is created under the temp HOME, so the projects file the worktree root comes from must exist.
psm_init >/dev/null

case_dir="${TMPDIR_TEST}/reset-clean"
mkdir -p "$case_dir"
make_reset_repo "$case_dir"
wt="$(make_reset_worktree "$case_dir" clean)"
expect_rc "the clean review worktree is created" 0 test -d "$wt"
reset_rc=0
reset_out="$(psm_reset_review_worktree "${case_dir}/local" "$wt" 7 2>/dev/null)" || reset_rc=$?
check_eq "reset of a clean worktree succeeds" "0" "$reset_rc"
check_eq "reset removes a clean worktree" "no" "$(exists_path "$wt")"
check_eq "reset removes the review branch of a clean worktree" "no" "$(has_branch "${case_dir}/local" psm-pr-7-review)"

case_dir="${TMPDIR_TEST}/reset-dirty"
mkdir -p "$case_dir"
make_reset_repo "$case_dir"
wt="$(make_reset_worktree "$case_dir" dirty)"
echo 'work of the user' > "${wt}/user-notes.txt"
reset_rc=0
reset_out="$(psm_reset_review_worktree "${case_dir}/local" "$wt" 7 2>/dev/null)" || reset_rc=$?
check_eq "reset of a dirty worktree is refused with 1" "1" "$reset_rc"
check_eq "reset of a dirty worktree reports dirty" "dirty|${wt}" "$reset_out"
check_eq "the dirty worktree stays" "yes" "$(exists_path "$wt")"
check_eq "the user's file in the dirty worktree stays" "yes" "$(exists_path "${wt}/user-notes.txt")"
check_eq "the review branch of a dirty worktree stays" "yes" "$(has_branch "${case_dir}/local" psm-pr-7-review)"

case_dir="${TMPDIR_TEST}/reset-forced"
mkdir -p "$case_dir"
make_reset_repo "$case_dir"
wt="$(make_reset_worktree "$case_dir" forced)"
force_push_pr_head "$case_dir"
fetch_rc=0
git -C "${case_dir}/local" fetch -q origin "pull/7/head:psm-pr-7-review" >/dev/null 2>&1 || fetch_rc=$?
if [[ "$fetch_rc" != 0 ]]; then
    pass "before the reset, the moved PR head is not fetched over the review branch"
else
    fail "before the reset, the moved PR head is not fetched over the review branch" "fetch succeeded"
fi
reset_rc=0
reset_out="$(psm_reset_review_worktree "${case_dir}/local" "$wt" 7 2>/dev/null)" || reset_rc=$?
check_eq "reset after a force-push succeeds" "0" "$reset_rc"
fetch_rc=0
git -C "${case_dir}/local" fetch -q origin "pull/7/head:psm-pr-7-review" >/dev/null 2>&1 || fetch_rc=$?
check_eq "after the reset, the force-pushed PR head is fetched" "0" "$fetch_rc"
check_eq "after the reset, the review branch holds the new head" "$(git -C "${case_dir}/seed" rev-parse HEAD)" "$(git -C "${case_dir}/local" rev-parse psm-pr-7-review)"

echo "Results: ${PASS} passed, ${FAIL} failed, ${SKIP} skipped"
[[ $FAIL -eq 0 ]]
