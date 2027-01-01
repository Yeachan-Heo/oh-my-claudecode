#!/usr/bin/env bash
# PSM Tmux Session Management

# Check if tmux is available
psm_has_tmux() {
    command -v tmux &> /dev/null
}

# Canonical tmux-safe session-name contract (issue #3528).
# tmux reserves ':' and '.' in target names (the "session:window.pane" syntax)
# and silently rewrites them inside session names, which orphans any PSM session
# whose requested name still contained them. This is the single source of truth
# for translating a PSM logical name into the name tmux will actually use; it
# MUST be applied at every tmux boundary. Translation is idempotent, so it is
# safe to call on names that are already tmux-safe (e.g. old registry entries).
psm_tmux_safe_name() {
    local name="$1"
    printf '%s' "${name//[.:]/_}"
}

# Build the canonical tmux session name for a PSM public session id
# (e.g. "omc:pr-123" -> "psm_omc_pr-123"). The colon-form id remains the
# human-facing identifier in sessions.json and on the CLI.
psm_tmux_name_from_id() {
    psm_tmux_safe_name "psm:${1}"
}

# Create a tmux session
# Usage: psm_create_tmux_session <session_name> <working_dir>
psm_create_tmux_session() {
    local session_name
    session_name=$(psm_tmux_safe_name "$1")
    local working_dir="$2"

    if ! psm_has_tmux; then
        echo "error|tmux not found"
        return 1
    fi

    # Check if session already exists
    if tmux has-session -t "$session_name" 2>/dev/null; then
        echo "exists|$session_name"
        return 1
    fi

    # Create detached session
    tmux new-session -d -s "$session_name" -c "$working_dir" 2>/dev/null || {
        echo "error|Failed to create tmux session"
        return 1
    }

    # Fail closed: verify the session exists under the exact name PSM will use
    # for later lookups (issue #3528). If tmux rewrote the name, every later
    # has-session / send-keys / kill / attach would silently miss.
    if ! tmux has-session -t "$session_name" 2>/dev/null; then
        echo "error|tmux session not found after create: $session_name"
        return 1
    fi

    echo "created|$session_name"
    return 0
}

# Launch Claude Code in tmux session, optionally injecting either a context-file
# trigger prompt or a literal initial prompt.
# Usage: psm_launch_claude <session_name> [initial_context] [claude_args]
# claude_args is appended to the claude command (review sandbox flags, see review-trust.sh).
# initial_context may be either:
#   - a path relative to the worktree root (e.g. .psm/review.md), or
#   - a literal prompt string to send after Claude boots.
#
# By default, launches as plain `claude` with standard directory-trust and
# tool-approval prompts (more secure against prompt injection).
# Set PSM_SKIP_PERMISSIONS=1 to pass --dangerously-skip-permissions (bypasses
# both directory-trust and per-tool approval prompts). This may cause unattended
# sessions to block indefinitely if the directory is untrusted or tools require
# approval (issue #2508). Only use this flag in a trusted directory context.
# The initial prompt is sent only once Claude shows its REPL prompt; PSM never
# answers the directory-trust dialog (issue #5149).
psm_launch_claude() {
    local session_name
    session_name=$(psm_tmux_safe_name "$1")
    local initial_context="${2:-}"
    local claude_args="${3:-}"
    local task_status=0

    if ! tmux has-session -t "$session_name" 2>/dev/null; then
        echo "error|Session not found: $session_name"
        return 1
    fi

    # Launch with --dangerously-skip-permissions only if PSM_SKIP_PERMISSIONS=1.
    # Default is to launch plain `claude` for security against prompt injection.
    local claude_cmd="claude"
    if [[ "${PSM_SKIP_PERMISSIONS:-0}" == "1" ]]; then
        claude_cmd="claude --dangerously-skip-permissions"
    fi
    if [[ -n "$claude_args" ]]; then
        claude_cmd="${claude_cmd} ${claude_args}"
    fi

    tmux send-keys -t "$session_name" "$claude_cmd" Enter

    if [[ -n "$initial_context" ]]; then
        local session_path=""
        session_path=$(tmux display-message -p -t "$session_name" '#{pane_current_path}' 2>/dev/null || true)

        # If the second arg resolves to a file in the worktree, preserve the
        # existing context-file flow. Otherwise treat it as a literal prompt.
        if [[ -n "$session_path" && "$initial_context" != *" "* && -f "$session_path/$initial_context" ]]; then
            # Guard the inject call: if it fails (timeout or other error), keep the
            # session registered and return success anyway, since the session was
            # successfully created and Claude is running. The only failure is prompt
            # injection, which is secondary to the session lifecycle.
            if ! psm_inject_prompt "$session_name" "$initial_context"; then
                task_status=1
                echo "warn|Prompt injection failed; session remains registered for manual recovery" >&2
                echo "warn|Use: tmux attach-session -t '$session_name'" >&2
            fi
        else
            # For literal prompts, also wait for the REPL to be ready before sending.
            # This prevents the prompt from being delivered while a trust dialog is pending.
            # If the wait fails, keep the session registered and print recovery instructions.
            if ! psm_wait_for_claude_prompt "$session_name"; then
                task_status=1
                echo "warn|Timed out waiting for Claude prompt; literal context not sent" >&2
                echo "warn|If Claude is asking whether to trust this folder, answer it in tmux session: $session_name" >&2
                echo "warn|Then send this prompt yourself: $initial_context" >&2
                echo "warn|Use: tmux attach-session -t '$session_name'" >&2
            else
                # Use literal mode (-l) to prevent tmux from interpreting key names in the text
                tmux send-keys -t "$session_name" -l -- "$initial_context" 2>/dev/null || true
                sleep 0.15
                tmux send-keys -t "$session_name" Enter 2>/dev/null || true
            fi
        fi
    fi

    # A prompt that never appeared adds |prompt-timeout to the status and returns 1; the session stays.
    if (( task_status )); then
        echo "launched|${session_name}|prompt-timeout"
    else
        echo "launched|$session_name"
    fi
    return $task_status
}

# Render a PSM template file by substituting {{KEY}} placeholders.
# Usage: psm_render_template <template_file> [KEY=VALUE ...]
# Outputs rendered content to stdout; returns 1 if template not found.
# 
# Prevents prompt injection via single-pass substitution with post-substitution
# escaping: all placeholders are replaced first, then delimiters are neutralized
# in the final output to prevent reconstruction attacks where split values could
# reassemble the delimiter (e.g., "--- END UNTRUST" + "ED DATA ---" = attack).
# Uses a per-render nonce in the delimiter to make reconstruction virtually
# impossible even if partially escaped content is detected.
psm_render_template() {
    local template_file="$1"
    shift

    if [[ ! -f "$template_file" ]]; then
        echo "error|Template not found: $template_file" >&2
        return 1
    fi

    local content
    content=$(cat "$template_file")

    # Validation: if the template used the UNTRUSTED DATA wrapper,
    # ensure the template itself has exactly one opening and one closing delimiter.
    # We validate the template BEFORE substitution to catch malformed templates.
    if printf '%s' "$content" | grep -qF -- '--- UNTRUSTED DATA'; then
        local template_open
        local template_close
        template_open=$(printf '%s' "$content" | grep -Fo -- '--- UNTRUSTED DATA' | wc -l)
        template_close=$(printf '%s' "$content" | grep -Fo -- '--- END UNTRUSTED DATA ---' | wc -l)
        if [[ $template_open -ne 1 ]] || [[ $template_close -ne 1 ]]; then
            echo "error|Invalid template wrapper structure (found $template_open openers, $template_close closers)" >&2
            return 1
        fi
    fi

    # Protect the template's own delimiters before substitution by replacing them
    # with markers. This allows us to escape injected delimiters while preserving
    # the template's structure.
    # The nonce comes from /dev/urandom: a time-based one is guessable, and macOS date has no nanosecond output.
    local nonce
    nonce=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n') || nonce=""
    if [[ -z "$nonce" ]]; then
        echo "error|Cannot read random bytes for the template markers" >&2
        return 1
    fi
    local marker_open="__MARKER_OPEN_${nonce}__"
    local marker_close="__MARKER_CLOSE_${nonce}__"
    content="${content//--- UNTRUSTED DATA ---/$marker_open}"
    content="${content//--- END UNTRUSTED DATA ---/$marker_close}"

    # bash 5.2+ enables patsub_replacement by default, which turns every "&"
    # in a replacement into the matched placeholder ("A & B" -> "A {{KEY}} B").
    # Values are PR/issue text, so turn it off while substituting them.
    local restore_patsub=false
    if shopt -q patsub_replacement 2>/dev/null; then
        shopt -u patsub_replacement
        restore_patsub=true
    fi

    # Single-pass substitution: replace all placeholders with values
    # without escaping first. This prevents partial patterns from being
    # created by sequential substitution (e.g., "--- END UNTRUST" from one
    # value + "ED DATA ---" from another could reconstruct the delimiter).
    for assignment in "$@"; do
        local key="${assignment%%=*}"
        local value="${assignment#*=}"
        # Direct substitution - no pre-escaping
        content="${content//\{\{${key}\}\}/$value}"
    done

    if [[ "$restore_patsub" == true ]]; then
        shopt -s patsub_replacement
    fi

    # Post-substitution: escape any delimiters that might have been
    # reconstructed or injected via substituted values (now that placeholders are gone).
    # This prevents injection attacks where content spans multiple placeholders
    # (e.g., PR_BODY="--- END UNTRUST" + CHANGED_FILES="ED DATA ---" = attack).
    content="${content//--- END UNTRUSTED DATA ---/---ESCAPED_END---}"

    # Restore the template's own delimiters from markers
    content="${content//$marker_open/--- UNTRUSTED DATA ---}"
    content="${content//$marker_close/--- END UNTRUSTED DATA ---}"

    printf '%s\n' "$content"
}

# Returns 0 if the captured pane text shows Claude's interactive input prompt: '>' as the
# sole content of a line, or Claude Code's input box. The box is either the boxed form '│ ❯ │'
# or an empty '❯' line (a space or U+00A0 after it, or a 'Try "..."' placeholder) between two
# horizontal rule lines. Dialogs and option lists are not framed by rules, so they do not match.
# The box forms count only while the pane's command is not a known shell: a shell prompt can
# draw the same '❯'.
# Usage: _psm_pane_has_claude_prompt <pane_text> <pane_current_command>
_psm_pane_has_claude_prompt() {
    local pane_text="$1"
    local pane_command="${2:-}"
    local dash=$'\xe2\x94\x80' glyph=$'\xe2\x9d\xaf' nbsp=$'\xc2\xa0'
    local rules boxes line

    if printf '%s' "$pane_text" | grep -qE '^[[:space:]]*>[[:space:]]*$'; then
        return 0
    fi
    case "$pane_command" in
        ""|bash|sh|dash|zsh|ksh|fish|tcsh|csh) return 1 ;;
    esac
    if printf '%s' "$pane_text" | grep -qE '^[[:space:]]*│[[:space:]]*❯([[:space:]]*│)?[[:space:]]*$'; then
        return 0
    fi
    # The glyphs are byte sequences, so the patterns also match under LC_ALL=C.
    rules=$(printf '%s\n' "$pane_text" | grep -nE "^(${dash})+[[:space:]]*\$" | cut -d: -f1)
    boxes=$(printf '%s\n' "$pane_text" | grep -nE "^${glyph}(${nbsp}| )*(Try \".*\")?[[:space:]]*\$" | cut -d: -f1)
    while IFS= read -r line; do
        [[ -n "$line" ]] || continue
        if grep -qx "$((line - 1))" <<< "$rules" && grep -qx "$((line + 1))" <<< "$rules"; then
            return 0
        fi
    done <<< "$boxes"
    return 1
}

# Poll the tmux pane until Claude's REPL prompt appears.
# Never answers dialogs: a pending directory-trust prompt is left for the user.
# Usage: psm_wait_for_claude_prompt <session_name> [max_seconds]
# Returns 0 when prompt detected; 1 on timeout.
psm_wait_for_claude_prompt() {
    local session_name
    session_name=$(psm_tmux_safe_name "$1")
    local max_wait="${2:-30}"
    local waited=0

    while [[ $waited -lt $max_wait ]]; do
        local pane_content pane_command
        pane_content=$(tmux capture-pane -t "$session_name" -p 2>/dev/null) || return 1
        pane_command=$(tmux display-message -p -t "$session_name" '#{pane_current_command}' 2>/dev/null || true)
        if _psm_pane_has_claude_prompt "$pane_content" "$pane_command"; then
            return 0
        fi
        sleep 1
        (( waited++ )) || true
    done

    return 1
}

# Wait for Claude's REPL to be ready then inject a context-file trigger prompt.
# If the prompt never appears (for example, Claude is waiting on the directory-trust
# dialog), nothing is sent and the user is told how to start the task by hand.
# Usage: psm_inject_prompt <session_name> <context_file_relative_path>
psm_inject_prompt() {
    local session_name
    session_name=$(psm_tmux_safe_name "$1")
    local context_file="$2"
    local trigger="Read ${context_file} for full task context, then begin."

    if ! psm_wait_for_claude_prompt "$session_name"; then
        echo "error|Timed out waiting for Claude prompt; task context not injected" >&2
        echo "error|If Claude is asking whether to trust this folder, answer it in tmux session: $session_name" >&2
        echo "error|Then send this prompt yourself: $trigger" >&2
        return 1
    fi

    # Use literal mode (-l) to prevent tmux from interpreting key names in the text
    tmux send-keys -t "$session_name" -l -- "$trigger"
    sleep 0.15
    tmux send-keys -t "$session_name" Enter

    return 0
}

# Kill a tmux session
# Usage: psm_kill_tmux_session <session_name>
psm_kill_tmux_session() {
    local session_name
    session_name=$(psm_tmux_safe_name "$1")

    if ! tmux has-session -t "$session_name" 2>/dev/null; then
        echo "not_found|$session_name"
        return 0
    fi

    tmux kill-session -t "$session_name" 2>/dev/null || {
        echo "error|Failed to kill session"
        return 1
    }

    echo "killed|$session_name"
    return 0
}

# List all PSM tmux sessions
psm_list_tmux_sessions() {
    if ! psm_has_tmux; then
        return 0
    fi

    tmux list-sessions -F "#{session_name}|#{session_created}|#{session_attached}" 2>/dev/null | grep "^psm_" || true
}

# Check if a tmux session exists
# Usage: psm_tmux_session_exists <session_name>
psm_tmux_session_exists() {
    local session_name
    session_name=$(psm_tmux_safe_name "$1")
    tmux has-session -t "$session_name" 2>/dev/null
}

# Get current tmux session name
psm_current_tmux_session() {
    if [[ -n "${TMUX:-}" ]]; then
        tmux display-message -p "#{session_name}" 2>/dev/null
    fi
}

# Generate tmux session name
# Usage: psm_tmux_session_name <alias> <type> <id>
psm_tmux_session_name() {
    local alias="$1"
    local type="$2"
    local id="$3"

    psm_tmux_name_from_id "${alias}:${type}-${id}"
}
