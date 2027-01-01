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
# or a backslash is refused, because the word split cannot see the bounds of its arguments. A command with a command substitution ($( or
# a backtick) is refused too, because the word split cannot see what it runs. A word that is an interpreter (sh, bash,
# dash, zsh, python, python3, python3.*, node, perl, ruby) is also relative when its first argument that is not an option is relative,
# because the interpreter runs that file. The interpreter may be the first word, or come later behind env, a wrapper such as nice or
# timeout, or a shell word, so every word is looked at as a possible interpreter. An absolute operand of an option that
# takes one (perl and ruby -I, ruby -r, node -r, --require, --import, python -W, -X, bash --rcfile, --init-file, also as the last letter of
# a cluster such as perl -wI) is skipped, since it names a directory, a preload or an rcfile,
# and the script after it is checked. A relative operand is refused: python3 -c 'import json' runs a json.py of the PR, because python3 -c
# looks for modules in the work tree first.
# Usage: psm_relative_filter <local_repo>
psm_relative_filter() {
    local local_repo="$1"
    local entry key value word interp arg i first k s rest ch consumed_next head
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
        # A command substitution runs a command that the word split cannot see, so the filter is refused whatever its words are.
        case "$value" in
            *'$('*|*'`'*)
                printf '%s\n' "$key"
                return 0
                ;;
        esac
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
        for (( s = first; s < ${#words[@]}; s++ )); do
            interp="${words[s]##*/}"
            case "$interp" in
                sh|bash|dash|zsh|python|python3|python3.*|node|perl|ruby) ;;
                *) continue ;;
            esac
            for (( k = s + 1; k < ${#words[@]}; k++ )); do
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
        done
    done < <(git -C "$local_repo" config -z --get-regexp '^filter\..+\.(smudge|clean|process)$' 2>/dev/null)
    return 1
}

# Lowercase copy of a string. GitHub names are ASCII, so tr is enough.
# Usage: psm_lower <text>
psm_lower() {
    printf '%s\n' "$1" | tr '[:upper:]' '[:lower:]'
}

# Prints owner/repo of a github.com address (https, git@ or ssh://git@), and returns 1 for any other address.
# Usage: psm_github_repo_of <address>
psm_github_repo_of() {
    local address="$1" rest
    local github_re='^(https?://([^/@]+@)?github\.com/|git@github\.com:|ssh://git@github\.com(:[0-9]+)?/)(.+)$'
    local repo_re='^([A-Za-z0-9_.-]+)/([A-Za-z0-9_.-]+)$'
    [[ "$address" =~ $github_re ]] || return 1
    rest="${BASH_REMATCH[4]%/}"
    rest="${rest%.git}"
    [[ "$rest" =~ $repo_re ]] || return 1
    printf '%s/%s\n' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}"
}

# Prints the address of remote <name> that is on GitHub: its url as configured when that names GitHub, else the url git
# resolves with url.<base>.insteadOf when that names GitHub. Returns 1 when neither does, or when there is no such remote.
# Usage: psm_remote_github_url <local_repo> <name>
psm_remote_github_url() {
    local local_repo="$1" name="$2" raw="" resolved=""
    raw=$(git -C "$local_repo" config --get "remote.${name}.url" 2>/dev/null) || raw=""
    if [[ -n "$raw" ]] && psm_github_repo_of "$raw" >/dev/null; then
        printf '%s\n' "$raw"
        return 0
    fi
    resolved=$(git -C "$local_repo" remote get-url -- "$name" 2>/dev/null) || return 1
    psm_github_repo_of "$resolved" >/dev/null || return 1
    printf '%s\n' "$resolved"
}

# Prints the owner/repo that remote <name> fetches from, see psm_remote_github_url. Returns 1 when it is not on GitHub.
# Usage: psm_remote_github_repo <local_repo> <name>
psm_remote_github_repo() {
    local url=""
    url=$(psm_remote_github_url "$1" "$2") || return 1
    psm_github_repo_of "$url"
}

# Prints the name of the first remote that fetches from GitHub repository <owner/repo>, and returns 1 when none does.
# Remotes that teleport gives to a pull request's push target (omc-pr-<n>) are skipped.
# Usage: psm_matching_github_remote <local_repo> <owner/repo>
psm_matching_github_remote() {
    local local_repo="$1" target="$2" name="" github="" wanted=""
    wanted="$(psm_lower "$target")"
    while IFS= read -r name; do
        [[ "$name" =~ ^omc-pr-[0-9]+$ ]] && continue
        if github=$(psm_remote_github_repo "$local_repo" "$name") && [[ "$(psm_lower "$github")" == "$wanted" ]]; then
            printf '%s\n' "$name"
            return 0
        fi
    done < <(git -C "$local_repo" remote 2>/dev/null)
    return 1
}

# Prints the GitHub address of <owner/repo>. It uses origin's transport: SSH when origin is an SSH address on github.com.
# The address git resolves for origin (insteadOf applied) decides; the configured one is read only when that does not name GitHub.
# Usage: psm_github_address <local_repo> <owner/repo>
psm_github_address() {
    local local_repo="$1" target="$2" prefix="https://github.com/" url=""
    local ssh_re='^(git@github\.com:|ssh://git@github\.com(:[0-9]+)?/)'
    url=$(git -C "$local_repo" remote get-url -- origin 2>/dev/null) || url=""
    if ! psm_github_repo_of "$url" >/dev/null; then
        url=$(git -C "$local_repo" config --get remote.origin.url 2>/dev/null) || url=""
    fi
    if [[ "$url" =~ $ssh_re ]]; then
        prefix="${BASH_REMATCH[1]}"
    fi
    printf '%s%s.git\n' "$prefix" "$target"
}

# Prints a remote name, or an address, that fetches GitHub repository <owner/repo>. Only for fetching.
# A remote that already fetches from it gives its name. Without one, origin is used when origin is not on GitHub, and
# otherwise the GitHub address of the repository.
# Usage: psm_remote_for_repo <local_repo> <owner/repo>
psm_remote_for_repo() {
    local local_repo="$1" target="$2" name=""
    if [[ ! "$target" =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$ ]]; then
        echo origin
        return 0
    fi
    if name=$(psm_matching_github_remote "$local_repo" "$target"); then
        printf '%s\n' "$name"
        return 0
    fi
    if ! psm_remote_github_repo "$local_repo" origin >/dev/null; then
        echo origin
        return 0
    fi
    psm_github_address "$local_repo" "$target"
}

# Whether <address> names GitHub repository <owner/repo>, as written or as git resolves it with insteadOf. Nothing is fetched.
# Usage: psm_address_names_target <local_repo> <address> <owner/repo>
psm_address_names_target() {
    local local_repo="$1" address="$2" target="$3" resolved="" github=""
    if github=$(psm_github_repo_of "$address") && [[ "$(psm_lower "$github")" == "$(psm_lower "$target")" ]]; then
        return 0
    fi
    resolved=$(git -C "$local_repo" ls-remote --get-url -- "$address" 2>/dev/null) || return 1
    github=$(psm_github_repo_of "$resolved") || return 1
    [[ "$(psm_lower "$github")" == "$(psm_lower "$target")" ]]
}

# The address without the user name and password of an http(s) or ssh URL. Credentials stay with the credential helper.
# Usage: psm_without_credentials <address>
psm_without_credentials() {
    local address="$1"
    if [[ "$address" =~ ^(https?://)[^/]*@(.*)$ ]]; then
        printf '%s%s\n' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}"
    elif [[ "$address" =~ ^(ssh://[^/:@]+):[^/@]*@(.*)$ ]]; then
        printf '%s@%s\n' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}"
    else
        printf '%s\n' "$address"
    fi
}

# Prints the address that a push to <owner/repo> goes to. It is always an address, never a remote name. A remote that
# already fetches from the repository gives its pushurl when it has one, else its url, and the address must name the
# repository. git pushes to the pushurl only, so a pushurl that does not name it is not bypassed: nothing is printed and
# the function returns 1. Without such a remote, the GitHub address of the repository is printed.
# Usage: psm_push_url_for_repo <local_repo> <owner/repo>
psm_push_url_for_repo() {
    local local_repo="$1" target="$2" name="" key="url" address=""
    if name=$(psm_matching_github_remote "$local_repo" "$target"); then
        if git -C "$local_repo" config --get-all "remote.${name}.pushurl" >/dev/null 2>&1; then
            key=pushurl
        fi
        while IFS= read -r address; do
            if psm_address_names_target "$local_repo" "$address" "$target"; then
                printf '%s\n' "$address"
                return 0
            fi
        done < <(git -C "$local_repo" config --get-all "remote.${name}.${key}" 2>/dev/null)
        if [[ "$key" == pushurl ]]; then
            echo "Remote ${name} has a pushurl that does not point to ${target}." >&2
            return 1
        fi
    fi
    psm_github_address "$local_repo" "$target"
}

# Prints true or false for the account's push permission on <owner/repo>, or unknown when gh cannot say.
# Usage: psm_repo_push_access <owner/repo>
psm_repo_push_access() {
    local repository="$1" answer=""
    answer=$(gh api "repos/${repository}" --jq '.permissions.push' 2>/dev/null) || {
        echo unknown
        return 0
    }
    if [[ "$answer" == true ]]; then
        echo true
    else
        echo false
    fi
}

# Points `git push` in a pull request's review worktree at the repository that takes its fixes. Pushes nothing.
# The data comes from pr_json, the output of gh pr view --json. Refusals and successes are reported on stderr. A refusal
# sets no push target, and the function always returns 0, so the review goes on.
# Usage: psm_set_pr_push_target <local_repo> <pr_number> <local_branch> <pr_json>
psm_set_pr_push_target() {
    local local_repo="$1" pr_number="$2" local_branch="$3" pr_json="$4"
    local repo_re='^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'
    local cross="" maintainer="false" head_owner="" head_name="" head_branch="" url="" target=""
    local repository="" access="" remote="" address="" existing="" previous_push="" previous_branch=""

    # Without isCrossRepository as a boolean there is no head to push to: nothing is set and nothing is reported.
    cross=$(jq -r 'if (.isCrossRepository | type) == "boolean" then (.isCrossRepository | tostring) else "" end' <<< "$pr_json" 2>/dev/null) || cross=""
    if [[ "$cross" != true && "$cross" != false ]]; then
        return 0
    fi
    maintainer=$(jq -r 'if (.maintainerCanModify | type) == "boolean" then (.maintainerCanModify | tostring) else "false" end' <<< "$pr_json" 2>/dev/null) || maintainer="false"
    head_owner=$(jq -r '.headRepositoryOwner.login // empty' <<< "$pr_json" 2>/dev/null) || head_owner=""
    head_name=$(jq -r '.headRepository.name // empty' <<< "$pr_json" 2>/dev/null) || head_name=""
    head_branch=$(jq -r '.headRefName // empty' <<< "$pr_json" 2>/dev/null) || head_branch=""
    url=$(jq -r '.url // empty' <<< "$pr_json" 2>/dev/null) || url=""
    if [[ "$url" =~ ^https://github\.com/([^/]+)/([^/]+)/pull/[0-9]+ ]]; then
        target="${BASH_REMATCH[1]}/${BASH_REMATCH[2]}"
    fi

    # Without a crossRepository the pull request's branch lives in the target repository.
    if [[ "$cross" == true ]]; then
        if [[ -z "$head_owner" || -z "$head_name" ]]; then
            echo "You cannot push to this pull request: its source repository is gone." >&2
            return 0
        fi
        repository="${head_owner}/${head_name}"
    else
        repository="$target"
    fi

    # Names are checked before any of them reaches gh, git config or a command.
    if [[ ! "$pr_number" =~ ^[1-9][0-9]*$ ]] || [[ ! "$repository" =~ $repo_re ]] || [[ ! "$target" =~ $repo_re ]] || ! psm_branch_name_ok "$head_branch"; then
        echo "Could not set the push target for PR #${pr_number}. No push target was set." >&2
        return 0
    fi

    access=$(psm_repo_push_access "$repository")
    if [[ "$access" == unknown ]]; then
        echo "Could not check push access to ${repository}. No push target was set." >&2
        return 0
    fi
    if [[ "$access" != true ]]; then
        if [[ "$cross" == true && "$maintainer" != true ]]; then
            echo "You cannot push to this pull request: the author did not allow edits by maintainers." >&2
            return 0
        fi
        if [[ "$cross" == true ]]; then
            access=$(psm_repo_push_access "$target")
            if [[ "$access" == unknown ]]; then
                echo "Could not check push access to ${target}. No push target was set." >&2
                return 0
            fi
        fi
        if [[ "$access" != true ]]; then
            echo "You cannot push to this pull request: your GitHub account has no write access to ${target}." >&2
            return 0
        fi
    fi

    remote="omc-pr-${pr_number}"
    address=$(psm_push_url_for_repo "$local_repo" "$repository") || address=""
    address=$(psm_without_credentials "$address")
    if [[ -z "$address" ]]; then
        echo "Could not set the push target for PR #${pr_number}. No push target was set." >&2
        return 0
    fi
    # A remote of this name that points elsewhere is the user's, so it stays as it is.
    if existing=$(git -C "$local_repo" config --get "remote.${remote}.url" 2>/dev/null); then
        if [[ "$existing" != "$address" ]]; then
            echo "Remote ${remote} already points to another address. It was not changed, and no push target was set." >&2
            return 0
        fi
    fi
    # The push refspec names the local branch it sends from. Another branch that still exists keeps its target.
    if previous_push=$(git -C "$local_repo" config --get "remote.${remote}.push" 2>/dev/null); then
        previous_branch="${previous_push%%:*}"
        previous_branch="${previous_branch#+}"
        previous_branch="${previous_branch#refs/heads/}"
        if [[ "$previous_branch" != "$local_branch" ]] && git -C "$local_repo" show-ref --verify --quiet "refs/heads/${previous_branch}"; then
            echo "Remote ${remote} already pushes from branch ${previous_branch}, which still exists. It was not changed, and no push target was set." >&2
            return 0
        fi
    fi

    if ! { git -C "$local_repo" config "remote.${remote}.url" "$address" \
        && git -C "$local_repo" config "remote.${remote}.push" "refs/heads/${local_branch}:refs/heads/${head_branch}" \
        && git -C "$local_repo" config "branch.${local_branch}.pushRemote" "$remote"; } >/dev/null 2>&1; then
        echo "Could not set the push target for PR #${pr_number}. No push target was set." >&2
        return 0
    fi
    echo "git push from this worktree goes to ${repository}, branch ${head_branch}. Nothing was pushed." >&2
    return 0
}

# Whether <name> may be a branch of a remote: a git branch name that is not an option and has no `|`, the field separator.
# Usage: psm_branch_name_ok <name>
psm_branch_name_ok() {
    local name="$1"
    [[ -n "$name" && "$name" != -* && "$name" != *"|"* ]] || return 1
    git check-ref-format "refs/heads/${name}" >/dev/null 2>&1
}

# Prints the branch that a `git ls-remote --symref <remote> HEAD` listing names. Returns 1 when HEAD names no branch.
# Usage: psm_symref_branch <listing>
psm_symref_branch() {
    local listing="$1" line
    while IFS= read -r line; do
        case "$line" in
            "ref: refs/heads/"*$'\t'HEAD)
                line="${line#ref: refs/heads/}"
                printf '%s\n' "${line%$'\t'HEAD}"
                return 0
                ;;
        esac
    done <<< "$listing"
    return 1
}

# Prints git's reason for a failed command from its output: the first `fatal:` or `error:` line, else the first line.
# When the first line is not that reason, it follows the reason, so ssh's `Permission denied` line is kept.
# Usage: psm_git_failure_reason <output>
psm_git_failure_reason() {
    local line reason="" first=""
    while IFS= read -r line; do
        [[ -n "$line" ]] || continue
        [[ -n "$first" ]] || first="$line"
        if [[ "$line" =~ ^(fatal|error):[[:space:]] ]]; then
            reason="$line"
            break
        fi
    done <<< "$1"
    reason="${reason:-$first}"
    reason="${reason:-git failed}"
    reason="${reason%.}"
    first="${first%.}"
    if [[ -n "$first" && "$first" != "$reason" ]]; then
        reason="${reason}. ${first}"
    fi
    printf '%s\n' "$reason"
}

# Chooses the repository and commit that a new branch starts from. Prints remote|base|sha: remote is a remote name or an
# address, base the branch name in it, sha the commit fetched from it. The order is that of teleport: `omc.baseRemote`
# (origin pins it), an `upstream` remote on GitHub, then the fork parent from gh, then origin. origin/<branch> and an origin
# that is not on GitHub use origin without a question to gh. Without a base, the default branch of the chosen repository is
# used: the branch origin's HEAD names, main when it names none, and an error when origin cannot be read; for another
# remote, an error. Notes go to stderr. A
# failure prints error|... and returns 1.
# Usage: psm_base_source <local_repo> [base]
psm_base_source() {
    local local_repo="$1"
    local base="${2:-}"
    local remote="" target="" origin_repo="" base_remote="" upstream_repo="" fetch_hint=""
    local fork_view="" is_fork="" parent="" symref="" output="" line="" sha="" count=""
    local repo_re='^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$'
    local sha_re='^[0-9a-f]{40}([0-9a-f]{24})?$'
    (
        cd "$local_repo" || {
            echo "error|Could not open the repository"
            exit 1
        }

        if [[ "$base" == origin/* ]]; then
            base="${base#origin/}"
            remote=origin
        fi
        if [[ -n "$base" ]] && ! psm_branch_name_ok "$base"; then
            echo "error|Invalid base branch name"
            exit 1
        fi

        if [[ -z "$remote" ]]; then
            origin_repo=$(psm_remote_github_repo "$local_repo" origin) || origin_repo=""
            base_remote=$(git config --get omc.baseRemote 2>/dev/null) || base_remote=""
            upstream_repo=$(psm_remote_github_repo "$local_repo" upstream) || upstream_repo=""
            if [[ "$base_remote" == origin || -z "$origin_repo" ]]; then
                remote=origin
            elif [[ -n "$upstream_repo" && "$(psm_lower "$upstream_repo")" != "$(psm_lower "$origin_repo")" ]]; then
                remote=upstream
                target="$upstream_repo"
            else
                fork_view=$(gh repo view "$origin_repo" --json isFork,parent 2>/dev/null) || fork_view=""
                is_fork=$(jq -r 'if (.isFork | type) == "boolean" then (.isFork | tostring) else "" end' <<< "$fork_view" 2>/dev/null) || is_fork=""
                if [[ "$is_fork" == true ]]; then
                    parent=$(jq -r '(.parent.owner.login // "") + "/" + (.parent.name // "")' <<< "$fork_view" 2>/dev/null) || parent=""
                fi
                if [[ "$is_fork" == false ]]; then
                    remote=origin
                elif [[ "$parent" =~ $repo_re ]]; then
                    target="$parent"
                    remote=$(psm_remote_for_repo "$local_repo" "$target")
                else
                    echo "Could not check whether ${origin_repo} is a fork (gh failed). Starting from origin." >&2
                    remote=origin
                fi
            fi
        fi

        if [[ "$remote" == origin ]]; then
            if [[ -z "$base" ]]; then
                # origin's HEAD names no branch (none, detached, or a missing one): main, as before. A failed read is an error.
                symref=$(GIT_TERMINAL_PROMPT=0 git ls-remote --symref -- origin HEAD 2>&1) || {
                    echo "error|Could not read from origin: $(psm_git_failure_reason "$symref")."
                    exit 1
                }
                base=$(psm_symref_branch "$symref") || base=main
            fi
            if ! psm_branch_name_ok "$base"; then
                echo "error|Invalid base branch name"
                exit 1
            fi
            output=$(GIT_TERMINAL_PROMPT=0 git fetch origin "$base" 2>&1) || {
                echo "error|Could not fetch ${base} from origin: $(psm_git_failure_reason "$output")."
                exit 1
            }
            sha=$(git rev-parse --verify --quiet "origin/${base}^{commit}" 2>/dev/null) || {
                echo "error|Could not fetch ${base} from origin: origin/${base} does not name a commit."
                exit 1
            }
            printf 'origin|%s|%s\n' "$base" "$sha"
            exit 0
        fi

        if [[ -z "$base" ]]; then
            symref=$(GIT_TERMINAL_PROMPT=0 git ls-remote --symref -- "$remote" HEAD 2>&1) || {
                echo "error|Could not read the default branch of ${remote}: $(psm_git_failure_reason "$symref"). To start from origin, run git config omc.baseRemote origin."
                exit 1
            }
            base=$(psm_symref_branch "$symref") || {
                echo "error|Could not read the default branch of ${remote}: HEAD of ${remote} does not name a branch. To start from origin, run git config omc.baseRemote origin."
                exit 1
            }
        fi
        if ! psm_branch_name_ok "$base"; then
            echo "error|Invalid base branch name"
            exit 1
        fi

        # Same as the pull request path: the exact commit of the branch is fetched, so the remote's refspecs stay untouched.
        fetch_hint="To start from origin, set default_base to origin/${base} in projects.json, or run git config omc.baseRemote origin."
        output=$(GIT_TERMINAL_PROMPT=0 git ls-remote --refs -- "$remote" "refs/heads/${base}" 2>&1) || {
            echo "error|Could not fetch ${base} from ${remote}: $(psm_git_failure_reason "$output"). ${fetch_hint}"
            exit 1
        }
        while IFS= read -r line; do
            case "$line" in
                *$'\t'"refs/heads/${base}") sha="${line%%$'\t'*}" ;;
            esac
        done <<< "$output"
        if [[ ! "$sha" =~ $sha_re ]]; then
            echo "error|Could not fetch ${base} from ${remote}: refs/heads/${base} was not found on ${remote}. ${fetch_hint}"
            exit 1
        fi
        output=$(GIT_TERMINAL_PROMPT=0 git fetch --no-tags --no-write-fetch-head --refmap= -- "$remote" "$sha" 2>&1) || {
            echo "error|Could not fetch ${base} from ${remote}: $(psm_git_failure_reason "$output"). ${fetch_hint}"
            exit 1
        }
        if [[ "$(git rev-parse --verify --quiet "${sha}^{commit}" 2>/dev/null)" != "$sha" ]]; then
            echo "error|Could not fetch ${base} from ${remote}: ${sha} does not name a commit. ${fetch_hint}"
            exit 1
        fi

        if [[ -n "$target" ]]; then
            echo "Fork detected: starting from ${target} ${base} (${sha:0:7})." >&2
            if git rev-parse --verify --quiet "refs/remotes/origin/${base}" >/dev/null 2>&1; then
                count=$(git rev-list --count "${sha}..refs/remotes/origin/${base}" 2>/dev/null) || count=0
                if [[ "$count" -gt 0 ]]; then
                    echo "origin/${base} has ${count} commits that ${target} does not. To start from it, set default_base to origin/${base} in projects.json, or run git config omc.baseRemote origin to keep it for this project." >&2
                fi
            fi
        fi
        printf '%s|%s|%s\n' "$remote" "$base" "$sha"
    )
}

# Prints the base of a branch that already exists: its branch.<name>.psmBase when one is recorded, else the given base, else main.
# Usage: psm_existing_branch_base <local_repo> <branch_name> [base]
psm_existing_branch_base() {
    local local_repo="$1" branch_name="$2" base="${3:-}" recorded=""
    recorded=$(git -C "$local_repo" config --get "branch.${branch_name}.psmBase") || recorded=""
    printf '%s\n' "${recorded:-${base:-main}}"
}

# Create a worktree for PR review
# Usage: psm_create_pr_worktree <local_repo> <alias> <pr_number> <pr_branch> [assessed_sha] [skip_deps 0|1] [repo]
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
    # The repository the pull request was opened in. Empty keeps the fetch on origin.
    local repo="${7:-}"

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
        echo "error|A git filter (${relative_key}) uses a relative path, a quote or backslash in a command that starts with env or NAME=value, or a command substitution (\$( or backtick), and would run code from the PR; review refused."
        return 1
    fi

    # Fetch the PR branch. A pull request from a fork lives in the repository it was opened in, see psm_remote_for_repo.
    local pr_remote=origin
    if [[ -n "$repo" ]]; then
        pr_remote="$(psm_remote_for_repo "$local_repo" "$repo")"
    fi
    git fetch "$pr_remote" "pull/${pr_number}/head:psm-pr-${pr_number}-review" >/dev/null 2>&1 || {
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
        echo "error|git could not add the worktree at ${worktree_path}"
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

# Create a worktree for issue fix. An empty base_branch starts from the default branch of the source, see psm_base_source.
# Usage: psm_create_issue_worktree <local_repo> <alias> <issue_number> <slug> <base_branch>
psm_create_issue_worktree() {
    local local_repo="$1"
    local alias="$2"
    local issue_number="$3"
    local slug="$4"
    local base_branch="${5:-}"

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

    # An existing branch is used as it is, so its base is neither looked up nor recorded.
    if ! git show-ref --verify --quiet "refs/heads/${branch_name}"; then
        # The commit to start from, and the base it came from: remote|base|sha. Its notes go to stderr.
        local source_line source_rc=0 source_base source_sha
        source_line=$(psm_base_source "$local_repo" "$base_branch") || source_rc=$?
        if [[ "$source_rc" -ne 0 ]]; then
            printf '%s\n' "$source_line"
            return 1
        fi
        IFS='|' read -r _ source_base source_sha <<< "$source_line"

        # Create the branch at that commit.
        if git branch --no-track "$branch_name" "$source_sha" >/dev/null 2>&1; then
            git config "branch.${branch_name}.psmBase" "$source_base" || {
                git branch -D "$branch_name" >/dev/null 2>&1 || true
                echo "error|Could not record the base of ${branch_name}"
                return 1
            }
        fi
    fi

    # Create worktree
    git worktree add "$worktree_path" "$branch_name" >/dev/null 2>&1 || {
        echo "error|git could not add the worktree at ${worktree_path}"
        return 1
    }

    echo "created|$worktree_path|$branch_name"
    return 0
}

# Create a worktree for feature development. An empty base_branch starts from the default branch of the source, see psm_base_source.
# Usage: psm_create_feature_worktree <local_repo> <alias> <feature_name> <base_branch>
psm_create_feature_worktree() {
    local local_repo="$1"
    local alias="$2"
    local feature_name="$3"
    local base_branch="${4:-}"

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

    # An existing branch is used as it is, so its base is neither looked up nor recorded.
    if ! git show-ref --verify --quiet "refs/heads/${branch_name}"; then
        # The commit to start from, and the base it came from: remote|base|sha. Its notes go to stderr.
        local source_line source_rc=0 source_base source_sha
        source_line=$(psm_base_source "$local_repo" "$base_branch") || source_rc=$?
        if [[ "$source_rc" -ne 0 ]]; then
            printf '%s\n' "$source_line"
            return 1
        fi
        IFS='|' read -r _ source_base source_sha <<< "$source_line"

        # Create the branch at that commit.
        if git branch --no-track "$branch_name" "$source_sha" >/dev/null 2>&1; then
            git config "branch.${branch_name}.psmBase" "$source_base" || {
                git branch -D "$branch_name" >/dev/null 2>&1 || true
                echo "error|Could not record the base of ${branch_name}"
                return 1
            }
        fi
    fi

    # Create worktree
    git worktree add "$worktree_path" "$branch_name" >/dev/null 2>&1 || {
        echo "error|git could not add the worktree at ${worktree_path}"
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
    # A status that git cannot read is a refusal, not a clean tree. git -C keeps the caller's working directory. git's own
    # messages stay on stderr, so the cause of a refusal is shown.
    if [[ -d "$worktree_path/.git" ]] || [[ -f "$worktree_path/.git" ]]; then
        if ! status_out=$(git -C "$worktree_path" status --porcelain --ignored=matching --untracked-files=normal); then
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
        # git's reason stays on stderr next to the error line.
        git worktree remove "$worktree_path" || {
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
