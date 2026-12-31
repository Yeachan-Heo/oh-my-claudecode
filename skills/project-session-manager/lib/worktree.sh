#!/usr/bin/env bash
# PSM Worktree Management

# Validate worktree path is under PSM worktree root before deletion
# Returns 0 if valid, 1 if invalid
# Usage: validate_worktree_path <path>
validate_worktree_path() {
    # Not named `path`: zsh binds that name to PATH, and this library is sourced by bash only.
    local wt_path="$1"
    local worktree_root
    worktree_root=$(psm_get_worktree_root) || return 1

    # Path must exist and be a directory
    if [[ ! -d "$wt_path" ]]; then
        return 1
    fi

    # Resolve to absolute paths for comparison
    local abs_path abs_root
    abs_path=$(cd "$wt_path" 2>/dev/null && pwd) || return 1
    abs_root=$(cd "$worktree_root" 2>/dev/null && pwd) || return 1

    # Check path is under root and doesn't contain ..
    if [[ "$abs_path" != "$abs_root"/* ]] || [[ "$wt_path" == *".."* ]]; then
        echo "error|Invalid worktree path: not under PSM root" >&2
        return 1
    fi
    return 0
}

# Best-effort dependency bootstrap for clean PR review worktrees.
# Reuses the source repo node_modules only when package.json matches exactly.
# This keeps focused test commands like `npm run test:run -- ...` usable
# without forcing a full install in every review worktree.
psm_bootstrap_review_dependencies() {
    local local_repo="$1"
    local worktree_path="$2"

    local source_package_json="${local_repo}/package.json"
    local target_package_json="${worktree_path}/package.json"
    local source_node_modules="${local_repo}/node_modules"
    local target_node_modules="${worktree_path}/node_modules"

    [[ -f "$source_package_json" ]] || return 0
    [[ -f "$target_package_json" ]] || return 0
    [[ -d "$source_node_modules" ]] || return 0
    [[ ! -e "$target_node_modules" ]] || return 0

    cmp -s "$source_package_json" "$target_package_json" || return 0

    ln -s "$source_node_modules" "$target_node_modules" 2>/dev/null || true
    return 0
}

# Copies core.bare and core.worktree from the clone's shared config to config.worktree of its main worktree, the file git
# reads them from once extensions.worktreeConfig is set. Git makes the same move itself: core.bare only when it is true,
# core.worktree whenever it is set. The main worktree's config.worktree is in the common git dir, also when local_repo is
# a linked worktree. The shared config keeps its keys here, and git ignores config.worktree while the extension is off,
# so a failure in this step changes nothing git reads.
# Usage: psm_copy_core_keys_to_worktree_config <local_repo>
psm_copy_core_keys_to_worktree_config() {
    local local_repo="$1"
    local common_dir key value
    common_dir="$(cd "$local_repo" && cd "$(git rev-parse --git-common-dir)" && pwd)" || return 1
    for key in core.bare core.worktree; do
        value="$(git -C "$local_repo" config --local --get "$key" 2>/dev/null)" || continue
        if [[ "$key" == core.bare ]] && [[ "$(git -C "$local_repo" config --local --type=bool --get "$key" 2>/dev/null)" != true ]]; then
            continue
        fi
        git config --file "${common_dir}/config.worktree" "$key" "$value" || return 1
    done
    return 0
}

# Removes from the clone's shared config the keys that psm_copy_core_keys_to_worktree_config copied. Each key it removes
# is remembered with its value in PSM_REMOVED_CORE_KEYS as flat key, value pairs, so psm_restore_core_keys puts back
# exactly those keys. A call that removes nothing leaves the array empty.
# Usage: psm_remove_copied_core_keys <local_repo>
psm_remove_copied_core_keys() {
    local local_repo="$1"
    local key value
    PSM_REMOVED_CORE_KEYS=()
    for key in core.bare core.worktree; do
        value="$(git -C "$local_repo" config --local --get "$key" 2>/dev/null)" || continue
        if [[ "$key" == core.bare ]] && [[ "$(git -C "$local_repo" config --local --type=bool --get "$key" 2>/dev/null)" != true ]]; then
            continue
        fi
        git -C "$local_repo" config --local --unset "$key" || return 1
        PSM_REMOVED_CORE_KEYS+=("$key" "$value")
    done
    return 0
}

# Puts back into the clone's shared config the keys that psm_remove_copied_core_keys removed, with the values it
# remembered, and only those keys: a key that is present again is left alone. Restores nothing when that call removed
# nothing. Used after a failed disable, so the keys stay readable once the extension is switched off again.
# Usage: psm_restore_core_keys <local_repo>
psm_restore_core_keys() {
    local local_repo="$1"
    local i key
    for ((i = 0; i < ${#PSM_REMOVED_CORE_KEYS[@]}; i += 2)); do
        key="${PSM_REMOVED_CORE_KEYS[i]}"
        git -C "$local_repo" config --local --get "$key" >/dev/null 2>&1 && continue
        git -C "$local_repo" config --local "$key" "${PSM_REMOVED_CORE_KEYS[i + 1]}" || return 1
    done
    PSM_REMOVED_CORE_KEYS=()
    return 0
}

# Adds PSM's own files to info/exclude in the clone's common git dir, which every worktree of the clone reads: .psm/,
# .psm-session.json and the node_modules link. Without it those files make a worktree dirty, and cleanup and kill keep it.
# Usage: psm_exclude_psm_files <local_repo>
psm_exclude_psm_files() {
    local local_repo="$1"
    local common_dir exclude pattern
    common_dir="$(cd "$local_repo" && cd "$(git rev-parse --git-common-dir)" && pwd)" || return 1
    mkdir -p "${common_dir}/info" || return 1
    exclude="${common_dir}/info/exclude"
    for pattern in /.psm/ /.psm-session.json /node_modules; do
        grep -qxF "$pattern" "$exclude" 2>/dev/null && continue
        # A last line without its newline would fuse with the pattern: a user's `.env` becomes `.env/.psm/`.
        if [[ -s "$exclude" ]] && [[ -n "$(tail -c 1 "$exclude")" ]]; then
            printf '\n' >> "$exclude" || return 1
        fi
        printf '%s\n' "$pattern" >> "$exclude" || return 1
    done
    return 0
}

# Turns off the PR-tree hooks for one review worktree, for good. The clone gets extensions.worktreeConfig, which lets
# the worktree hold its own core.hooksPath=/dev/null; git reads it for every later command run in that worktree. The
# clone's own core.hooksPath is not changed. Git's messages go to /dev/null: the caller reads the stdout of this library.
# Usage: psm_disable_worktree_hooks <local_repo> <worktree_path>
psm_disable_worktree_hooks() {
    local local_repo="$1"
    local worktree_path="$2"
    local ext enabled_by_psm=0

    # Keys remembered by an earlier call must not be restored by this one: a failure before the removal restores nothing.
    PSM_REMOVED_CORE_KEYS=()
    ext="$(git -C "$local_repo" config --local --type=bool --get extensions.worktreeConfig 2>/dev/null)" || ext=""
    if [[ "$ext" != true ]]; then
        enabled_by_psm=1
    fi

    # Order: copy the core keys, enable the extension, set the worktree's hooksPath, then drop the copied keys from the
    # shared config. Git reads a core key from the shared config until the extension is on, so the copy comes first.
    if psm_copy_core_keys_to_worktree_config "$local_repo" \
        && git -C "$local_repo" config extensions.worktreeConfig true >/dev/null 2>&1 \
        && git -C "$worktree_path" config --worktree core.hooksPath /dev/null >/dev/null 2>&1 \
        && psm_remove_copied_core_keys "$local_repo"; then
        return 0
    fi

    # Failed: the keys go back to the shared config first, then the extension is switched off if PSM switched it on.
    psm_restore_core_keys "$local_repo" >/dev/null 2>&1 || true
    if [[ "$enabled_by_psm" == 1 ]]; then
        git -C "$local_repo" config --local --unset extensions.worktreeConfig >/dev/null 2>&1 || true
    fi
    return 1
}

# Returns 0 when option $2 of interpreter $1 takes the next word as its operand. In a cluster of short options (perl -wI DIR)
# the operand is the next word when the letter that takes one is the last letter; an operand written in the cluster (-Idir) leaves none.
psm_option_takes_operand() {
    local interp="$1" opt="$2" rest ch
    case "$interp:$opt" in
        bash:--rcfile|bash:--init-file|node:--require|node:--import) return 0 ;;
    esac
    case "$opt" in
        -[!-]*) ;;
        *) return 1 ;;
    esac
    rest="${opt#-}"
    while [[ -n "$rest" ]]; do
        ch="${rest:0:1}"
        rest="${rest:1}"
        case "$interp:-$ch" in
            perl:-I|ruby:-I|ruby:-r|node:-r|python*:-W|python*:-X)
                [[ -z "$rest" ]]
                return
                ;;
        esac
    done
    return 1
}

# Returns 0 when word $1 of a command is a relative path. A plain word is relative when it has a '/' and does not start with '/' or '~'.
# The one exception is PATH=... in front of the command (argument $2 is 1: an assignment, or a word after env): it is relative when one of its
# ':' entries is empty or does not start with '/'. A PATH with a character outside [A-Za-z0-9_./:=+-] also goes to the plain rule.
# Any other word, and PATH=... given to the command as an operand (. PATH=/x/f, nice PATH=/x/f), is checked by the plain rule.
# So PYTHONPATH=/opt/x is relative.
psm_word_is_relative() {
    local word="$1" prefix="$2" rest
    if [[ "$prefix" == 1 && "$word" == PATH=* ]]; then
        rest=":${word#PATH=}:"
        [[ "$rest" == *:[!/]* ]] && return 0
        [[ "$word" != *[!A-Za-z0-9_./:=+-]* ]] && return 1
    fi
    [[ "$word" == */* && "$word" != /* && "$word" != '~'* ]]
}

# Prints the key of the first smudge, clean or process filter of the clone whose command has a relative path, and returns 0; returns 1
# when none has. worktree add runs the smudge and process filters on the PR tree (it skips only the hooks), and git status in that worktree
# runs the clean filter, so a relative command is a file of the PR.
# A word of the command counts as relative as psm_word_is_relative decides. A command that starts with env or NAME=value and has a quote
# or a backslash is refused, because the word split cannot see the bounds of its arguments. A command whose first word is an interpreter
# (sh, bash, dash, zsh, python, python3, python3.*, node, perl, ruby), after any env with its options and NAME=value words, is also relative
# when its first argument that is not an option is relative, because the interpreter runs that file. An absolute operand of an option that
# takes one (perl and ruby -I, ruby -r, node -r, --require, --import, python -W, -X, bash --rcfile, --init-file, also as the last letter of
# a cluster such as perl -wI) is skipped, since it names a directory, a preload or an rcfile,
# and the script after it is checked. A relative operand is refused: python3 -c 'import json' runs a json.py of the PR, because python3 -c
# looks for modules in the work tree first.
# Usage: psm_relative_filter <local_repo>
psm_relative_filter() {
    local local_repo="$1"
    local entry key value word interp arg i first k rest ch consumed_next head
    local -a words=()
    while IFS= read -r -d '' entry; do
        [[ "$entry" == *$'\n'* ]] || continue
        key="${entry%%$'\n'*}"
        value="${entry#*$'\n'}"
        read -r -d '' -a words <<< "$value" || true
        (( ${#words[@]} )) || continue
        for i in "${!words[@]}"; do
            words[i]="${words[i]//[\"\']/}"
        done
        # Word splitting cannot see the bounds of a quoted argument, so a quoted env or NAME=value command is refused rather than parsed.
        head="${words[0]//\\/}"
        if [[ "${head##*/}" == env || "$head" == *=* ]]; then
            case "$value" in
                *\'*|*\"*|*\\*)
                    printf '%s\n' "$key"
                    return 0
                    ;;
            esac
        fi
        # env options, operands, and NAME=value words in front of the interpreter do not change what runs:
        # env [OPTION]... [-] [NAME=VALUE]... [COMMAND [ARG]...]
        first=0
        while (( first < ${#words[@]} )); do
            word="${words[first]}"
            if [[ "${word##*/}" == *=* || "$word" == PATH=* ]]; then
                first=$((first + 1))
                continue
            fi
            word="${word##*/}"
            [[ "$word" == env ]] || break
            first=$((first + 1))
            while (( first < ${#words[@]} )); do
                arg="${words[first]}"
                case "$arg" in
                    -) first=$((first + 1)) ;;
                    --) first=$((first + 1)); [[ "${words[first]-}" == - ]] && first=$((first + 1)); break ;;
                    --ignore-environment|--null|--debug|--list-signal-handling|--block-signal|--default-signal|--ignore-signal|--help|--version)
                        first=$((first + 1)) ;;
                    --unset|--chdir)
                        first=$((first + 2)) ;;
                    --unset=*|--chdir=*|--block-signal=*|--default-signal=*|--ignore-signal=*)
                        first=$((first + 1)) ;;
                    --split-string|--split-string=*)
                        # The operand is a command line of its own; the word split cannot tell its words apart.
                        printf '%s\n' "$key"
                        return 0
                        ;;
                    --*)
                        # An unknown option makes env refuse the command; refuse the review rather than guess.
                        printf '%s\n' "$key"
                        return 0
                        ;;
                    -*)
                        # Short options can cluster; -u, -C and -S take an operand.
                        rest="${arg#-}"
                        consumed_next=0
                        while [[ -n "$rest" ]]; do
                            ch="${rest:0:1}"
                            rest="${rest:1}"
                            case "$ch" in
                                i|0|v) ;;
                                u|C)
                                    if [[ -z "$rest" ]]; then consumed_next=1; fi
                                    rest=""
                                    ;;
                                *)
                                    printf '%s\n' "$key"
                                    return 0
                                    ;;
                            esac
                        done
                        first=$((first + 1 + consumed_next))
                        ;;
                    *=*)
                        # NAME=VALUE before the command; option-like words were handled above.
                        first=$((first + 1)) ;;
                    *)
                        # The command env runs.
                        break
                        ;;
                esac
            done
        done
        # Every word is checked. The words before the command (assignments, env and its options) take the PATH exception, the rest the plain rule.
        for (( i = 0; i < ${#words[@]}; i++ )); do
            if psm_word_is_relative "${words[i]}" "$(( i < first ))"; then
                printf '%s\n' "$key"
                return 0
            fi
        done
        (( first < ${#words[@]} )) || continue
        interp="${words[first]##*/}"
        case "$interp" in
            sh|bash|dash|zsh|python|python3|python3.*|node|perl|ruby) ;;
            *) continue ;;
        esac
        for (( k = first + 1; k < ${#words[@]}; k++ )); do
            arg="${words[k]}"
            [[ "$arg" == -* ]] && continue
            if [[ "$arg" != /* && "$arg" != '~'* ]]; then
                printf '%s\n' "$key"
                return 0
            fi
            # An absolute operand of an option that takes one (perl -I dir, node -r preload.js) is not the script: keep looking.
            psm_option_takes_operand "$interp" "${words[k - 1]}" && continue
            break
        done
    done < <(git -C "$local_repo" config -z --get-regexp '^filter\..+\.(smudge|clean|process)$' 2>/dev/null)
    return 1
}

# Create a worktree for PR review
# Usage: psm_create_pr_worktree <local_repo> <alias> <pr_number> <pr_branch> [assessed_sha] [skip_deps 0|1]
# skip_deps 1 leaves the source node_modules out of the worktree (PR code must not reach host dependencies).
# The review worktree never gets a hook from the PR tree, see psm_disable_worktree_hooks.
psm_create_pr_worktree() {
    local local_repo="$1"
    local alias="$2"
    local pr_number="$3"
    local pr_branch="$4"
    # The head SHA the precheck assessed; empty when the precheck did not run. The fetched head must be that commit.
    local assessed_sha="${5:-}"
    local skip_deps="${6:-0}"

    local worktree_root
    worktree_root=$(psm_get_worktree_root) || return 1
    local worktree_path="${worktree_root}/${alias}/pr-${pr_number}"

    # Check if worktree already exists
    if [[ -d "$worktree_path" ]]; then
        echo "exists|$worktree_path"
        return 1
    fi

    # Ensure parent directory exists
    mkdir -p "${worktree_root}/${alias}"

    cd "$local_repo" || return 1

    psm_exclude_psm_files "$local_repo" || {
        echo "error|could not write info/exclude of the clone"
        return 1
    }

    # worktree add runs the clone's smudge and process filters on the PR tree, and git status later runs its clean filter there.
    # A relative command would be a file of that tree.
    local relative_key=""
    if relative_key="$(psm_relative_filter "$local_repo")"; then
        echo "error|A git filter (${relative_key}) uses a relative path, or a quote or backslash in a command that starts with env or NAME=value, and would run code from the PR; review refused."
        return 1
    fi

    # Fetch the PR branch
    git fetch origin "pull/${pr_number}/head:psm-pr-${pr_number}-review" >/dev/null 2>&1 || {
        echo "error|Failed to fetch PR #${pr_number}"
        return 1
    }

    if [[ -n "$assessed_sha" ]]; then
        local fetched_sha
        fetched_sha=$(git rev-parse --verify --quiet "psm-pr-${pr_number}-review^{commit}") || fetched_sha=""
        if [[ "$fetched_sha" != "$assessed_sha" ]]; then
            git branch -D "psm-pr-${pr_number}-review" >/dev/null 2>&1 || true
            echo "error|PR #${pr_number} head moved after the precheck (assessed ${assessed_sha}, fetched ${fetched_sha:-none}); review stopped"
            return 1
        fi
    fi

    # Create worktree. The add runs with core.hooksPath=/dev/null, and the worktree then gets its own
    # core.hooksPath=/dev/null before any other command runs in it.
    git -c core.hooksPath=/dev/null worktree add "$worktree_path" "psm-pr-${pr_number}-review" >/dev/null 2>&1 || {
        echo "error|Failed to create worktree"
        return 1
    }
    if ! psm_disable_worktree_hooks "$local_repo" "$worktree_path"; then
        psm_discard_new_worktree "$local_repo" "$worktree_path" >/dev/null 2>&1 || true
        git -C "$local_repo" branch -D "psm-pr-${pr_number}-review" >/dev/null 2>&1 || true
        echo "error|review refused: could not turn off the PR-tree hooks in the review worktree"
        return 1
    fi

    # info/exclude hides only untracked files. A tracked .psm/ would be overwritten by the review context and stay dirty.
    if [[ -n "$(git -C "$worktree_path" ls-files -- .psm)" ]]; then
        psm_discard_new_worktree "$local_repo" "$worktree_path" >/dev/null 2>&1 || true
        git -C "$local_repo" branch -D "psm-pr-${pr_number}-review" >/dev/null 2>&1 || true
        echo "error|This PR tracks files under .psm/; review refused."
        return 1
    fi

    if [[ "$skip_deps" != "1" ]]; then
        psm_bootstrap_review_dependencies "$local_repo" "$worktree_path"
    fi

    echo "created|$worktree_path"
    return 0
}

# Create a worktree for issue fix
# Usage: psm_create_issue_worktree <local_repo> <alias> <issue_number> <slug> <base_branch>
psm_create_issue_worktree() {
    local local_repo="$1"
    local alias="$2"
    local issue_number="$3"
    local slug="$4"
    local base_branch="${5:-main}"

    local worktree_root
    worktree_root=$(psm_get_worktree_root) || return 1
    local worktree_path="${worktree_root}/${alias}/issue-${issue_number}"
    local branch_name="fix/${issue_number}-${slug}"

    # Check if worktree already exists
    if [[ -d "$worktree_path" ]]; then
        echo "exists|$worktree_path|$branch_name"
        return 1
    fi

    mkdir -p "${worktree_root}/${alias}"

    cd "$local_repo" || return 1

    psm_exclude_psm_files "$local_repo" || {
        echo "error|could not write info/exclude of the clone"
        return 1
    }

    # Fetch latest from origin
    git fetch origin "$base_branch" >/dev/null 2>&1 || {
        echo "error|Failed to fetch $base_branch"
        return 1
    }

    # Create and checkout new branch
    git branch "$branch_name" "origin/$base_branch" >/dev/null 2>&1 || {
        # Branch might already exist
        true
    }

    # Create worktree
    git worktree add "$worktree_path" "$branch_name" >/dev/null 2>&1 || {
        echo "error|Failed to create worktree"
        return 1
    }

    echo "created|$worktree_path|$branch_name"
    return 0
}

# Create a worktree for feature development
# Usage: psm_create_feature_worktree <local_repo> <alias> <feature_name> <base_branch>
psm_create_feature_worktree() {
    local local_repo="$1"
    local alias="$2"
    local feature_name="$3"
    local base_branch="${4:-main}"

    local worktree_root
    worktree_root=$(psm_get_worktree_root) || return 1
    local safe_name=$(psm_sanitize "$feature_name")
    local worktree_path="${worktree_root}/${alias}/feat-${safe_name}"
    local branch_name="feature/${safe_name}"

    # Check if worktree already exists
    if [[ -d "$worktree_path" ]]; then
        echo "exists|$worktree_path|$branch_name"
        return 1
    fi

    mkdir -p "${worktree_root}/${alias}"

    cd "$local_repo" || return 1

    psm_exclude_psm_files "$local_repo" || {
        echo "error|could not write info/exclude of the clone"
        return 1
    }

    # Fetch latest
    git fetch origin "$base_branch" >/dev/null 2>&1 || {
        echo "error|Failed to fetch $base_branch"
        return 1
    }

    # Create branch
    git branch "$branch_name" "origin/$base_branch" >/dev/null 2>&1 || true

    # Create worktree
    git worktree add "$worktree_path" "$branch_name" >/dev/null 2>&1 || {
        echo "error|Failed to create worktree"
        return 1
    }

    echo "created|$worktree_path|$branch_name"
    return 0
}

# Write the output of a command to a file inside a worktree. The worktree comes
# from a pull request, so its .psm directory or the target file may be a symlink
# pointing outside the repo, or a directory may sit where the file goes.
#
# Usage: psm_write_worktree_file <worktree_path> <relative_path> <command> [args...]
#
# Returns 3 (after printing error|...) when a symlink or file sits where the
# directory must be, or a directory sits where the file must be; nothing is
# written then. Returns 1 when the command or the write fails. Otherwise the
# output goes to a temp file in the target directory and is moved over the
# target. A symlink at the target is replaced, never written through.
psm_write_worktree_file() {
    local worktree_path="$1"
    local rel_path="$2"
    shift 2

    local dir="$worktree_path"
    if [[ "$rel_path" == */* ]]; then
        dir="${worktree_path}/${rel_path%/*}"
        if [[ -L "$dir" || ( -e "$dir" && ! -d "$dir" ) ]]; then
            echo "error|Refusing to write ${rel_path}: ${rel_path%/*} is a symlink or file in the worktree" >&2
            return 3
        fi
        mkdir -p -- "$dir" || return 1
    fi

    local target="${worktree_path}/${rel_path}"
    if [[ -d "$target" && ! -L "$target" ]]; then
        echo "error|Refusing to write ${rel_path}: a directory is in its place" >&2
        return 3
    fi

    local tmp rc=0
    tmp=$(mktemp "${dir}/.${rel_path##*/}.XXXXXX") || return 1
    "$@" > "$tmp" || rc=$?
    if [[ $rc -eq 0 && -L "$target" ]]; then
        rm -f -- "$target" || rc=$?
    fi
    if [[ $rc -eq 0 ]]; then
        mv -f -- "$tmp" "$target" || rc=$?
    fi
    if [[ $rc -ne 0 ]]; then
        rm -f -- "$tmp"
        return 1
    fi
    return 0
}

# Remove a worktree
# Usage: psm_remove_worktree <local_repo> <worktree_path>
psm_remove_worktree() {
    local local_repo="$1"
    local worktree_path="$2"
    local status_out

    if [[ ! -d "$worktree_path" ]]; then
        echo "not_found|$worktree_path"
        return 1
    fi

    # Check for uncommitted changes, untracked and ignored files included, whatever the user's status.showUntrackedFiles
    # says. An ignored path is user work unless PSM wrote it: psm_exclude_psm_files lists those paths in info/exclude.
    # Rebuildable output does not block: node_modules at any depth, and dist, build, coverage, .turbo, .next, .omc at the
    # root. git removes it together with the worktree.
    # A status that git cannot read is a refusal, not a clean tree. git -C keeps the caller's working directory.
    if [[ -d "$worktree_path/.git" ]] || [[ -f "$worktree_path/.git" ]]; then
        if ! status_out=$(git -C "$worktree_path" status --porcelain --ignored=matching --untracked-files=normal 2>/dev/null); then
            echo "error|git status failed in $worktree_path"
            return 1
        fi
        local -a blocking=()
        local entry entry_path i listed=""
        while IFS= read -r entry; do
            [[ -z "$entry" ]] && continue
            if [[ "$entry" == "!! "* ]]; then
                entry_path="${entry#!! }"
                entry_path="${entry_path%/}"
                case "$entry_path" in
                    .psm | .psm-session.json) continue ;;
                    node_modules | */node_modules | dist | build | coverage | .turbo | .next | .omc) continue ;;
                esac
            else
                entry_path="${entry:3}"
            fi
            blocking+=("$entry_path")
        done <<< "$status_out"
        if [[ ${#blocking[@]} -gt 0 ]]; then
            for ((i = 0; i < ${#blocking[@]} && i < 5; i++)); do
                listed+="${blocking[i]}, "
            done
            echo "kept ${worktree_path}: ${#blocking[@]} path(s) with changes or ignored user files: ${listed%, }" >&2
            echo "Move those paths out of the worktree, or remove the worktree by hand: git worktree remove --force ${worktree_path}" >&2
            echo "dirty|$worktree_path"
            return 1
        fi
    fi

    cd "$local_repo" || return 1

    # Validate path is under PSM worktree root before any deletion
    if validate_worktree_path "$worktree_path"; then
        # No --force and no rm -rf: git refuses a locked worktree, and a refusal of git is reported, not overridden.
        git worktree remove "$worktree_path" 2>/dev/null || {
            echo "error|git worktree remove refused: $worktree_path"
            return 1
        }
    else
        echo "error|Refusing to delete path outside worktree root: $worktree_path" >&2
        return 1
    fi

    echo "removed|$worktree_path"
    return 0
}

# Removes the review worktree of one PR and its local review branch, so the next fetch takes the PR head as it is now. A
# worktree that psm_remove_worktree keeps (dirty, locked or unreadable) stops the reset before the branch is touched.
# Usage: psm_reset_review_worktree <local_repo> <worktree_path> <pr_number>
psm_reset_review_worktree() {
    local local_repo="$1"
    local worktree_path="$2"
    local pr_number="$3"
    local branch="psm-pr-${pr_number}-review"

    if [[ ! "$pr_number" =~ ^[1-9][0-9]*$ ]]; then
        echo "error|Invalid PR number for the review reset: ${pr_number}" >&2
        return 1
    fi
    if [[ -d "$worktree_path" ]]; then
        psm_remove_worktree "$local_repo" "$worktree_path" || return 1
    fi
    if git -C "$local_repo" show-ref --verify --quiet "refs/heads/${branch}"; then
        git -C "$local_repo" branch -D "$branch" >/dev/null 2>&1 || {
            echo "error|could not delete branch ${branch}" >&2
            return 1
        }
    fi
    return 0
}

# Prints a directory's path with symlinks resolved (pwd -P); the path as given when it is missing.
# Usage: psm_resolve_dir <dir>
psm_resolve_dir() {
    (cd -- "$1" 2>/dev/null && pwd -P) || printf '%s\n' "$1"
}

# Remove a worktree that the current call created and then refused to use. Call it
# only for a worktree this call created: the refusal happens before any write, so the
# checkout and the node_modules link from psm_bootstrap_review_dependencies are all
# that is in it. Untracked files are removed with it; a link is removed as a link and
# its target (the source repo's node_modules) is never followed.
# Usage: psm_discard_new_worktree <local_repo> <worktree_path>
psm_discard_new_worktree() {
    local local_repo="$1"
    local worktree_path="$2"

    validate_worktree_path "$worktree_path" || return 1

    cd "$local_repo" || return 1
    if ! git worktree remove --force "$worktree_path" >/dev/null 2>&1; then
        # Match the administrative entries while the worktree directory still exists, so both
        # sides of the comparison are resolved with pwd -P. Entries of other worktrees stay.
        # `git worktree prune` is not used: it would also drop the entries of worktrees whose
        # directories are temporarily missing.
        local wanted_gitdir admin_dir recorded dir
        local -a stale_admin=()
        wanted_gitdir="$(psm_resolve_dir "$worktree_path")/.git"
        for admin_dir in "$(git rev-parse --git-common-dir)"/worktrees/*; do
            [[ -f "$admin_dir/gitdir" ]] || continue
            recorded="$(<"$admin_dir/gitdir")"
            dir="$(psm_resolve_dir "$(dirname -- "$recorded")")"
            if [[ "$dir/.git" == "$wanted_gitdir" ]]; then
                stale_admin+=("$admin_dir")
            fi
        done
        rm -rf -- "$worktree_path" || return 1
        if (( ${#stale_admin[@]} )); then
            rm -rf -- "${stale_admin[@]}"
        fi
    fi

    echo "removed|$worktree_path"
    return 0
}

# List all PSM worktrees
psm_list_worktrees() {
    local worktree_root
    worktree_root=$(psm_get_worktree_root) || return 1

    if [[ ! -d "$worktree_root" ]]; then
        return 0
    fi

    find "$worktree_root" -mindepth 2 -maxdepth 2 -type d 2>/dev/null | while read -r dir; do
        local alias=$(basename "$(dirname "$dir")")
        local name=$(basename "$dir")
        echo "${alias}:${name}|${dir}"
    done
}
