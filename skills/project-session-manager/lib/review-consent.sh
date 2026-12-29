#!/usr/bin/env bash
# PSM consent record for a foreign pull request (OMC_PSM_PR_CONSENT=1). A consent says that someone agreed to review one
# exact commit of one pull request by one author. Each consent is one jq line in ~/.psm/review-consents.jsonl:
# repo, pr, sha, login and at (UTC). A consent holds only for the repo, PR, commit and author it names. A damaged line,
# an unreadable file or a symlink counts as no consent. Requires psm_with_lock from session.sh.

PSM_CONSENT_FILE="${HOME}/.psm/review-consents.jsonl"

# Whether the consent gate is switched on: only OMC_PSM_PR_CONSENT=1 counts.
# Usage: psm_consent_enabled
psm_consent_enabled() { [[ "${OMC_PSM_PR_CONSENT:-}" == "1" ]]; }

# Format of a consent: owner/name, a PR number above zero, a full 40-character lowercase SHA and a GitHub login: letters, digits, hyphens and underscores (Enterprise Managed Users: octo-user_acme), starting with a letter or digit; bot logins end in [bot].
# Usage: _psm_consent_args_valid <repo> <pr_number> <sha> <login>
_psm_consent_args_valid() {
    local repo="$1" pr="$2" sha="$3" login="$4"
    local re_repo='^[A-Za-z0-9][A-Za-z0-9-]*/\.?[A-Za-z0-9_][A-Za-z0-9_.-]*$'
    local re_pr='^[1-9][0-9]*$'
    local re_sha='^[0-9a-f]{40}$'
    local re_login='^[A-Za-z0-9][A-Za-z0-9_-]*(\[bot\])?$'
    [[ "$repo" =~ $re_repo && "$pr" =~ $re_pr && "$sha" =~ $re_sha && "$login" =~ $re_login ]]
}

# Records one consent. Refuses a malformed argument and a consent file that is a symlink.
# Usage: psm_record_consent <owner/name> <pr_number> <sha> <login>
psm_record_consent() {
    local repo="${1:-}" pr="${2:-}" sha="${3:-}" login="${4:-}"
    if ! _psm_consent_args_valid "$repo" "$pr" "$sha" "$login"; then
        echo "error|Invalid consent: need owner/name, a PR number, a full lowercase commit SHA and a login" >&2
        return 1
    fi
    psm_with_lock _psm_record_consent_impl "$repo" "$pr" "$sha" "$login"
}

# Internal: Append the consent line (must be called via psm_with_lock)
_psm_record_consent_impl() {
    local repo="$1" pr="$2" sha="$3" login="$4" at
    if [[ -L "$PSM_CONSENT_FILE" ]]; then
        echo "error|Consent file is a symlink, refusing to write: ${PSM_CONSENT_FILE}" >&2
        return 1
    fi
    at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    umask 077
    jq -cn --arg repo "$repo" --argjson pr "$pr" --arg sha "$sha" --arg login "$login" --arg at "$at" \
        '{repo: $repo, pr: $pr, sha: $sha, login: $login, at: $at}' >> "$PSM_CONSENT_FILE" || return 1
    chmod 600 -- "$PSM_CONSENT_FILE"
}

# Whether a consent matches exactly: repo, PR number, commit SHA and author login. Damaged lines are skipped.
# A missing, unreadable or symlinked consent file, and malformed arguments, give no consent.
# Usage: psm_has_consent <owner/name> <pr_number> <sha> <login>
psm_has_consent() {
    local repo="${1:-}" pr="${2:-}" sha="${3:-}" login="${4:-}"
    _psm_consent_args_valid "$repo" "$pr" "$sha" "$login" || return 1
    [[ ! -L "$PSM_CONSENT_FILE" && -f "$PSM_CONSENT_FILE" && -r "$PSM_CONSENT_FILE" ]] || return 1
    jq -e -n -R --arg repo "$repo" --argjson pr "$pr" --arg sha "$sha" --arg login "$login" \
        '[inputs | fromjson? | objects | select(.repo == $repo and .pr == $pr and .sha == $sha and .login == $login)] | length > 0' \
        "$PSM_CONSENT_FILE" >/dev/null 2>&1
}
