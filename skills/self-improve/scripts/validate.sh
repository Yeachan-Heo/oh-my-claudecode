#!/usr/bin/env bash
# validate.sh — Sealed file enforcement + plan schema validation for self-improvement loop.
# Usage:
#   ./validate.sh --worktree /path [--base <sha>] --settings /path/to/settings.json plan.json
#   (--base: baseline commit of the sealed-file diff; default: merge-base with the first improve/* branch)
#   ./validate.sh --project-root /path/to/omc/project --topic "Improve tests" plan.json
#   ./validate.sh plan.json
#   ./validate.sh

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKILL_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

# Settings path may be provided directly or resolved from the scoped self-improve root.
SETTINGS=""
PROJECT_ROOT=""
TOPIC_NAME=""
TOPIC_SLUG=""
BASE_SHA=""

# Parse arguments
WORKTREE_PATH=""
POSITIONAL_ARGS=()
while [[ $# -gt 0 ]]; do
    case "$1" in
        --worktree)
            WORKTREE_PATH="$2"
            shift 2
            ;;
        --settings)
            SETTINGS="$2"
            shift 2
            ;;
        --project-root)
            PROJECT_ROOT="$2"
            shift 2
            ;;
        --topic)
            TOPIC_NAME="$2"
            shift 2
            ;;
        --slug)
            TOPIC_SLUG="$2"
            shift 2
            ;;
        --base)
            BASE_SHA="$2"
            shift 2
            ;;
        *)
            POSITIONAL_ARGS+=("$1")
            shift
            ;;
    esac
done
set -- "${POSITIONAL_ARGS[@]+"${POSITIONAL_ARGS[@]}"}"

GIT_DIR="${WORKTREE_PATH:-$(pwd)}"

err() { echo "ERROR: $*" >&2; }
ok()  { echo "OK: $*"; }

require_jq() {
    if ! command -v jq &>/dev/null; then
        err "jq is not installed. Install with: brew install jq (macOS) or apt-get install jq (Linux)"
        exit 1
    fi
}

resolve_settings_from_project_root() {
    local project_root="$1"
    local resolver="${SCRIPT_DIR}/resolve-paths.mjs"
    local args=( "${resolver}" --project-root "${project_root}" )

    if [[ -n "${TOPIC_SLUG}" ]]; then
        args+=( --slug "${TOPIC_SLUG}" )
    elif [[ -n "${TOPIC_NAME}" ]]; then
        args+=( --topic "${TOPIC_NAME}" )
    fi

    local resolved
    resolved=$(node "${args[@]}" 2>/dev/null || true)
    if [[ -z "${resolved}" ]]; then
        return 1
    fi

    local candidate
    candidate=$(printf '%s' "${resolved}" | jq -r '.settings_path // ""' 2>/dev/null || true)
    if [[ -n "${candidate}" ]]; then
        SETTINGS="${candidate}"
        return 0
    fi

    return 1
}

discover_settings_from_search_root() {
    local search_dir="$1"
    while [[ "${search_dir}" != "/" ]]; do
        if [[ -f "${search_dir}/.omc/self-improve/config/settings.json" ]]; then
            SETTINGS="${search_dir}/.omc/self-improve/config/settings.json"
            return 0
        fi

        shopt -s nullglob
        local scoped_candidates=( "${search_dir}"/.omc/self-improve/topics/*/config/settings.json )
        shopt -u nullglob
        if [[ "${#scoped_candidates[@]}" -eq 1 ]]; then
            SETTINGS="${scoped_candidates[0]}"
            return 0
        fi
        if [[ "${#scoped_candidates[@]}" -gt 1 ]]; then
            err "Multiple self-improve topics exist under ${search_dir}/.omc/self-improve/topics/. Pass --settings, --project-root with --topic/--slug, or set SELF_IMPROVE_SETTINGS_PATH."
            exit 1
        fi

        search_dir="$(dirname "${search_dir}")"
    done
    return 1
}

resolve_settings_path() {
    [[ -n "${SETTINGS}" ]] && return 0

    if [[ -n "${SELF_IMPROVE_SETTINGS_PATH:-}" ]]; then
        SETTINGS="${SELF_IMPROVE_SETTINGS_PATH}"
        return 0
    fi

    require_jq

    if [[ -n "${PROJECT_ROOT}" ]]; then
        if [[ -n "${TOPIC_SLUG}" || -n "${TOPIC_NAME}" ]]; then
            if resolve_settings_from_project_root "${PROJECT_ROOT}"; then
                return 0
            fi
        fi

        if discover_settings_from_search_root "${PROJECT_ROOT}"; then
            return 0
        fi
    fi

    local search_dir="${WORKTREE_PATH:-$(pwd)}"
    if discover_settings_from_search_root "${search_dir}"; then
        return 0
    fi

    return 1
}

check_sealed_files() {
    resolve_settings_path || true

    if [[ -z "${SETTINGS}" || ! -f "${SETTINGS}" ]]; then
        ok "No settings file found — skipping sealed file check."
        return 0
    fi

    require_jq
    has_sealed=$(jq -r 'if (.sealed_files | type) == "array" and (.sealed_files | length) > 0 then "yes" else "no" end' "${SETTINGS}") || { err "cannot read sealed_files from ${SETTINGS}"; exit 1; }

    if [[ "${has_sealed}" != "yes" ]]; then
        ok "No sealed files configured — skipping."
        return 0
    fi

    local top
    top=$(git -C "${GIT_DIR}" rev-parse --show-toplevel 2>/dev/null) || { err "Not a git worktree: ${GIT_DIR}"; exit 1; }

    # Git output and the sorted path list go to files in this directory; the trap removes it on every exit path.
    SEAL_TMP=$(mktemp -d)
    trap 'rm -rf "${SEAL_TMP}"' EXIT

    # Baseline: an explicit --base (verified); else HEAD without --worktree. With --worktree: the merge-base with the
    # first improve/* branch, or the root commit when there is none. A repo without commits uses the empty tree.
    local base_commit empty_tree
    empty_tree=$(git -C "${top}" hash-object -t tree /dev/null) || { err "git hash-object failed in ${top}"; exit 1; }
    if [[ -n "${BASE_SHA}" ]]; then
        base_commit="${BASE_SHA}"
        git -C "${top}" rev-parse --verify -q "${base_commit}^{commit}" >/dev/null || { err "--base is not a commit: ${base_commit}"; exit 1; }
    elif ! git -C "${top}" rev-parse --verify -q HEAD >/dev/null; then
        base_commit="${empty_tree}"
    elif [[ -z "${WORKTREE_PATH}" ]]; then
        base_commit="HEAD"
    else
        # --format drops the "+" (checked out in another worktree) and "*" markers.
        local branches improve_branch
        branches=$(git -C "${top}" branch --list 'improve/*' --format='%(refname:short)') || { err "git branch --list failed in ${top}"; exit 1; }
        improve_branch="${branches%%$'\n'*}"
        if [[ -n "${improve_branch}" ]]; then
            base_commit=$(git -C "${top}" merge-base HEAD "${improve_branch}") || { err "git merge-base HEAD ${improve_branch} failed in ${top}"; exit 1; }
        else
            local roots
            roots=$(git -C "${top}" rev-list --max-parents=0 HEAD) || { err "git rev-list --max-parents=0 HEAD failed in ${top}"; exit 1; }
            base_commit="${roots##*$'\n'}"
        fi
    fi

    # Non-string entries cannot be matched; stop instead of silently skipping them (jq would fail inside
    # the process substitution below, where set -e cannot see it).
    local bad_entries
    bad_entries=$(jq -r '.sealed_files | to_entries[] | select(.value | type != "string") | .key' "${SETTINGS}") || { err "cannot read sealed_files from ${SETTINGS}"; exit 1; }
    if [[ -n "${bad_entries}" ]]; then
        err "sealed_files entries must be strings; non-string at index (0-based): ${bad_entries//$'\n'/, }"
        exit 1
    fi

    jq -j '.sealed_files[] + "\u0000"' "${SETTINGS}" > "${SEAL_TMP}/sealed" || { err "cannot read sealed_files from ${SETTINGS}"; exit 1; }
    local sealed_files=()
    local sealed
    while IFS= read -r -d '' sealed; do
        sealed_files+=("${sealed}")
    done < "${SEAL_TMP}/sealed"

    # NUL-separated so names with spaces or newlines survive. Four sources: committed changes, staged
    # changes, working-tree changes and untracked files. --no-renames lists both sides of a rename.
    # Paths are relative to the top-level, so the result does not depend on the current subdirectory.
    # Duplicates are removed by sort -u over a newline-separated stream: the NUL record separator becomes \n
    # and a newline inside a name becomes byte 1 (\001), so it cannot split a record. Both are mapped back after
    # sorting. sort -z is not available on macOS, hence this pipeline instead of a bash scan.
    # Each git command writes its own file; a failing command stops the script and names itself.
    run_git() {
        local out="$1" label="$2"
        shift 2
        if ! git -C "${top}" "$@" > "${out}"; then
            err "${label} failed in ${top}"
            exit 1
        fi
    }
    : > "${SEAL_TMP}/committed"
    if git -C "${top}" rev-parse --verify -q HEAD >/dev/null; then
        run_git "${SEAL_TMP}/committed" "git diff HEAD" diff --no-renames --name-only -z "${base_commit}" HEAD
    fi
    run_git "${SEAL_TMP}/staged" "git diff --cached" diff --no-renames --name-only -z --cached "${base_commit}"
    run_git "${SEAL_TMP}/worktree" "git diff" diff --no-renames --name-only -z "${base_commit}"
    run_git "${SEAL_TMP}/untracked" "git ls-files --others" ls-files --others --exclude-standard -z

    if ! cat "${SEAL_TMP}/committed" "${SEAL_TMP}/staged" "${SEAL_TMP}/worktree" "${SEAL_TMP}/untracked" | LC_ALL=C tr '\n\0' '\001\n' | LC_ALL=C sort -u | LC_ALL=C tr '\n\001' '\0\n' > "${SEAL_TMP}/paths"; then
        err "could not merge changed-path lists in ${top}"
        exit 1
    fi
    local paths=() path i
    while IFS= read -r -d '' path; do
        paths+=("${path}")
    done < "${SEAL_TMP}/paths"

    local changed=${#paths[@]} violations="" modified hit n
    for ((n = 0; n < ${#paths[@]}; n++)); do
        modified="${paths[$n]}"
        for ((i = 0; i < ${#sealed_files[@]}; i++)); do
            sealed="${sealed_files[$i]}"
            hit=0
            if [[ "${sealed}" == */ ]]; then
                if [[ "${modified}" == "${sealed}"* ]]; then hit=1; fi
            elif [[ "${modified}" == "${sealed}" ]]; then
                hit=1
            fi
            if [[ ${hit} -eq 1 ]]; then
                violations="${violations}"$'\n  '"${modified}"
                break
            fi
        done
    done

    if [[ -n "${violations}" ]]; then
        err "Sealed file(s) were modified:${violations}"
        exit 1
    fi

    if [[ ${changed} -eq 0 ]]; then
        ok "No modified files detected."
        return 0
    fi

    ok "Sealed file check passed (${changed} modified, none sealed)."
}

check_plan_schema() {
    local plan_file="$1"
    require_jq

    if [[ ! -f "${plan_file}" ]]; then
        err "Plan file not found: ${plan_file}"
        exit 1
    fi

    local required_fields="plan_id planner_id round hypothesis approach_family critic_approved target_files steps expected_outcome history_reference"
    local missing=""

    for field in ${required_fields}; do
        val=$(jq -r --arg f "${field}" '.[$f]' "${plan_file}" 2>/dev/null)
        if [[ "${val}" == "null" || -z "${val}" ]]; then
            missing="${missing} ${field}"
        fi
    done

    if [[ -n "${missing}" ]]; then
        err "Plan is missing required fields:${missing}"
        exit 1
    fi
    ok "Plan contains all required fields."

    # approach_family validation is handled by the critic (supports custom families
    # from harness.md). validate.sh only checks structural schema, not taxonomy.

    # Validate hypothesis is a single string
    hypothesis_type=$(jq -r '.hypothesis | type' "${plan_file}" 2>/dev/null)
    if [[ "${hypothesis_type}" != "string" ]]; then
        err "hypothesis must be a string (got ${hypothesis_type})"
        exit 1
    fi
    ok "One-hypothesis check passed."

    # Validate steps non-empty
    steps_len=$(jq '.steps | length' "${plan_file}" 2>/dev/null || echo "0")
    if [[ "${steps_len}" -eq 0 ]]; then
        err "steps must be a non-empty array"
        exit 1
    fi
    ok "Steps validated (${steps_len} step(s))."
}

check_result_schema() {
    local result_file="$1"
    require_jq

    if [[ ! -f "${result_file}" ]]; then
        err "Result file not found: ${result_file}"
        exit 1
    fi

    local required_fields="executor_id plan_id benchmark_score status timestamp benchmark_raw"
    local missing=""

    for field in ${required_fields}; do
        val=$(jq -r --arg f "${field}" '.[$f]' "${result_file}" 2>/dev/null)
        if [[ "${val}" == "null" || -z "${val}" ]]; then
            if [[ "${field}" == "benchmark_raw" ]]; then
                exists=$(jq --arg f "${field}" 'has($f)' "${result_file}" 2>/dev/null || echo "false")
                if [[ "${exists}" != "true" ]]; then
                    missing="${missing} ${field}"
                fi
            elif [[ "${field}" == "benchmark_score" ]]; then
                exists=$(jq --arg f "${field}" 'has($f)' "${result_file}" 2>/dev/null || echo "false")
                if [[ "${exists}" != "true" ]]; then
                    missing="${missing} ${field}"
                fi
            else
                missing="${missing} ${field}"
            fi
        fi
    done

    if [[ -n "${missing}" ]]; then
        err "Result is missing required fields:${missing}"
        exit 1
    fi
    ok "Result contains all required fields."

    # Validate status enum
    local status
    status=$(jq -r '.status' "${result_file}" 2>/dev/null)
    case "${status}" in
        success|regression|error|timeout) ;;
        *)
            err "Invalid status '${status}'. Must be one of: success, regression, error, timeout"
            exit 1
            ;;
    esac
    ok "Status '${status}' is valid."

    # Check failure_analysis on non-success status
    if [[ "${status}" != "success" ]]; then
        local fa_type
        fa_type=$(jq -r '.failure_analysis | type' "${result_file}" 2>/dev/null)
        if [[ "${fa_type}" != "object" ]]; then
            err "failure_analysis must be a non-null object when status is '${status}' (got ${fa_type})"
            exit 1
        fi

        local fa_fields="what why category lesson"
        local fa_missing=""
        for field in ${fa_fields}; do
            val=$(jq -r --arg f "${field}" '.failure_analysis[$f]' "${result_file}" 2>/dev/null)
            if [[ "${val}" == "null" || -z "${val}" ]]; then
                fa_missing="${fa_missing} ${field}"
            fi
        done

        if [[ -n "${fa_missing}" ]]; then
            err "failure_analysis is missing required fields:${fa_missing}"
            exit 1
        fi
        ok "failure_analysis is complete for non-success status."

        # Validate failure category enum
        local fa_category
        fa_category=$(jq -r '.failure_analysis.category' "${result_file}" 2>/dev/null)
        local valid_categories="oom timeout regression logic_error scope_error infrastructure benchmark_parse_error sealed_file_violation"
        local cat_valid=0
        for cat in ${valid_categories}; do
            if [[ "${fa_category}" == "${cat}" ]]; then
                cat_valid=1
                break
            fi
        done

        if [[ ${cat_valid} -eq 0 ]]; then
            err "failure_analysis.category '${fa_category}' is not valid. Must be one of: ${valid_categories}"
            exit 1
        fi
        ok "failure_analysis.category '${fa_category}' is valid."
    fi

    # Validate sub_scores if present
    local has_sub_scores
    has_sub_scores=$(jq 'has("sub_scores")' "${result_file}" 2>/dev/null || echo "false")
    if [[ "${has_sub_scores}" == "true" ]]; then
        local sub_scores_type
        sub_scores_type=$(jq -r '.sub_scores | type' "${result_file}" 2>/dev/null)
        if [[ "${sub_scores_type}" == "object" ]]; then
            local invalid_values
            invalid_values=$(jq -r '.sub_scores | to_entries[] | select(.value != null and (.value | type) != "number") | .key' "${result_file}" 2>/dev/null)
            if [[ -n "${invalid_values}" ]]; then
                err "sub_scores contains non-numeric values for keys: ${invalid_values}"
                exit 1
            fi
            local sub_scores_count
            sub_scores_count=$(jq '.sub_scores | length' "${result_file}" 2>/dev/null)
            ok "sub_scores is a valid object (${sub_scores_count} dimension(s))."
        elif [[ "${sub_scores_type}" != "null" ]]; then
            err "sub_scores must be an object or null (got ${sub_scores_type})"
            exit 1
        fi
    fi
}

main() {
    resolve_settings_path || true
    echo "=== self-improve validate.sh ==="
    if [[ -n "${SETTINGS}" ]]; then
        echo "Settings: ${SETTINGS}"
    fi
    check_sealed_files

    if [[ ${#POSITIONAL_ARGS[@]} -ge 1 ]]; then
        check_plan_schema "${POSITIONAL_ARGS[0]}"
    fi

    if [[ ${#POSITIONAL_ARGS[@]} -ge 2 ]]; then
        check_result_schema "${POSITIONAL_ARGS[1]}"
    fi

    echo "=== All checks passed ==="
}

main
