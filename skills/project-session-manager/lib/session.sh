#!/usr/bin/env bash
# PSM Session Registry Management

# Lock file for atomic registry operations. It always lives under HOME, never under
# the working directory: a checkout (for example a pull request worktree) can hold a
# link named .psm that would redirect the lock file outside the user's PSM root.
PSM_LOCK_FILE="${HOME}/.psm/.psm-lock"

# Wrapper for atomic operations with file locking. It uses flock when the host has it. Hosts
# without flock (macOS by default) get a mkdir lock: the lock is a directory next to the lock
# file, it is removed when the command ends (also when the command fails), and a lock left by
# a killed process has to be removed by hand (rmdir "${PSM_LOCK_FILE}.d").
# Usage: psm_with_lock <command> [args...]
psm_with_lock() {
    local timeout="${PSM_LOCK_TIMEOUT:-5}"
    mkdir -p -- "${PSM_LOCK_FILE%/*}" || return 1
    if command -v flock >/dev/null 2>&1; then
        (
            flock -w "$timeout" 200 || {
                echo "error|Failed to acquire lock after ${timeout}s" >&2
                return 1
            }
            "$@"
        ) 200>"$PSM_LOCK_FILE"
        return
    fi
    local lock_dir="${PSM_LOCK_FILE}.d" waited=0
    (
        until mkdir -- "$lock_dir" 2>/dev/null; do
            if (( waited >= timeout )); then
                echo "error|Failed to acquire lock after ${timeout}s. If no psm command is running, remove the stale lock with: rmdir -- \"${lock_dir}\"" >&2
                exit 1
            fi
            sleep 1
            (( waited++ )) || true
        done
        trap 'rmdir -- "$lock_dir" 2>/dev/null' EXIT
        trap 'exit 1' INT TERM HUP
        "$@"
    )
}

# Internal: Add session to registry (must be called via psm_with_lock)
_psm_add_session_impl() {
    local id="$1"
    local type="$2"
    local project="$3"
    local ref="$4"
    local branch="$5"
    local base="$6"
    local tmux_session="$7"
    local worktree="$8"
    local source_repo="$9"
    local metadata="${10:-}"
    # Keep the default out of ${...}: a } inside the default ends the expansion early.
    [[ -n "$metadata" ]] || metadata='{}'
    local provider="${11:-github}"
    local provider_ref="${12:-}"

    local now=$(date -Iseconds)

    local tmp=$(mktemp)
    jq --arg id "$id" \
       --arg type "$type" \
       --arg project "$project" \
       --arg ref "$ref" \
       --arg branch "$branch" \
       --arg base "$base" \
       --arg tmux "$tmux_session" \
       --arg worktree "$worktree" \
       --arg source "$source_repo" \
       --arg now "$now" \
       --arg provider "$provider" \
       --arg provider_ref "$provider_ref" \
       --argjson meta "$metadata" \
       '.sessions[$id] = {
          "id": $id,
          "type": $type,
          "project": $project,
          "ref": $ref,
          "branch": $branch,
          "base": $base,
          "tmux": $tmux,
          "worktree": $worktree,
          "source_repo": $source,
          "created_at": $now,
          "last_accessed": $now,
          "state": "active",
          "provider": $provider,
          "provider_ref": $provider_ref,
          "metadata": $meta
        } | .stats.total_created += 1' \
       "$PSM_SESSIONS" > "$tmp" && mv "$tmp" "$PSM_SESSIONS"
}

# Add session to registry (with file locking)
# Usage: psm_add_session <id> <type> <project> <ref> <branch> <base> <tmux> <worktree> <source_repo> <metadata_json> [provider] [provider_ref]
psm_add_session() {
    psm_with_lock _psm_add_session_impl "$@"
}

# Get session by ID
# Usage: psm_get_session <id>
psm_get_session() {
    local id="$1"
    jq -r --arg i "$id" '.sessions[$i] // empty' "$PSM_SESSIONS"
}

# Internal: Update session state (must be called via psm_with_lock)
_psm_update_session_state_impl() {
    local id="$1"
    local state="$2"
    local now=$(date -Iseconds)

    local tmp=$(mktemp)
    jq --arg id "$id" \
       --arg state "$state" \
       --arg now "$now" \
       '.sessions[$id].state = $state | .sessions[$id].last_accessed = $now' \
       "$PSM_SESSIONS" > "$tmp" && mv "$tmp" "$PSM_SESSIONS"
}

# Update session state (with file locking)
# Usage: psm_update_session_state <id> <state>
psm_update_session_state() {
    psm_with_lock _psm_update_session_state_impl "$@"
}

# Internal: Remove session from registry (must be called via psm_with_lock)
_psm_remove_session_impl() {
    local id="$1"

    local tmp=$(mktemp)
    jq --arg id "$id" \
       'del(.sessions[$id]) | .stats.total_cleaned += 1' \
       "$PSM_SESSIONS" > "$tmp" && mv "$tmp" "$PSM_SESSIONS"
}

# Remove session from registry (with file locking)
# Usage: psm_remove_session <id>
psm_remove_session() {
    psm_with_lock _psm_remove_session_impl "$@"
}

# List all sessions
# Usage: psm_list_sessions [project]
psm_list_sessions() {
    local project="$1"

    if [[ -n "$project" ]]; then
        jq -r --arg p "$project" '.sessions | to_entries[] | select(.value.project == $p) | .value | "\(.id)|\(.type)|\(.state)|\(.worktree)"' "$PSM_SESSIONS"
    else
        jq -r '.sessions | to_entries[] | .value | "\(.id)|\(.type)|\(.state)|\(.worktree)"' "$PSM_SESSIONS"
    fi
}

# Get sessions by state
psm_get_sessions_by_state() {
    local state="$1"
    jq -r --arg s "$state" '.sessions | to_entries[] | select(.value.state == $s) | .value.id' "$PSM_SESSIONS"
}

# Get session count
psm_session_count() {
    jq -r '.sessions | length' "$PSM_SESSIONS"
}

# Write session metadata file in worktree (no write through a symlink; see psm_write_worktree_file)
# Usage: psm_write_session_metadata <worktree_path> <session_json>
psm_write_session_metadata() {
    local worktree_path="$1"
    local session_json="$2"
    local dest="${worktree_path}/.psm-session.json"
    local tmp

    # A link to a directory is refused like a directory; psm_write_worktree_file alone would replace the link.
    if [[ -L "$dest" && -d "$dest" ]]; then
        echo "error|${dest} is a directory" >&2
        return 3
    fi
    psm_write_worktree_file "$worktree_path" ".psm-session.json" echo "$session_json"
}

# Read session metadata from worktree; a symlink is treated as absent
psm_read_session_metadata() {
    local worktree_path="$1"
    local meta_file="${worktree_path}/.psm-session.json"

    if [[ -f "$meta_file" && ! -L "$meta_file" ]]; then
        cat "$meta_file"
    fi
}

# Get all session IDs for cleanup check
psm_get_review_sessions() {
    jq -r '.sessions | to_entries[] | select(.value.type == "review" and (.value.state // "active") == "active") | "\(.value.id)|\(.value.metadata.pr_number // empty)|\(.value.project)"' "$PSM_SESSIONS"
}

psm_get_fix_sessions() {
    jq -r '.sessions | to_entries[] | select(.value.type == "fix" and (.value.state // "active") == "active") | "\(.value.id)|\(.value.metadata.issue_number // empty)|\(.value.project)"' "$PSM_SESSIONS"
}
# Resolve a PSM public session id from an actual (tmux-safe) session name
# (issue #3528). The current tmux session reported by tmux is always the
# tmux-safe form, so we regenerate each registered id's canonical tmux name via
# psm_tmux_name_from_id and return the id whose canonical name matches.
# Usage: psm_get_session_id_for_tmux <tmux_session_name>
psm_get_session_id_for_tmux() {
    local target="$1"
    local id
    while IFS= read -r id; do
        [[ -z "$id" ]] && continue
        if [[ "$(psm_tmux_name_from_id "$id")" == "$target" ]]; then
            printf '%s\n' "$id"
            return 0
        fi
    done < <(jq -r '.sessions | keys[]' "$PSM_SESSIONS")
    return 1
}
