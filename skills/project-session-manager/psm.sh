#!/usr/bin/env bash
# Project Session Manager (PSM) - Main Script
# Usage: psm.sh <command> [args...]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# Source library files
source "$SCRIPT_DIR/lib/config.sh"
source "$SCRIPT_DIR/lib/parse.sh"
source "$SCRIPT_DIR/lib/worktree.sh"
source "$SCRIPT_DIR/lib/tmux.sh"
source "$SCRIPT_DIR/lib/session.sh"
source "$SCRIPT_DIR/lib/review-trust.sh"
source "$SCRIPT_DIR/lib/review-consent.sh"

# Source provider files
source "$SCRIPT_DIR/lib/providers/interface.sh"
source "$SCRIPT_DIR/lib/providers/github.sh"
source "$SCRIPT_DIR/lib/providers/jira.sh"

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m' # No Color

# Logging. The message goes through %s, never echo -e: a backslash in a message (a pull request title, for one) is printed as typed.
log_info() { printf '%b[PSM]%b %s\n' "$BLUE" "$NC" "$*"; }
log_success() { printf '%b[PSM]%b %s\n' "$GREEN" "$NC" "$*"; }
log_warn() { printf '%b[PSM]%b %s\n' "$YELLOW" "$NC" "$*"; }
log_error() { printf '%b[PSM]%b %s\n' "$RED" "$NC" "$*" >&2; }

# Text that comes from a pull request (title, author, branch, reason codes) is shown as data: control characters are removed, so a
# title cannot start a line of its own or fake a [PSM] line.
# Usage: psm_pr_text <text>
psm_pr_text() {
    printf '%s' "$1" | LC_ALL=C tr -d '\000-\037\177'
}

# Whether owner/name and a PR number name a pull request that a consent command may print: the repository format of a consent.
# Usage: _psm_pr_target_valid <repo> <pr_number>
_psm_pr_target_valid() {
    local re_repo='^[A-Za-z0-9][A-Za-z0-9-]*/\.?[A-Za-z0-9_][A-Za-z0-9_.-]*$'
    [[ "$1" =~ $re_repo && "$2" =~ ^[1-9][0-9]*$ ]]
}

# The full approve command as the user types it in a terminal. It names psm.sh by its full path and sets the switch on the command
# line, so it runs without a psm command and without the switch in the environment. Callers check the target and the SHA first.
# Usage: psm_approve_command <repo> <pr_number> <sha>
psm_approve_command() {
    printf 'OMC_PSM_PR_CONSENT=1 bash %s approve "%s#%s" --sha "%s"' "$(printf '%q' "$SCRIPT_DIR/psm.sh")" "$1" "$2" "$3"
}

# Login of a pull request author from the REST pull: the source that review and approve both use. A bot shows there as
# dependabot[bot]; gh pr view shows app/dependabot, which no consent matches.
# Usage: psm_pull_login <repo> <pr_number>
psm_pull_login() {
    gh api "repos/${1}/pulls/${2}" --jq '.user.login // empty' 2>/dev/null
}

# Validate a worktree-creation result string against the expected protocol schema.
# Fails closed on any contamination so a malformed result never becomes a wrong/empty cwd.
# Usage: psm_validate_worktree_result <raw_result> <schema>   (schema: pr|branched)
psm_validate_worktree_result() {
    local raw="$1"
    local schema="$2"
    # Only 'pr' and 'branched' schemas are supported
    if [[ "$schema" != "pr" && "$schema" != "branched" ]]; then
        log_error "Malformed worktree result: unknown schema"
        return 1
    fi
    # Reject empty result
    if [[ -z "$raw" ]]; then
        log_error "Malformed worktree result: empty result"
        return 1
    fi
    # Reject embedded newline (prepended OR appended noise -> more than one logical line)
    if [[ "$raw" == *$'\n'* ]]; then
        log_error "Malformed worktree result: unexpected multiline output"
        return 1
    fi
    # Split on '|' WITHOUT dropping trailing empty fields ('read -a' would drop them,
    # which would let a stray trailing delimiter smuggle in an extra field).
    local -a fields=()
    local remainder="$raw"
    while true; do
        fields+=("${remainder%%|*}")
        [[ "$remainder" == *"|"* ]] || break
        remainder="${remainder#*|}"
    done
    local result_status="${fields[0]}"
    local count="${#fields[@]}"
    local result_path="${fields[1]:-}"
    local branch="${fields[2]:-}"
    case "$result_status" in
        created|exists)
            # Required fields must be present and not whitespace-only, or the caller
            # could launch tmux in an empty/unusable working directory.
            case "$schema" in
                pr)
                    if [[ "$count" -ne 2 ]] || [[ "$result_path" =~ ^[[:space:]]*$ ]]; then
                        log_error "Malformed worktree result: invalid $result_status record"
                        return 1
                    fi
                    ;;
                branched)
                    if [[ "$count" -ne 3 ]] || [[ "$result_path" =~ ^[[:space:]]*$ ]] || [[ "$branch" =~ ^[[:space:]]*$ ]]; then
                        log_error "Malformed worktree result: invalid $result_status record"
                        return 1
                    fi
                    ;;
            esac
            ;;
        error)
            # error|message : exactly 2 fields, message is an opaque diagnostic (not a path)
            if [[ "$count" -ne 2 ]] || [[ "${fields[1]:-}" =~ ^[[:space:]]*$ ]]; then
                log_error "Malformed worktree result: invalid error record"
                return 1
            fi
            ;;
        *)
            log_error "Malformed worktree result: invalid status"
            return 1
            ;;
    esac
    return 0
}


# Check dependencies
check_dependencies() {
    local missing=()

    if ! command -v git &> /dev/null; then
        missing+=("git")
    fi

    if ! command -v jq &> /dev/null; then
        missing+=("jq")
    fi

    # Note: gh and jira are checked per-operation, not globally
    # This allows users without gh to still use Jira, and vice versa

    if [[ ${#missing[@]} -gt 0 ]]; then
        log_error "Missing required dependencies: ${missing[*]}"
        log_info "Install with:"
        log_info "  Ubuntu/Debian: sudo apt install git jq"
        log_info "  macOS: brew install git jq"
        exit 1
    fi

    # tmux is optional but warn if missing
    if ! command -v tmux &> /dev/null; then
        log_warn "tmux not found. Sessions will be created without tmux."
    fi
}

# Print usage
usage() {
    cat << 'EOF'
Project Session Manager (PSM) - Isolated dev environments

Usage: psm <command> [args...]

Commands:
  review <ref>           Create PR review session
  fix <ref>              Create issue fix session
  feature <proj> <name>  Create feature development session
  list [project]         List active sessions
  attach <session>       Attach to existing session
  kill <session>         Kill and cleanup session
  cleanup [--force]      Clean merged PRs and closed issues
  status                 Show current session info
  approve <ref> --sha <sha>  Record consent to review one commit of a foreign PR (OMC_PSM_PR_CONSENT=1)

Reference formats:
  omc#123               Project alias + number
  owner/repo#123        Full GitHub reference
  https://...           GitHub URL
  #123                  Number only (uses current repo)

Examples:
  psm review omc#123
  psm fix Yeachan-Heo/oh-my-claudecode#42
  psm feature omc add-webhooks
  psm list
  psm attach omc:pr-123
  psm kill omc:pr-123
  psm cleanup
EOF
}

# Authority-surface precheck of a PR: prints the JSON assessment and exits 3 for manual_required, 2 when it cannot run.
# A repository or plugin layout has scripts/pr-safety-precheck.mjs beside the skill. A standalone install has no scripts/ next to it,
# so the installed omc command runs the same check with the same arguments and exit codes.
psm_pr_precheck() {
    local repo="$1"
    local pr_number="$2"
    local script="$SCRIPT_DIR/../../scripts/pr-safety-precheck.mjs"
    if [[ -f "$script" ]]; then
        node "$script" "$pr_number" --repo "$repo" --json
    elif command -v omc >/dev/null 2>&1; then
        omc pr-precheck "$pr_number" --repo "$repo" --json
    else
        log_error "PR precheck needs scripts/pr-safety-precheck.mjs next to the skill or the omc command on PATH; neither was found."
        return 2
    fi
}

# Prints the JSON assessment of psm_pr_precheck as the lines a person reads: the decision, the head SHA and the reason codes.
psm_render_precheck() {
    jq -r 'def clean: gsub("[[:cntrl:]]"; ""); "Decision: \(.decision | clean)", "Head SHA: \(.head_sha | clean)", (.reason_codes[]? | "- \(clean)")' <<< "$1"
}

# Consent mode: a review worktree that already exists is kept only when its registered session has the same review access and head
# SHA. Otherwise the worktree, its review branch, the tmux session and the registry record go, and the review is created again.
# A worktree with no registered session is refused: its owner is unknown, so the user removes it by hand.
# Usage: psm_consent_prepare_worktree <local_repo> <alias> <pr_number> <review_access> <head_sha>
# Returns 1 when the review must stop (a dirty worktree is kept), 0 otherwise.
psm_consent_prepare_worktree() {
    local local_repo="$1" alias="$2" pr_number="$3" access="$4" head_sha="$5"
    local session_id="${alias}:pr-${pr_number}"
    local worktree_path session_json registered_access registered_sha registered_tmux worktree_root
    worktree_root="$(psm_get_worktree_root)" || return 1
    worktree_path="${worktree_root}/${alias}/pr-${pr_number}"
    session_json=$(psm_get_session "$session_id")

    if [[ -z "$session_json" ]]; then
        if [[ -d "$worktree_path" ]]; then
            log_error "Worktree ${worktree_path} exists with no registered PSM session. Check it, then remove it by hand: git -C ${local_repo} worktree remove ${worktree_path}"
            return 1
        fi
        return 0
    fi

    registered_access=$(jq -r '.metadata.review_access // empty' <<< "$session_json")
    registered_sha=$(jq -r '.metadata.head_sha // empty' <<< "$session_json")
    if [[ "$registered_access" == "$access" && "$registered_sha" == "$head_sha" ]]; then
        return 0
    fi

    registered_tmux=$(jq -r '.tmux // empty' <<< "$session_json")
    psm_consent_check_reset_head "$local_repo" "$worktree_path" "$pr_number" "$registered_sha" || return 1
    if ! psm_reset_review_worktree "$local_repo" "$worktree_path" "$pr_number"; then
        log_error "Review of PR #${pr_number} stopped: its worktree was kept, see above. Its files are untouched."
        return 1
    fi
    if [[ -n "$registered_tmux" ]] && ! psm_kill_tmux_session "$registered_tmux" >/dev/null; then
        log_error "Review of PR #${pr_number} stopped: could not kill tmux session ${registered_tmux}."
        return 1
    fi
    psm_remove_session "$session_id" || return 1
    return 0
}

# Before a review reset deletes the worktree and its branch: both must still be at the head the review registered. A commit made in
# them is the user's work, and git branch -D would delete it. Stops (exit 1) with the state and what to do, and deletes nothing, when
# the worktree or the branch is elsewhere, when a path cannot be read, or when no head SHA is registered. When neither the worktree
# nor the branch is left, nothing can be lost and the reset may go on. The lines it prints are git branch commands that keep each
# head that is not the registered one.
# Usage: psm_consent_check_reset_head <local_repo> <worktree_path> <pr_number> <registered_sha>
psm_consent_check_reset_head() {
    local local_repo="$1" worktree_path="$2" pr_number="$3" registered_sha="$4"
    local branch="psm-pr-${pr_number}-review" wt_head="" tip="" wt_present=0 branch_present=0

    if [[ -e "$worktree_path" || -L "$worktree_path" ]]; then
        wt_present=1
    fi
    if git -C "$local_repo" show-ref --verify --quiet "refs/heads/${branch}"; then
        branch_present=1
    fi
    # Neither the worktree nor the branch is left: nothing can be lost, so the reset may go on.
    if [[ "$wt_present" == 0 && "$branch_present" == 0 ]]; then
        return 0
    fi

    if [[ "$wt_present" == 1 ]]; then
        if [[ -e "$worktree_path/.git" ]]; then
            wt_head=$(git -C "$worktree_path" rev-parse --verify --quiet 'HEAD^{commit}' 2>/dev/null) || wt_head="unreadable"
        else
            wt_head="unreadable"
        fi
    fi
    if [[ "$branch_present" == 1 ]]; then
        tip=$(git -C "$local_repo" rev-parse --verify --quiet "refs/heads/${branch}^{commit}" 2>/dev/null) || tip="unreadable"
    fi

    # Each part still there must be at the registered head: that is the only way to tell the PR head from the user's commits.
    if [[ -n "$registered_sha" ]] \
        && { [[ -z "$wt_head" || "$wt_head" == "$registered_sha" ]]; } \
        && { [[ -z "$tip" || "$tip" == "$registered_sha" ]]; }; then
        return 0
    fi

    log_error "Review of PR #${pr_number} stopped; nothing was removed."
    if [[ -z "$registered_sha" ]]; then
        log_error "No head SHA is registered for this review, so its commits cannot be told apart from the PR head."
    else
        log_error "Registered head: ${registered_sha}"
    fi
    log_error "Review worktree ${worktree_path}: HEAD ${wt_head:-absent}"
    log_error "Branch ${branch} in ${local_repo}: ${tip:-absent}"
    if [[ -n "$registered_sha" && -n "$tip" && "$tip" != "$registered_sha" ]]; then
        log_error "Commits on the branch that are not the registered head: git -C \"${local_repo}\" log --oneline ${registered_sha}..${branch}"
    fi
    local repo_q keep_worktree="psm-keep-pr-${pr_number}-worktree" keep_branch="psm-keep-pr-${pr_number}-review"
    repo_q=$(printf '%q' "$local_repo")
    log_error "To keep the commits, run these lines, then remove the worktree and the branch by hand and run psm review again:"
    if [[ -n "$wt_head" && "$wt_head" != unreadable && "$wt_head" != "$registered_sha" ]]; then
        printf '    git -C %s branch %s %s\n' "$repo_q" "$keep_worktree" "$wt_head" >&2
    fi
    if [[ -n "$tip" && "$tip" != unreadable && "$tip" != "$registered_sha" ]]; then
        printf '    git -C %s branch %s %s\n' "$repo_q" "$keep_branch" "$tip" >&2
    fi
    return 1
}

# Read-only review: the diff of the PR against its base branch, fetched now, is saved as .psm/pr.diff in the review worktree.
# --no-ext-diff and --no-textconv keep a diff driver or a textconv command that the PR names from running.
# The base is fetched from the remote of the repository the PR targets, into refs/psm/pr-<n>-base, so a base that moved is compared as it is now.
# Usage: psm_save_readonly_diff <local_repo> <worktree_path> <base_branch> <remote> <pr_number>
psm_save_readonly_diff() {
    local local_repo="$1" worktree_path="$2" base="$3" remote="$4" pr_number="$5"
    git -C "$local_repo" fetch -q "$remote" "+refs/heads/${base}:refs/psm/pr-${pr_number}-base" >/dev/null 2>&1 || return 1
    psm_write_worktree_file "$worktree_path" .psm/pr.diff \
        git -C "$worktree_path" diff --no-ext-diff --no-textconv "refs/psm/pr-${pr_number}-base...HEAD"
}

# Removes the worktree and the review branch that one review created, when the review stops before it is registered.
# Usage: psm_discard_review_worktree <local_repo> <worktree_path> <pr_number>
psm_discard_review_worktree() {
    local local_repo="$1" worktree_path="$2" pr_number="$3"
    psm_discard_new_worktree "$local_repo" "$worktree_path" >/dev/null 2>&1 || log_error "Could not remove $worktree_path; delete it by hand"
    git -C "$local_repo" branch -D "psm-pr-${pr_number}-review" >/dev/null 2>&1 || true
}

# Command: review
cmd_review() {
    local ref="$1"
    local no_claude="${2:-false}"
    local no_tmux="${3:-false}"

    log_info "Parsing reference: $ref"

    # Parse reference
    local parsed
    parsed=$(psm_parse_ref "$ref")
    if [[ $? -ne 0 ]] || [[ "$parsed" == error* ]]; then
        log_error "Failed to parse reference: $ref"
        return 1
    fi

    IFS='|' read -r type alias repo pr_number local_path base provider provider_ref <<< "$parsed"

    # Provider guard: Jira doesn't have PRs
    if [[ "$provider" == "jira" ]]; then
        log_error "Jira issues cannot be 'reviewed' - Jira has no PR concept."
        log_info "Use 'psm fix $ref' to work on a Jira issue instead."
        log_info "Jira integration supports: fix, feature"
        return 1
    fi

    # Check GitHub CLI availability
    if ! provider_github_available; then
        log_error "GitHub CLI (gh) not found. Install: brew install gh"
        return 1
    fi

    if [[ -z "$repo" ]]; then
        log_error "Could not determine repository"
        return 1
    fi

    log_info "Fetching PR #${pr_number} from ${repo}..."

    # Fetch PR info
    local pr_info
    pr_info=$(provider_call "github" fetch_pr "$pr_number" "$repo") || {
        log_error "Failed to fetch PR #${pr_number}. Check if the PR exists and you have access."
        return 1
    }

    local pr_title=$(echo "$pr_info" | jq -r '.title')
    local pr_author=$(echo "$pr_info" | jq -r '.author.login')
    local head_branch=$(echo "$pr_info" | jq -r '.headRefName')
    local base_branch=$(echo "$pr_info" | jq -r '.baseRefName')
    local pr_url=$(echo "$pr_info" | jq -r '.url')
    local pr_body=$(echo "$pr_info" | jq -r '.body // ""')
    local changed_files=$(echo "$pr_info" | jq -r '.files[]?.path // empty' 2>/dev/null | head -50 || true)

    log_info "PR: #${pr_number} - $(psm_pr_text "$pr_title")"
    log_info "Author: @$(psm_pr_text "$pr_author")"
    log_info "Branch: $(psm_pr_text "$head_branch") -> $(psm_pr_text "$base_branch")"

    local precheck_rc=0

    # Consent (OMC_PSM_PR_CONSENT=1) always runs the precheck; its exit 3 does not stop the review here, the consent decides below.
    local consent_on=0
    if psm_consent_enabled; then consent_on=1; fi

    # Opt-in precheck (OMC_PSM_PR_PRECHECK=1): a PR that changes the authority surface stops here, before any clone or worktree.
    # The head SHA the precheck assessed is kept: the worktree is made only from that commit.
    local precheck_sha=""
    if [[ "$consent_on" == 1 || "${OMC_PSM_PR_PRECHECK:-}" == "1" ]]; then
        local precheck_json
        precheck_json=$(psm_pr_precheck "$repo" "$pr_number") || precheck_rc=$?
        if [[ $precheck_rc -ne 0 && $precheck_rc -ne 3 ]]; then
            log_error "PR precheck could not run (exit ${precheck_rc}); review stopped."
            return 1
        fi
        precheck_sha=$(jq -r '.head_sha // empty' <<< "$precheck_json")
        if [[ -z "$precheck_sha" ]]; then
            log_error "PR precheck returned no head SHA; review stopped."
            return 1
        fi
        psm_render_precheck "$precheck_json"
        if [[ "$consent_on" == 0 ]]; then
            if [[ $precheck_rc -eq 3 && "${OMC_PSM_REVIEW_ACK:-}" == "1" ]]; then
                log_warn "PR #${pr_number} was flagged by the precheck; reviewing anyway (OMC_PSM_REVIEW_ACK=1)"
            elif [[ $precheck_rc -eq 3 ]]; then
                log_error "PR #${pr_number} was flagged by the precheck, see the reason codes above; review stopped. Set OMC_PSM_REVIEW_ACK=1 to review it anyway."
                return 3
            fi
        fi
    fi

    # Execution boundary (OMC_PSM_REVIEW_SANDBOX, default off), decided before any clone or worktree.
    local review_mode="${OMC_PSM_REVIEW_SANDBOX:-off}"
    local review_trust review_escalations review_decision review_status review_backend review_note
    local review_dont_ask=0 review_skip_deps=0 review_boundary review_claude_args
    if [[ "$review_mode" == "off" && "$consent_on" == 0 ]]; then
        review_trust=not-checked
    else
        review_trust=$(psm_review_trust "$repo" "$pr_number" "$pr_info")
    fi
    # Consent: a pull request that is not from a collaborator, or that the precheck flagged, runs only with a consent for this exact
    # commit and author. Without one the review is read-only: no PR code runs at any step (review_access readonly).
    local review_access=not-needed consent_login="" review_approve_cmd=""
    if [[ "$consent_on" == 1 && ("$review_trust" != "collaborator" || $precheck_rc -eq 3) ]]; then
        review_access=readonly
        # The consent is for the login the REST pull names, the one approve records; gh pr view names a bot as app/<name> instead.
        consent_login=$(psm_pull_login "$repo" "$pr_number") || consent_login=""
        if psm_has_consent "$repo" "$pr_number" "$precheck_sha" "$consent_login"; then
            review_access=approved
        fi
    fi
    review_previous_rc=0
    review_previous=""
    # The REST listing is only needed to decide the boundary; with the switch off it is not called.
    if [[ "$review_mode" != "off" ]]; then
        review_previous=$(psm_review_previous_paths "$repo" "$pr_number") || review_previous_rc=$?
    fi
    review_escalations=$(psm_review_escalations "$pr_info" "$precheck_rc" "${review_previous:-}" | sort -u)
    if [[ "$review_previous_rc" -ne 0 ]]; then
        # Renamed files stay unknown without the REST listing: the PR is escalated, not passed as clean.
        review_escalations+=$'\n'files_unverified
    fi
    if [[ "$review_access" == readonly ]]; then
        if [[ "${PSM_SKIP_PERMISSIONS:-0}" == "1" ]]; then
            log_error "PSM_SKIP_PERMISSIONS=1 is refused for a review without consent; review stopped."
            return 4
        fi
        review_backend=readonly
        review_note="read-only review: no consent for commit ${precheck_sha}. Consent is yours to give. After you check the PR, type the command below in your own terminal; the model should not run it."
        if [[ "$precheck_sha" =~ ^[0-9a-f]{40}$ ]] && _psm_pr_target_valid "$repo" "$pr_number"; then
            review_approve_cmd=$(psm_approve_command "$repo" "$pr_number" "$precheck_sha")
        else
            review_note+=" No command is printed: the head SHA or the repository is not in the form approve accepts."
        fi
    else
        review_decision=$(psm_review_decide "$review_mode" "$review_trust" "$review_escalations")
        IFS='|' read -r review_status review_backend review_note <<< "$review_decision"
        if [[ "$review_status" != "ok" ]]; then
            log_error "$review_note"
            return 4
        fi
    fi
    if [[ -n "$review_note" ]]; then
        log_warn "$review_note"
    fi
    if [[ -n "$review_approve_cmd" ]]; then
        printf '    %s\n' "$review_approve_cmd"
    fi
    log_info "Review trust: ${review_trust}; execution boundary: ${review_backend}"
    if [[ "$review_trust" != "collaborator" || -n "$review_escalations" ]]; then
        review_dont_ask=1
    fi
    # A restricted review in a sandboxed backend never gets the host node_modules: PR code must not reach host dependencies.
    # A host review (auto without the probe) runs unsandboxed and keeps the link as before. A read-only review never gets it.
    if [[ "$review_access" == readonly || ("$review_dont_ask" == "1" && "$review_backend" != "host") ]]; then
        review_skip_deps=1
    fi

    # Determine alias if not set
    if [[ -z "$alias" ]]; then
        alias=$(echo "$repo" | tr '/' '-')
    fi

    # Determine the local checkout
    if [[ -z "$local_path" || ! -d "$local_path" ]]; then
        # Clone if needed
        local_path="${HOME}/Workspace/$(basename "$repo")"
        if [[ ! -d "$local_path" ]]; then
            log_info "Cloning repository to $local_path..."
            local clone_url
            clone_url=$(provider_call "github" clone_url "$repo")
            git clone "$clone_url" "$local_path" || {
                log_error "Failed to clone repository"
                return 1
            }
        fi
    fi

    # Consent: an existing review worktree of this PR is kept only for the same access and head SHA; see psm_consent_prepare_worktree.
    if [[ "$consent_on" == 1 ]]; then
        psm_consent_prepare_worktree "$local_path" "$alias" "$pr_number" "$review_access" "$precheck_sha" || return 1
    fi

    # Create worktree
    log_info "Creating worktree..."
    local worktree_result worktree_rc=0
    # With consent the worktree is checked out with LFS smudge skipped, so no smudge filter of the PR tree runs.
    worktree_result=$(
        if [[ "$consent_on" == 1 ]]; then export GIT_LFS_SKIP_SMUDGE=1; fi
        psm_create_pr_worktree "$local_path" "$alias" "$pr_number" "$head_branch" "$precheck_sha" "$review_skip_deps" "$repo"
    ) || worktree_rc=$?
    if [[ "$worktree_rc" -ne 0 && -z "$worktree_result" ]]; then
        return 1
    fi

    local worktree_status
    local worktree_path
    IFS='|' read -r worktree_status worktree_path <<< "$worktree_result"
    if ! psm_validate_worktree_result "$worktree_result" pr; then
        return 1
    fi


    if [[ "$worktree_status" == "exists" ]]; then
        log_warn "Worktree already exists at $worktree_path"
        log_info "Use 'psm attach ${alias}:pr-${pr_number}' to attach"
        return 0
    elif [[ "$worktree_status" == "error" ]]; then
        log_error "Failed to create worktree: $worktree_path"
        return 1
    fi

    log_success "Worktree created at $worktree_path"

    # Where the fixes go. Without a push target the review goes on; psm_set_pr_push_target only reports why.
    if [[ "$review_access" != readonly ]]; then
        psm_set_pr_push_target "$local_path" "$pr_number" "psm-pr-${pr_number}-review" "$pr_info"
    fi

    if [[ "$review_access" == readonly ]]; then
        local base_remote
        base_remote="$(psm_remote_for_repo "$local_path" "$repo")"
        if ! psm_save_readonly_diff "$local_path" "$worktree_path" "$base_branch" "$base_remote" "$pr_number"; then
            log_error "Could not save the PR diff for the read-only review; review stopped."
            psm_discard_review_worktree "$local_path" "$worktree_path" "$pr_number"
            return 1
        fi
        review_claude_args=$(psm_review_readonly_args "$alias" "$pr_number") || {
            log_error "Could not write the read-only review settings; review stopped."
            psm_discard_review_worktree "$local_path" "$worktree_path" "$pr_number"
            return 1
        }
    else
        review_claude_args=$(psm_review_claude_args "$review_backend" "$review_dont_ask" "$alias" "$pr_number")
    fi

    # Render PR review context file into the worktree so Claude starts with full task context
    local context_rel=".psm/review.md"
    local context_rc=0
    local context_render=psm_render_template
    if [[ "$review_access" == readonly ]]; then context_render=psm_render_readonly_review; fi
    psm_write_worktree_file "$worktree_path" "$context_rel" \
            "$context_render" "$SCRIPT_DIR/templates/pr-review.md" \
            "PR_NUMBER=${pr_number}" \
            "PR_TITLE=${pr_title}" \
            "PR_AUTHOR=${pr_author}" \
            "PR_URL=${pr_url}" \
            "HEAD_BRANCH=${head_branch}" \
            "BASE_BRANCH=${base_branch}" \
            "PR_BODY=${pr_body}" \
            "CHANGED_FILES=${changed_files}" \
            || context_rc=$?
    if [[ $context_rc -eq 3 ]]; then
        psm_discard_new_worktree "$local_path" "$worktree_path" >/dev/null || log_error "Could not remove $worktree_path; delete it by hand"
        return 1
    elif [[ $context_rc -ne 0 ]]; then
        log_warn "Failed to render review template; Claude will start without task context"
        context_rel=""
    fi

    # Create tmux session
    local session_id="${alias}:pr-${pr_number}"
    local session_name=$(psm_tmux_name_from_id "$session_id")
    local review_started=0
    local claude_attempted=0

    if [[ "$no_tmux" != "true" ]]; then
        log_info "Creating tmux session..."
        local tmux_result
        # The function returns 1 on error or an existing session; the status is read from its output below, so set -e must not end the review here.
        tmux_result=$(psm_create_tmux_session "$session_name" "$worktree_path") || true

        local tmux_status
        IFS='|' read -r tmux_status _ <<< "$tmux_result"

        if [[ "$tmux_status" == "error" ]]; then
            session_name=""
            log_warn "Could not create tmux session. Continuing without tmux."
        elif [[ "$tmux_status" == "exists" ]]; then
            log_warn "Tmux session already exists"
        else
            log_success "Tmux session created: $session_name"

            # Launch Claude Code with review context so it starts on the PR task
            if [[ "$no_claude" != "true" ]]; then
                log_info "Launching Claude Code..."
                local launch_result launch_status launch_session launch_prompt
                claude_attempted=1
                launch_result=$(psm_launch_claude "$session_name" "$context_rel" "$review_claude_args") || log_warn "Review prompt not sent; the session is kept. Attach with: tmux attach -t $session_name"
                IFS='|' read -r launch_status launch_session launch_prompt <<< "$launch_result"
                # Without a context file nothing waits for Claude's prompt, so the start is not confirmed.
                if [[ "$launch_status" == "launched" && "$launch_prompt" != "prompt-timeout" && -n "$context_rel" ]]; then
                    review_started=1
                else
                    log_warn "Claude's prompt was not confirmed for PR #${pr_number}"
                fi
            fi
        fi
    fi

    # The read-only settings reach only the claude this review starts; one started by hand in the worktree has no restriction.
    if [[ "$review_access" == readonly && "$claude_attempted" -ne 1 ]]; then
        log_warn "Claude was not started with the read-only settings; a claude you start by hand in this worktree is not restricted."
    fi

    # A sandboxed backend whose Claude start is not confirmed is recorded as none with that note: the sandbox may still run.
    if [[ "$review_backend" == "cc-sandbox" || "$review_backend" == "container" ]] && [[ "$review_started" -ne 1 ]]; then
        review_backend=none
        review_note="${review_note:+${review_note}; }sandbox not confirmed"
        log_warn "$review_note"
    fi
    # Session record in the worktree: where the PR code runs and why (executionBoundary). Not written with the switch off.
    # The worktree holds PR code, so a record that cannot be written only warns: the session is still registered for psm kill.
    if [[ "$review_mode" != "off" ]]; then
        review_boundary=$(psm_review_boundary_json "$review_mode" "$review_trust" "$review_backend" "$review_note" "$review_escalations")
        psm_write_session_metadata "$worktree_path" "$(jq -n --arg id "${alias}:pr-${pr_number}" --argjson boundary "$review_boundary" '{id: $id, type: "review", executionBoundary: $boundary}')" || log_warn "Could not write the session record for PR #${pr_number}"
    fi

    # Create session metadata
    local metadata
    metadata=$(jq -n \
      --argjson pr_number "$pr_number" \
      --arg pr_title "$pr_title" \
      --arg pr_author "$pr_author" \
      --arg pr_url "$pr_url" \
      '{pr_number: $pr_number, pr_title: $pr_title, pr_author: $pr_author, pr_url: $pr_url}')
    # Consent: the access and the commit the review was made for; psm_consent_prepare_worktree compares them on the next review.
    if [[ "$consent_on" == 1 ]]; then
        metadata=$(jq -c --arg access "$review_access" --arg sha "$precheck_sha" '. + {review_access: $access, head_sha: $sha}' <<< "$metadata")
    fi

    # Add to registry
    psm_add_session "$session_id" "review" "$alias" "pr-${pr_number}" "$head_branch" "$base_branch" "$session_name" "$worktree_path" "$local_path" "$metadata" "github" "${repo}#${pr_number}"

    # Output summary
    echo ""
    log_success "Session ready!"
    echo ""
    echo "  ID:       $session_id"
    echo "  Type:     review"
    if [[ "$consent_on" == 1 ]]; then echo "  Access:   ${review_access}"; fi
    printf '  PR:       #%s - %s\n' "$pr_number" "$(psm_pr_text "$pr_title")"
    echo "  Worktree: $worktree_path"
    echo "  Tmux:     ${session_name:-none}"
    echo ""
    echo "Commands:"
    if [[ -n "$session_name" ]]; then
        echo "  Attach:   tmux attach -t $session_name"
    fi
    echo "  Kill:     psm kill $session_id"
    echo "  Cleanup:  psm cleanup"
    echo ""
}

# Command: approve
# Records that someone agreed to review one commit of a foreign pull request: psm approve <ref> --sha <full sha>.
# The current head and the author come from the pull request; a head that is not the given SHA is refused.
# On a terminal the approval is confirmed with y/N first. Without consent switched on (OMC_PSM_PR_CONSENT=1) it is refused.
cmd_approve() {
    if ! psm_consent_enabled; then
        log_error "psm approve needs OMC_PSM_PR_CONSENT=1; consent is off."
        return 1
    fi

    local ref="" sha=""
    while [[ $# -gt 0 ]]; do
        case "$1" in
            --sha)
                if [[ $# -lt 2 ]]; then
                    log_error "--sha needs the full commit SHA"
                    return 1
                fi
                sha="$2"
                shift 2
                ;;
            -*)
                log_error "Unknown option for approve: $1"
                return 1
                ;;
            *)
                if [[ -n "$ref" ]]; then
                    log_error "approve takes one reference"
                    return 1
                fi
                ref="$1"
                shift
                ;;
        esac
    done
    if [[ -z "$ref" || -z "$sha" ]]; then
        log_error "Usage: psm approve <ref> --sha <full sha>"
        return 1
    fi
    if [[ ! "$sha" =~ ^[0-9a-f]{40}$ ]]; then
        log_error "--sha needs the full 40-character lowercase commit SHA"
        return 1
    fi

    local parsed type alias repo pr_number local_path base provider provider_ref
    parsed=$(psm_parse_ref "$ref") || parsed="error"
    if [[ "$parsed" == error* ]]; then
        log_error "approve needs a pull request reference: owner/repo#N, alias#N or a GitHub pull request URL. Nothing was recorded."
        return 1
    fi
    IFS='|' read -r type alias repo pr_number local_path base provider provider_ref <<< "$parsed"
    # Only a GitHub pull request can get consent. The messages print no reference text: the repository and the number are printed
    # only after _psm_pr_target_valid passes, and they are the only reference values that ever reach a command.
    if [[ "$provider" != "github" ]]; then
        log_error "approve needs a GitHub pull request; this reference is not on GitHub. Nothing was recorded."
        return 1
    fi
    if [[ "$type" != "pr" && "$type" != "ref" ]]; then
        log_error "approve needs a pull request; this is an ${type}, which cannot get consent. Nothing was recorded."
        return 1
    fi
    if ! _psm_pr_target_valid "$repo" "$pr_number"; then
        log_error "approve needs a pull request reference with a repository (owner/repo#N, alias#N or a GitHub pull request URL). Nothing was recorded."
        return 1
    fi

    # The answer is read from the terminal on stdin, so a pipe or a closed input records nothing. This checks only that stdin is a
    # terminal; it does not stop a model that can open one.
    # The command the user types is printed on its own line, indented, so it can be copied as it is.
    if [[ ! -t 0 ]]; then
        log_error "psm approve needs an interactive terminal; nothing was recorded. Type this command yourself in your own terminal:"
        printf '    %s\n' "$(psm_approve_command "$repo" "$pr_number" "$sha")" >&2
        return 1
    fi

    if ! provider_github_available; then
        log_error "GitHub CLI (gh) not found. Install: brew install gh"
        return 1
    fi
    local pull head_sha login
    pull=$(gh api "repos/${repo}/pulls/${pr_number}") || {
        log_error "Failed to read PR #${pr_number} from ${repo}."
        return 1
    }
    head_sha=$(jq -r '.head.sha // empty' <<< "$pull")
    login=$(jq -r '.user.login // empty' <<< "$pull")
    if [[ "$head_sha" != "$sha" ]]; then
        log_error "PR #${pr_number} head is now ${head_sha:-unknown}, not ${sha}; approval refused. Run psm review again to see the current head."
        return 1
    fi
    if [[ -z "$login" ]]; then
        log_error "PR #${pr_number} has no author login; approval refused."
        return 1
    fi

    local answer=""
    read -r -p "Approve the review of ${repo}#${pr_number} at ${sha} by @$(psm_pr_text "$login")? [y/N] " answer || answer=""
    if [[ ! "$answer" =~ ^[Yy]$ ]]; then
        log_info "Not approved; nothing was recorded."
        return 1
    fi

    psm_record_consent "$repo" "$pr_number" "$sha" "$login" || return 1
    local record
    record=$(jq -Rc --arg repo "$repo" --argjson pr "$pr_number" --arg sha "$sha" --arg login "$login" \
        'fromjson? | objects | select(.repo == $repo and .pr == $pr and .sha == $sha and .login == $login)' "$PSM_CONSENT_FILE" | tail -n 1)
    log_success "Consent recorded: review of ${repo}#${pr_number} at ${sha} by @${login}"
    echo "$record"
}

# Command: fix
cmd_fix() {
    local ref="$1"
    local no_claude="${2:-false}"

    log_info "Parsing reference: $ref"

    local parsed
    parsed=$(psm_parse_ref "$ref")
    if [[ $? -ne 0 ]] || [[ "$parsed" == error* ]]; then
        log_error "Failed to parse reference: $ref"
        return 1
    fi

    IFS='|' read -r type alias repo issue_number local_path base provider provider_ref <<< "$parsed"

    # Check provider CLI availability
    if [[ "$provider" == "jira" ]]; then
        if ! provider_jira_available; then
            log_error "Jira CLI not found. Install: brew install ankitpokhrel/jira-cli/jira-cli"
            return 1
        fi
    else
        if ! provider_github_available; then
            log_error "GitHub CLI (gh) not found. Install: brew install gh"
            return 1
        fi
    fi

    if [[ -z "$repo" && "$provider" != "jira" ]]; then
        log_error "Could not determine repository"
        return 1
    fi

    log_info "Fetching issue #${issue_number}..."

    # Fetch issue info
    local issue_info
    local issue_body="" issue_labels=""
    if [[ "$provider" == "jira" ]]; then
        issue_info=$(provider_call "jira" fetch_issue "$provider_ref") || {
            log_error "Failed to fetch Jira issue ${provider_ref}"
            return 1
        }
        local issue_title=$(echo "$issue_info" | jq -r '.fields.summary')
        local issue_url=$(echo "$issue_info" | jq -r '.self // empty')
        issue_body=$(echo "$issue_info" | jq -r '.fields.description // ""')
    else
        issue_info=$(provider_call "github" fetch_issue "$issue_number" "$repo") || {
            log_error "Failed to fetch issue #${issue_number}"
            return 1
        }
        local issue_title=$(echo "$issue_info" | jq -r '.title')
        local issue_url=$(echo "$issue_info" | jq -r '.url')
        issue_body=$(echo "$issue_info" | jq -r '.body // ""')
        issue_labels=$(echo "$issue_info" | jq -r '[.labels[].name] | join(", ")' 2>/dev/null || true)
    fi
    local slug=$(psm_slugify "$issue_title" 20)

    log_info "Issue: #${issue_number} - ${issue_title}"

    # Determine alias
    if [[ -z "$alias" ]]; then
        alias=$(echo "$repo" | tr '/' '-')
    fi

    # Determine the local checkout
    if [[ -z "$local_path" || ! -d "$local_path" ]]; then
        local_path="${HOME}/Workspace/$(basename "${repo:-$alias}")"
        if [[ ! -d "$local_path" ]]; then
            log_info "Cloning repository..."
            local clone_url
            if [[ "$provider" == "jira" ]]; then
                clone_url=$(provider_call "jira" clone_url "$alias") || {
                    log_error "Failed to get clone URL for '$alias'. Configure 'repo' or 'clone_url' in projects.json"
                    return 1
                }
            else
                clone_url=$(provider_call "github" clone_url "$repo")
            fi
            git clone "$clone_url" "$local_path" || return 1
        fi
    fi

    # Create worktree
    log_info "Creating worktree and branch..."
    local worktree_result worktree_rc=0
    worktree_result=$(psm_create_issue_worktree "$local_path" "$alias" "$issue_number" "$slug" "$base") || worktree_rc=$?
    if [[ "$worktree_rc" -ne 0 && -z "$worktree_result" ]]; then
        return 1
    fi

    local worktree_status worktree_path branch_name
    IFS='|' read -r worktree_status worktree_path branch_name <<< "$worktree_result"
    if ! psm_validate_worktree_result "$worktree_result" branched; then
        return 1
    fi


    if [[ "$worktree_status" == "exists" ]]; then
        log_warn "Worktree already exists at $worktree_path"
        return 0
    elif [[ "$worktree_status" == "error" ]]; then
        log_error "Failed to create worktree: $worktree_path"
        return 1
    fi

    log_success "Worktree created at $worktree_path"
    # The base that psm_create_issue_worktree recorded: the source the branch started from. A branch that already existed has none.
    base=$(git -C "$local_path" config --get "branch.${branch_name}.psmBase" || printf '%s' "${base:-main}")
    log_info "Branch: $branch_name"

    # Render issue fix context file into the worktree so Claude starts with full task context
    local fix_context_rel=".psm/fix.md"
    local context_rc=0
    psm_write_worktree_file "$worktree_path" "$fix_context_rel" \
            psm_render_template "$SCRIPT_DIR/templates/issue-fix.md" \
            "ISSUE_NUMBER=${issue_number}" \
            "ISSUE_TITLE=${issue_title}" \
            "ISSUE_URL=${issue_url}" \
            "ISSUE_LABELS=${issue_labels}" \
            "ISSUE_BODY=${issue_body}" \
            "BRANCH_NAME=${branch_name}" \
            || context_rc=$?
    if [[ $context_rc -eq 3 ]]; then
        psm_discard_new_worktree "$local_path" "$worktree_path" >/dev/null || log_error "Could not remove $worktree_path; delete it by hand"
        return 1
    elif [[ $context_rc -ne 0 ]]; then
        log_warn "Failed to render issue fix template; Claude will start without task context"
        fix_context_rel=""
    fi

    # Create tmux session
    local session_id="${alias}:issue-${issue_number}"
    local session_name=$(psm_tmux_name_from_id "$session_id")

    log_info "Creating tmux session..."
    psm_create_tmux_session "$session_name" "$worktree_path"

    if [[ "$no_claude" != "true" ]]; then
        psm_launch_claude "$session_name" "$fix_context_rel" || log_warn "Fix prompt not sent; the session is kept. Attach with: tmux attach -t $session_name"
    fi

    # Create metadata
    local metadata
    metadata=$(jq -n \
      --argjson issue_number "$issue_number" \
      --arg issue_title "$issue_title" \
      --arg issue_url "$issue_url" \
      '{issue_number: $issue_number, issue_title: $issue_title, issue_url: $issue_url}')

    psm_add_session "$session_id" "fix" "$alias" "issue-${issue_number}" "$branch_name" "$base" "$session_name" "$worktree_path" "$local_path" "$metadata" "$provider" "$provider_ref"

    echo ""
    log_success "Session ready!"
    echo ""
    echo "  ID:       $session_id"
    echo "  Type:     fix"
    echo "  Issue:    #${issue_number} - ${issue_title}"
    echo "  Branch:   $branch_name"
    echo "  Worktree: $worktree_path"
    echo "  Tmux:     $session_name"
    echo ""
}

# Command: feature
cmd_feature() {
    local project="$1"
    local feature_name="$2"

    log_info "Creating feature session for: $feature_name"

    # Resolve project
    local project_info
    project_info=$(psm_get_project "$project")
    if [[ $? -ne 0 ]]; then
        log_error "Unknown project: $project"
        return 1
    fi

    IFS='|' read -r repo local_path base <<< "$project_info"

    if [[ ! -d "$local_path" ]]; then
        log_error "Local path not found: $local_path"
        return 1
    fi

    # Create worktree
    log_info "Creating worktree and branch..."
    local worktree_result worktree_rc=0
    worktree_result=$(psm_create_feature_worktree "$local_path" "$project" "$feature_name" "$base") || worktree_rc=$?
    if [[ "$worktree_rc" -ne 0 && -z "$worktree_result" ]]; then
        return 1
    fi

    local worktree_status worktree_path branch_name
    IFS='|' read -r worktree_status worktree_path branch_name <<< "$worktree_result"
    if ! psm_validate_worktree_result "$worktree_result" branched; then
        return 1
    fi

    if [[ "$worktree_status" == "exists" ]]; then
        log_warn "Worktree already exists at $worktree_path"
        return 0
    elif [[ "$worktree_status" == "error" ]]; then
        log_error "Failed to create worktree: $worktree_path"
        return 1
    fi

    log_success "Worktree created at $worktree_path"
    # The base that psm_create_feature_worktree recorded: the source the branch started from. A branch that already existed has none.
    base=$(git -C "$local_path" config --get "branch.${branch_name}.psmBase" || printf '%s' "${base:-main}")

    local safe_name=$(psm_sanitize "$feature_name")
    local session_id="${project}:feat-${safe_name}"
    local session_name=$(psm_tmux_name_from_id "$session_id")

    psm_create_tmux_session "$session_name" "$worktree_path"
    local feature_prompt="Implement feature \"${feature_name}\" for project ${project}. Working branch: ${branch_name}. Build the feature, add tests, and open a PR when ready: gh pr create --title \"feat: ${feature_name}\""
    psm_launch_claude "$session_name" "$feature_prompt" || log_warn "Feature prompt not sent; the session is kept. Attach with: tmux attach -t $session_name"

    psm_add_session "$session_id" "feature" "$project" "feat-${safe_name}" "$branch_name" "$base" "$session_name" "$worktree_path" "$local_path" "{}"

    echo ""
    log_success "Session ready!"
    echo ""
    echo "  ID:       $session_id"
    echo "  Type:     feature"
    echo "  Branch:   $branch_name"
    echo "  Worktree: $worktree_path"
    echo "  Tmux:     $session_name"
    echo ""
}

# Command: list
cmd_list() {
    local project="${1:-}"

    echo ""
    echo "Active PSM Sessions:"
    echo ""
    printf "%-25s | %-8s | %-10s | %s\n" "ID" "Type" "State" "Worktree"
    printf "%-25s-+-%-8s-+-%-10s-+-%s\n" "-------------------------" "--------" "----------" "----------------------------------------"

    psm_list_sessions "$project" | while IFS='|' read -r id type state worktree; do
        # Check if tmux session exists
        local tmux_state="detached"
        if psm_tmux_session_exists "$(psm_tmux_name_from_id "$id")"; then
            tmux_state="$state"
        else
            tmux_state="no-tmux"
        fi

        printf "%-25s | %-8s | %-10s | %s\n" "$id" "$type" "$tmux_state" "$worktree"
    done

    echo ""
}

# Command: attach
cmd_attach() {
    local session_id="$1"
    local session_name=$(psm_tmux_name_from_id "$session_id")

    if ! psm_tmux_session_exists "$session_name"; then
        log_error "Session not found: $session_name"
        log_info "Use 'psm list' to see available sessions"
        return 1
    fi

    echo "Attaching to $session_name..."
    echo "Run: tmux attach -t $session_name"
}

# Command: kill
cmd_kill() {
    local session_id="$1"

    log_info "Killing session: $session_id"

    # Get session info
    local session_json
    session_json=$(psm_get_session "$session_id")
    if [[ -z "$session_json" ]]; then
        log_error "Session not found in registry: $session_id"
        return 1
    fi

    local tmux_name=$(echo "$session_json" | jq -r '.tmux')
    local worktree_path=$(echo "$session_json" | jq -r '.worktree')
    local source_repo=$(echo "$session_json" | jq -r '.source_repo')

    # Remove the worktree first: a dirty one, or one git cannot read, is refused before tmux is touched, and the session
    # stays registered. A worktree directory that is already gone is no reason to keep the tmux session or the record.
    if [[ -d "$worktree_path" ]]; then
        psm_remove_worktree "$source_repo" "$worktree_path" || return 1
        log_info "Removed worktree: $worktree_path"
    else
        log_info "Worktree already gone: $worktree_path"
    fi

    # Kill tmux
    psm_kill_tmux_session "$tmux_name"
    log_info "Killed tmux session: $tmux_name"

    # Remove from registry
    psm_remove_session "$session_id" || return 1
    log_info "Removed from registry"

    log_success "Session killed: $session_id"
}

# Command: cleanup
cmd_cleanup() {
    local force="${1:-false}"

    log_info "Starting cleanup..."

    local cleaned=0

    # Check PR sessions (GitHub only)
    while IFS='|' read -r id pr_number project; do
        if [[ -z "$id" ]]; then continue; fi

        local session_json=$(psm_get_session "$id")
        local provider=$(echo "$session_json" | jq -r '.provider // "github"')

        # Only GitHub has PRs
        if [[ "$provider" != "github" ]]; then continue; fi

        local repo=$(psm_get_project "$project" | cut -d'|' -f1)

        if [[ -n "$repo" && -n "$pr_number" ]]; then
            if provider_github_available && provider_call "github" pr_merged "$pr_number" "$repo"; then
                log_info "PR #${pr_number} is merged - cleaning up $id"
                if cmd_kill "$id"; then
                    cleaned=$((cleaned+1))
                else
                    log_info "Kept $id: kill failed; the worktree was refused (see the message above) or the registry was not updated"
                fi
            fi
        fi
    done < <(psm_get_review_sessions)

    # Check issue sessions (GitHub and Jira)
    while IFS='|' read -r id issue_number project; do
        if [[ -z "$id" ]]; then continue; fi

        local session_json=$(psm_get_session "$id")
        local provider=$(echo "$session_json" | jq -r '.provider // "github"')
        local provider_ref=$(echo "$session_json" | jq -r '.provider_ref // empty')

        if [[ "$provider" == "jira" ]]; then
            # Jira cleanup
            if provider_jira_available && [[ -n "$provider_ref" ]]; then
                if provider_call "jira" issue_closed "$provider_ref"; then
                    log_info "Jira issue ${provider_ref} is done - cleaning up $id"
                    if cmd_kill "$id"; then
                        cleaned=$((cleaned+1))
                    else
                        log_info "Kept $id: kill failed; the worktree was refused (see the message above) or the registry was not updated"
                    fi
                fi
            fi
        else
            # GitHub cleanup
            local repo=$(psm_get_project "$project" | cut -d'|' -f1)
            if provider_github_available && [[ -n "$repo" && -n "$issue_number" ]]; then
                if provider_call "github" issue_closed "$issue_number" "$repo"; then
                    log_info "Issue #${issue_number} is closed - cleaning up $id"
                    if cmd_kill "$id"; then
                        cleaned=$((cleaned+1))
                    else
                        log_info "Kept $id: kill failed; the worktree was refused (see the message above) or the registry was not updated"
                    fi
                fi
            fi
        fi
    done < <(psm_get_fix_sessions)

    if [[ $cleaned -eq 0 ]]; then
        log_success "Cleanup complete - no sessions to clean"
    else
        log_success "Cleanup complete - removed $cleaned session(s)"
    fi
}

# Command: status
cmd_status() {
    # Try to detect current session
    local current_session=$(psm_current_tmux_session)

    if [[ -n "$current_session" && "$current_session" == psm_* ]]; then
        local session_id=$(psm_get_session_id_for_tmux "$current_session")
        local session_json=$(psm_get_session "$session_id")

        if [[ -n "$session_json" ]]; then
            echo ""
            echo "Current Session: $session_id"
            echo ""
            echo "  Type:       $(echo "$session_json" | jq -r '.type')"
            echo "  Branch:     $(echo "$session_json" | jq -r '.branch')"
            echo "  Base:       $(echo "$session_json" | jq -r '.base')"
            echo "  Worktree:   $(echo "$session_json" | jq -r '.worktree')"
            echo "  Created:    $(echo "$session_json" | jq -r '.created_at')"
            echo ""
            return 0
        fi
    fi

    # Check if we're in a worktree
    local cwd=$(pwd)
    local worktree_root
    worktree_root=$(psm_get_worktree_root) || return 1

    if [[ "$cwd" == "$worktree_root"* ]]; then
        local meta_file="${cwd}/.psm-session.json"
        if [[ -f "$meta_file" && ! -L "$meta_file" ]]; then
            cat "$meta_file" | jq .
            return 0
        fi
    fi

    log_info "Not in a PSM session"
    log_info "Use 'psm list' to see available sessions"
}

# Main entry point
main() {
    if [[ $# -eq 0 ]]; then
        usage
        exit 0
    fi

    # Check dependencies first
    check_dependencies

    # Initialize PSM
    psm_init

    local cmd="$1"
    shift

    case "$cmd" in
        review|r|pr)
            if [[ $# -lt 1 ]]; then
                log_error "Usage: psm review <ref>"
                exit 1
            fi
            cmd_review "$@"
            ;;
        approve)
            if [[ $# -lt 1 ]]; then
                log_error "Usage: psm approve <ref> --sha <full sha>"
                exit 1
            fi
            cmd_approve "$@"
            ;;
        fix|issue|i)
            if [[ $# -lt 1 ]]; then
                log_error "Usage: psm fix <ref>"
                exit 1
            fi
            cmd_fix "$@"
            ;;
        feature|feat|f)
            if [[ $# -lt 2 ]]; then
                log_error "Usage: psm feature <project> <name>"
                exit 1
            fi
            cmd_feature "$@"
            ;;
        list|ls|l)
            cmd_list "$@"
            ;;
        attach|a)
            if [[ $# -lt 1 ]]; then
                log_error "Usage: psm attach <session>"
                exit 1
            fi
            cmd_attach "$@"
            ;;
        kill|k|rm)
            if [[ $# -lt 1 ]]; then
                log_error "Usage: psm kill <session>"
                exit 1
            fi
            cmd_kill "$@"
            ;;
        cleanup|gc|clean)
            cmd_cleanup "$@"
            ;;
        status|st)
            cmd_status
            ;;
        help|-h|--help)
            usage
            ;;
        *)
            log_error "Unknown command: $cmd"
            usage
            exit 1
            ;;
    esac
}

# Run if executed directly
if [[ "${BASH_SOURCE[0]}" == "${0}" ]]; then
    main "$@"
fi
