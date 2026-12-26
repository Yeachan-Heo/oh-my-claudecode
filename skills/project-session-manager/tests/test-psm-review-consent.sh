#!/usr/bin/env bash
# PSM consent record for a foreign pull request (lib/review-consent.sh): a consent matches one exact repo, PR, commit and author;
# bad input, a symlink, an unreadable file and a damaged line never give consent. HOME is a temp dir, so ~/.psm stays untouched.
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
echo "Results: ${PASS} passed, ${FAIL} failed, ${SKIP} skipped"
[[ $FAIL -eq 0 ]]
