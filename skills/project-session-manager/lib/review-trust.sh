#!/usr/bin/env bash
# PSM review execution boundary (OMC_PSM_REVIEW_SANDBOX): trust class of a pull request, the policy decision,
# the sandboxed Claude launch arguments and the executionBoundary record.
# The review model stays on the host; only the execution of PR code is isolated, and a refused boundary never
# falls back to the host.

# Trust class of a pull request from its fork flag and its author association.
# Usage: psm_review_trust_class <isCrossRepository> <author_association>
# Prints collaborator | external | unknown.
psm_review_trust_class() {
    local cross="$1"
    local assoc="$2"
    case "$cross" in
        true)
            echo external
            ;;
        false)
            case "$assoc" in
                "") echo unknown ;;
                OWNER|MEMBER|COLLABORATOR) echo collaborator ;;
                *) echo external ;;
            esac
            ;;
        *)
            echo unknown
            ;;
    esac
}

# Trust class of a pull request: isCrossRepository from the fetch_pr JSON, author_association from the REST pull.
# Usage: psm_review_trust <repo> <pr_number> <pr_info_json>
psm_review_trust() {
    local repo="$1"
    local pr_number="$2"
    local pr_info="$3"
    local cross assoc
    cross=$(printf '%s' "$pr_info" | jq -r '.isCrossRepository | tostring' 2>/dev/null || true)
    assoc=$(gh api "repos/${repo}/pulls/${pr_number}" --jq '.author_association // ""' 2>/dev/null || true)
    psm_review_trust_class "$cross" "$assoc"
}

# Previous paths of renamed files: gh pr view --json files lists only the new name, the REST pull files carry previous_filename.
# Usage: psm_review_previous_paths <repo> <pr_number>
# Prints one previous path per renamed file; returns 1 when the REST listing fails.
psm_review_previous_paths() {
    local repo="$1"
    local pr_number="$2"
    gh api --paginate "repos/${repo}/pulls/${pr_number}/files" --jq '.[] | .previous_filename // empty' 2>/dev/null
}

# Mandatory escalation rule of one changed path. Prints the rule name; returns 1 when no rule applies.
# The path list follows the review design of qwen-code (Apache-2.0, docs/design/2026-11-24-review-tiered-sandbox.md).
# Usage: psm_review_path_rule <file_path>
psm_review_path_rule() {
    local file_path="$1"
    # Case-insensitive for the agent and CI config names only: .Claude/ and CLAUDE.md name the same files on macOS, Windows and GitHub.
    # The other rules stay case-sensitive, so Assets/Scripts/ is not a tooling path.
    if ( shopt -s nocasematch; _psm_review_is_config_path "$file_path" ); then
        echo ci_or_agent_config
        return 0
    fi
    _psm_review_other_rule "$file_path"
}

# Agent and CI config paths. The caller matches them case-insensitively.
# A directory named .claude, .github, .claude-plugin, .husky or .omc counts at any depth (a path segment, not a prefix).
# commands/ counts only at the root: it is the plugin command directory. src/cli/commands/ is not.
_psm_review_is_config_path() {
    local file_path="$1"
    local base="${file_path##*/}"
    case "$file_path" in
        .github/*|.claude/*|.claude-plugin/*|.omc/*|.husky/*|commands/*|hooks/*|agents/*|skills/*|templates/*|*/.github/*|*/.claude/*|*/.claude-plugin/*|*/.omc/*|*/.husky/*|.gitmodules|.gitattributes)
            return 0
            ;;
    esac
    case "$base" in
        CLAUDE.md|CLAUDE.local.md|AGENTS.md|.mcp.json|settings.json|settings.local.json)
            return 0
            ;;
    esac
    return 1
}

_psm_review_other_rule() {
    local file_path="$1"
    local base="${file_path##*/}"
    case "$file_path" in
        patches/*|.mvn/*)
            echo dependency_manifest
            return 0
            ;;
        scripts/*|*/scripts/*)
            echo build_or_tooling_script
            return 0
            ;;
    esac
    case "$base" in
        package.json|package-lock.json|pnpm-lock.yaml|yarn.lock|bun.lock|bun.lockb|.npmrc|.yarnrc|.yarnrc.yml|.pnpmfile.cjs|.pnpmfile.mjs|pom.xml|Cargo.toml|Cargo.lock|go.mod|go.sum|pyproject.toml|setup.py|requirements*.txt|Gemfile|Gemfile.lock|build.gradle*|settings.gradle*|gradlew|gradlew.bat|mvnw|mvnw.cmd)
            echo dependency_manifest
            return 0
            ;;
        Dockerfile*|docker-compose*|Makefile|*.mk|justfile|Taskfile.yml|Taskfile.yaml|turbo.json|build.js|build.mjs|build.cjs|build.ts|tsconfig*.json|vite.config.*|vitest.config.*|eslint.config.*|.eslintrc*|.prettierrc*|webpack.config.*|rollup.config.*|jest.config.*|babel.config.*|playwright.config.*)
            echo build_or_tooling_script
            return 0
            ;;
    esac
    return 1
}

# Escalation reasons of a review: manual_required from the authority precheck (exit 3), the path rules
# of the changed files, and files_truncated when gh listed fewer files than the PR changed.
# Usage: psm_review_escalations <pr_info_json> <precheck_rc> [previous paths, one per line]
# Prints one reason per line; prints nothing when there is none.
psm_review_escalations() {
    local pr_info="$1"
    local precheck_rc="$2"
    local previous="${3:-}"
    local file_path rule listed changed
    if [[ "$precheck_rc" == "3" ]]; then
        echo manual_required
    fi
    while IFS= read -r file_path; do
        if rule=$(psm_review_path_rule "$file_path"); then
            echo "path:${rule}"
        fi
    done < <({ printf '%s' "$pr_info" | jq -r '.files[]?.path // empty' 2>/dev/null; printf '%s\n' "$previous"; })
    # gh pr view --json files returns at most 100 files (GraphQL files(first: 100)); the rest of a longer PR is unchecked.
    listed=$(printf '%s' "$pr_info" | jq -r '(.files // []) | length' 2>/dev/null || true)
    changed=$(printf '%s' "$pr_info" | jq -r '.changedFiles // 0' 2>/dev/null || true)
    if (( ${changed:-0} > ${listed:-0} )); then
        echo files_truncated
    fi
    return 0
}

# Whether omc verify-pr exec is usable: it runs PR code in a container (needs Docker or Podman).
# verify-pr stays off unless OMC_ENABLE_VERIFY_PR=1; its help prints a Usage line even while it is off.
# Usage: psm_verify_pr_available
psm_verify_pr_available() {
    [[ "${OMC_ENABLE_VERIFY_PR:-}" == "1" ]] || return 1
    command -v omc >/dev/null 2>&1 || return 1
    # An unknown command makes omc print its general help with exit 0, so only a Usage line of verify-pr exec proves the mode.
    local help
    help=$(omc verify-pr exec --help 2>&1) || return 1
    grep -Eq "^Usage: .*verify-pr.* exec( |\$)" <<< "$help" || return 1
    command -v docker >/dev/null 2>&1 || command -v podman >/dev/null 2>&1 || return 1
    return 0
}

# Execution boundary of a review, decided before anything is cloned or created.
# Usage: psm_review_decide <mode> <trust> <escalations, one per line or empty>
# Prints one line: ok|<backend>|<note> or refuse||<message>. Backend: host | cc-sandbox | container.
# The probe gate OMC_PSM_REVIEW_SANDBOX_PROBE=1 is set by the owner after tests/probe-review-sandbox.sh passed on the host.
psm_review_decide() {
    local mode="$1"
    local trust="$2"
    local escalations="$3"
    local risky=0
    local subject=external

    case "$mode" in
        off)
            echo "ok|host|"
            return 0
            ;;
        auto|required|tiered)
            ;;
        *)
            echo "refuse||unknown OMC_PSM_REVIEW_SANDBOX value: ${mode}"
            return 0
            ;;
    esac

    if [[ "$trust" != "collaborator" || -n "$escalations" ]]; then
        risky=1
    fi
    if [[ "$trust" == "collaborator" ]]; then
        subject=escalated
    fi

    # Same condition as dontAsk in psm.sh: a bypass flag would override the dontAsk mode of an escalated review.
    # Checked before the probe gate, so auto without a confirmed probe refuses it as well.
    if [[ "$risky" -eq 1 && "${PSM_SKIP_PERMISSIONS:-0}" == "1" ]]; then
        echo "refuse||PSM_SKIP_PERMISSIONS=1 is refused for a review that is not from a collaborator or has escalations"
        return 0
    fi

    if [[ "${OMC_PSM_REVIEW_SANDBOX_PROBE:-}" != "1" ]]; then
        if [[ "$mode" == "auto" ]]; then
            echo "ok|host|sandbox probe not confirmed; review runs on the host without the sandbox"
        else
            echo "refuse||sandbox probe not confirmed: run tests/probe-review-sandbox.sh, then set OMC_PSM_REVIEW_SANDBOX_PROBE=1"
        fi
        return 0
    fi

    case "$mode" in
        auto)
            if [[ "$risky" -eq 0 ]]; then
                echo "ok|cc-sandbox|"
            elif psm_verify_pr_available; then
                echo "ok|container|"
            else
                echo "ok|cc-sandbox|omc verify-pr exec unavailable; PR code runs under the Claude Code sandbox"
            fi
            ;;
        required)
            if [[ "$risky" -eq 0 ]]; then
                echo "ok|cc-sandbox|"
            elif psm_verify_pr_available; then
                echo "ok|container|"
            else
                echo "refuse||${subject} PR needs omc verify-pr exec (Docker or Podman)"
            fi
            ;;
        tiered)
            # The hardware tier (omc verify-pr vm) is not wired yet, so every review that would need it is refused.
            if [[ "$risky" -eq 0 && "${OMC_PSM_REVIEW_FORCE_HARDWARE:-}" != "1" ]]; then
                echo "ok|cc-sandbox|"
            else
                echo "refuse||tiered refuses this review: running in a virtual machine is not wired yet"
            fi
            ;;
    esac
    return 0
}

# Guard of the SKILL.md review steps 4, 7 and 8. With OMC_PSM_REVIEW_SANDBOX set to anything but off (an unknown value counts
# as set), the review runs only through psm.sh review, so a step refuses with exit 4 before it creates or starts anything.
# Empty or off passes (exit 0) and the step runs as before. OMC_PSM_PR_CONSENT=1 refuses every step, whatever the sandbox switch says.
# Usage: psm_review_skill_guard <step number>
psm_review_skill_guard() {
    local mode="${OMC_PSM_REVIEW_SANDBOX:-}"
    # Plain test, not psm_consent_enabled: SKILL.md sources this file alone, without review-consent.sh.
    if [[ "${OMC_PSM_PR_CONSENT:-}" == 1 ]]; then
        echo "error|OMC_PSM_PR_CONSENT=1: SKILL.md review step $1 is refused; run the review as step 2 of SKILL.md says: bash \"<skill directory>/psm.sh\" review \"<ref>\" <no_claude> <no_tmux>"
        return 4
    fi
    if [[ -z "$mode" || "$mode" == off ]]; then
        return 0
    fi
    echo "error|OMC_PSM_REVIEW_SANDBOX=${mode}: SKILL.md review step $1 is refused; run the review as step 2 of SKILL.md says: bash \"<skill directory>/psm.sh\" review \"<ref>\" <no_claude> <no_tmux>"
    return 4
}

# Extra claude arguments of a review session: the sandbox settings file lives outside the worktree.
# For a PR that is not from a collaborator or has escalations (dont_ask 1) claude runs in permission mode dontAsk
# with a fixed tool list (Read, Grep, Glob, git and gh inspection, omc verify-pr exec). The list is not limited to
# the worktree, and user-level allow rules still apply (--setting-sources user); the sandbox settings are the barrier.
# PR code runs only through omc verify-pr exec.
# Usage: psm_review_claude_args <backend> <dont_ask 0|1> <alias> <pr_number>
# Prints the argument string; prints nothing for host, which starts no sandboxed session.
psm_review_claude_args() {
    local backend="$1"
    local dont_ask="$2"
    local alias="$3"
    local pr_number="$4"
    local dir settings args

    case "$backend" in
        cc-sandbox|container) ;;
        *) return 0 ;;
    esac

    dir="${HOME}/.psm/review-sandbox"
    settings="${dir}/${alias}-pr-${pr_number}.json"
    mkdir -p "$dir"
    # Bash commands are asked for in the session only for a review that runs in dontAsk mode; otherwise the Claude Code default applies.
    if [[ "$dont_ask" == "1" ]]; then
        printf '%s\n' '{"sandbox":{"enabled":true,"failIfUnavailable":true,"allowUnsandboxedCommands":false,"autoAllowBashIfSandboxed":false}}' > "$settings"
    else
        printf '%s\n' '{"sandbox":{"enabled":true,"failIfUnavailable":true,"allowUnsandboxedCommands":false}}' > "$settings"
    fi

    args="--settings $(printf '%q' "$settings") --setting-sources user"
    if [[ "$dont_ask" == "1" ]]; then
        args+=" --permission-mode dontAsk --allowedTools \"Read,Grep,Glob,Bash(git diff:*),Bash(git log:*),Bash(git show:*),Bash(gh pr view:*),Bash(omc verify-pr exec:*)\""
    fi
    printf '%s' "$args"
}

# Read-only review of a pull request whose consent is not recorded: Claude gets the Read, Grep and Glob tools only, so it has
# no shell and no network tool, no MCP server (--strict-mcp-config) and no OMC hooks (DISABLE_OMC). Only user settings load
# (--setting-sources user), so the PR's project settings do not. The settings file lives outside the worktree; a symlink at its
# path is refused.
# Usage: psm_review_readonly_args <alias> <pr_number>
# Prints the argument string; returns 1 with nothing on stdout when the settings file cannot be written.
psm_review_readonly_args() {
    local alias="$1"
    local pr_number="$2"
    local dir settings tmp

    if [[ ! "$alias" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ || ! "$pr_number" =~ ^[1-9][0-9]*$ ]]; then
        echo "error|Invalid alias or PR number for a read-only review" >&2
        return 1
    fi
    dir="${HOME}/.psm/review-sandbox"
    settings="${dir}/${alias}-pr-${pr_number}-readonly.json"
    if [[ -L "$settings" ]]; then
        echo "error|Read-only settings file is a symlink, refusing to write: ${settings}" >&2
        return 1
    fi
    mkdir -p "$dir" || return 1
    # The file is replaced by a rename, so a link that appears after the check is replaced, never written through.
    tmp=$(mktemp "${dir}/.${alias}-pr-${pr_number}-readonly.XXXXXX") || return 1
    if ! printf '%s\n' '{"env":{"DISABLE_OMC":"1","OMC_TRUST_PROJECT_SKILLS":"0"}}' > "$tmp" || ! mv -f -- "$tmp" "$settings"; then
        rm -f -- "$tmp"
        return 1
    fi
    printf '%s' "--settings $(printf '%q' "$settings") --setting-sources user --strict-mcp-config --permission-mode dontAsk --tools Read,Grep,Glob"
}

# Prompt of a read-only review: the template rendered by psm_render_template, then the limits of the session.
# Usage: psm_render_readonly_review <template_file> [KEY=VALUE ...]
psm_render_readonly_review() {
    psm_render_template "$@" || return $?
    printf '\n\nThis session has no shell. The full diff of this pull request is in .psm/pr.diff; read it with Read or Grep.\n'
}

# executionBoundary record of a review session.
# Usage: psm_review_boundary_json <policy> <trust> <backend> <note> <escalations, one per line or empty>
psm_review_boundary_json() {
    jq -n -c \
        --arg policy "$1" \
        --arg trust "$2" \
        --arg backend "$3" \
        --arg note "$4" \
        --arg escalations "$5" \
        '{policy: $policy, trust: $trust, backend: $backend, escalationReasons: ($escalations | split("\n") | map(select(. != ""))), note: $note}'
}
