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

# Logging
log_info() { echo -e "${BLUE}[PSM]${NC} $*"; }
log_success() { echo -e "${GREEN}[PSM]${NC} $*"; }
log_warn() { echo -e "${YELLOW}[PSM]${NC} $*"; }
log_error() { echo -e "${RED}[PSM]${NC} $*" >&2; }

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
    jq -r '"Decision: \(.decision)", "Head SHA: \(.head_sha)", (.reason_codes[]? | "- \(.)")' <<< "$1"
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

    log_info "PR: #${pr_number} - ${pr_title}"
    log_info "Author: @${pr_author}"
    log_info "Branch: ${head_branch} -> ${base_branch}"

    local precheck_rc=0

    # Opt-in precheck (OMC_PSM_PR_PRECHECK=1): a PR that changes the authority surface stops here, before any clone or worktree.
    # The head SHA the precheck assessed is kept: the worktree is made only from that commit.
    local precheck_sha=""
    if [[ "${OMC_PSM_PR_PRECHECK:-}" == "1" ]]; then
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
        if [[ $precheck_rc -eq 3 && "${OMC_PSM_REVIEW_ACK:-}" == "1" ]]; then
            log_warn "PR #${pr_number} was flagged by the precheck; reviewing anyway (OMC_PSM_REVIEW_ACK=1)"
        elif [[ $precheck_rc -eq 3 ]]; then
            log_error "PR #${pr_number} was flagged by the precheck, see the reason codes above; review stopped. Set OMC_PSM_REVIEW_ACK=1 to review it anyway."
            return 3
        fi
    fi

    # Execution boundary (OMC_PSM_REVIEW_SANDBOX, default off), decided before any clone or worktree.
    local review_mode="${OMC_PSM_REVIEW_SANDBOX:-off}"
    local review_trust review_escalations review_decision review_status review_backend review_note
    local review_dont_ask=0 review_skip_deps=0 review_boundary review_claude_args
    if [[ "$review_mode" == "off" ]]; then
        review_trust=not-checked
    else
        review_trust=$(psm_review_trust "$repo" "$pr_number" "$pr_info")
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
    review_decision=$(psm_review_decide "$review_mode" "$review_trust" "$review_escalations")
    IFS='|' read -r review_status review_backend review_note <<< "$review_decision"
    if [[ "$review_status" != "ok" ]]; then
        log_error "$review_note"
        return 4
    fi
    if [[ -n "$review_note" ]]; then
        log_warn "$review_note"
    fi
    log_info "Review trust: ${review_trust}; execution boundary: ${review_backend}"
    if [[ "$review_trust" != "collaborator" || -n "$review_escalations" ]]; then
        review_dont_ask=1
    fi
    # A restricted review in a sandboxed backend never gets the host node_modules: PR code must not reach host dependencies.
    # A host review (auto without the probe) runs unsandboxed and keeps the link as before.
    if [[ "$review_dont_ask" == "1" && "$review_backend" != "host" ]]; then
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

    # Create worktree
    log_info "Creating worktree..."
    local worktree_result worktree_rc=0
    worktree_result=$(psm_create_pr_worktree "$local_path" "$alias" "$pr_number" "$head_branch" "$precheck_sha" "$review_skip_deps") || worktree_rc=$?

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

    review_claude_args=$(psm_review_claude_args "$review_backend" "$review_dont_ask" "$alias" "$pr_number")

    # Render PR review context file into the worktree so Claude starts with full task context
    local context_rel=".psm/review.md"
    local context_rc=0
    psm_write_worktree_file "$worktree_path" "$context_rel" \
            psm_render_template "$SCRIPT_DIR/templates/pr-review.md" \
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

    # Add to registry
    psm_add_session "$session_id" "review" "$alias" "pr-${pr_number}" "$head_branch" "$base_branch" "$session_name" "$worktree_path" "$local_path" "$metadata" "github" "${repo}#${pr_number}"

    # Output summary
    echo ""
    log_success "Session ready!"
    echo ""
    echo "  ID:       $session_id"
    echo "  Type:     review"
    echo "  PR:       #${pr_number} - ${pr_title}"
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

    local worktree_status worktree_path branch_name
    IFS='|' read -r worktree_status worktree_path branch_name <<< "$worktree_result"
    if ! psm_validate_worktree_result "$worktree_result" branched; then
        return 1
    fi

    if [[ "$worktree_status" == "exists" ]]; then
        log_warn "Worktree already exists at $worktree_path"
        return 0
    elif [[ "$worktree_status" == "error" ]]; then
        log_error "Failed to create worktree"
        return 1
    fi

    log_success "Worktree created at $worktree_path"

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
    local worktree_root=$(psm_get_worktree_root)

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
