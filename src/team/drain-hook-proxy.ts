import { mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, sep } from 'node:path';
import { commitIndexModeAwk, nestedIndexCapture } from './drain-nested-index.js';
import { shellQuote } from './tmux-session.js';

export const operationRefs = ['HEAD', 'ORIG_HEAD', 'AUTO_MERGE', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD', 'MERGE_HEAD', 'BISECT_HEAD'];
const commitIndexAwk = commitIndexModeAwk(String.raw`\0`);

// Git 2.44 takes the loose ref lock before it writes packed-refs.new; 2.43 and
// older write the packed pair first. An unreadable version is not proven newer.
export function gitLocksLooseRefFirst(version: string | undefined): boolean {
  const match = /\bgit version (\d+)\.(\d+)/.exec(version ?? '');
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 2 || (major === 2 && minor >= 44);
}

// During 'prepared' Git holds the listed refs and also locks HEAD when
// updating its checked-out branch. Pin those files before the hook can block.
export function installDrainHooks(common: string, hooks: string, scratch: string, ref: string, lock: string, trace2Target?: string, gitVersion?: string) {
  const proxy = mkdtempSync(join(scratch, 'hooks-'));
  // Read once per installation: the packed-only callback check is needed
  // only when the installed Git can prepare packed-refs.new before its loose lock.
  const packedOnlyCheck = gitLocksLooseRefFirst(gitVersion) ? 'false' : 'true';
  const pathArg = (path: string) => shellQuote(path.split(sep).join('/'));
  // Keep a writable file target so MSYS path conversion never turns
  // /dev/null into 'nul' and leaks a Git trace2 warning to hook stderr.
  // The drain resets and removes its own target, keeping the file bounded.
  const trace2Fallback = pathArg(process.platform === 'win32'
    ? trace2Target ?? join(scratch, 'trace2.log')
    : '/dev/null');
  // A shell alias can redirect its Git child to another repository. Let
  // each Git process match its own gitdir before selecting the proxy.
  const gitdir = (dir: string) => dir.split(sep).join('/').replace(/[\\*?[]/g, '\\$&');
  const scope = join(scratch, 'scope.config');
  const include = (dir: string) => `[includeIf ${JSON.stringify(`gitdir:${dir}`)}]\npath = hooks.config\n`;
  // Absolute children inherit command configuration without the PATH shim.
  // Match the same store for both paths without redirecting foreign hooks.
  writeFileSync(scope, include(gitdir(common)) + include(`${gitdir(common)}/worktrees/*`));
  // Nested writers need the same maintenance exclusion as direct fetch/merge:
  // implicit pack-refs transactions must not inherit the outer writer's identity.
  writeFileSync(join(scratch, 'hooks.config'),
    `[core]\nhooksPath = ${JSON.stringify(proxy.split(sep).join('/'))}\n[maintenance]\nauto = false\n`);
  const marker = basename(scratch);
  // Git's single-quoted command config escapes apostrophes with '\'', not
  // the double-quoted fragment used by the shell quoting helper.
  const hookScope = shellQuote(`'include.path'='${scope.split(sep).join('/').replace(/'/g, "'\\''")}'`);
  // Hook configuration queries must see the real hooks directory. Reapply
  // tracking only to nested writers sharing the ref store. Preserve the
  // writer's selected validator even when it overrides core.hooksPath.
  const bin = mkdtempSync(join(scratch, 'bin-'));
  // Installed helpers such as git-subtree need the real GIT_EXEC_PATH
  // immediately, while their Git children still need the shim first on PATH.
  writeFileSync(join(bin, 'external'), `#!/bin/sh
export GIT_EXEC_PATH="$OMC_DRAIN_EXEC_PATH"
name=\${0##*/}
helper=$(PATH="$GIT_EXEC_PATH:$OMC_DRAIN_GIT_PATH" command -v "$name") || exit 1
# A helper found in the shim directory is this wrapper; running it would loop.
case "$helper" in ${pathArg(bin)}/*) echo "external: $name resolves to the drain shim" >&2; exit 1 ;; esac
exec "$helper" "$@"
`, { mode: 0o700 });
  const stripScope = `scope_arg=${hookScope}
case "$GIT_CONFIG_PARAMETERS" in
  *"$scope_arg"*)
    before=\${GIT_CONFIG_PARAMETERS%%"$scope_arg"*}
    after=\${GIT_CONFIG_PARAMETERS#*"$scope_arg"}
    if [ -z "$before" ]; then after=\${after# }; fi
    export GIT_CONFIG_PARAMETERS="$before$after" ;;
esac`;
  const captureIntent = process.platform === 'linux' ? `
        if [ "$capture_batch" = 1 ] && [ -n "\${OMC_DRAIN_RESERVATION:-}" ] && [ -n "$writer_git_dir" ]; then
          capture_scratch="$OMC_DRAIN_RESERVATION"
          capture_prefix=
          if [ "$writer_git_dir" -ef ${pathArg(common)} ]; then
            capture_prefix=main/
          elif ! [ "$writer_git_dir" -ef ${pathArg(dirname(scratch))} ]; then
            capture_relative="worktrees/\${writer_git_dir##*/}"
            [ "$writer_git_dir" -ef ${pathArg(common)}/"$capture_relative" ] && capture_prefix="$capture_relative/"
          fi
          if [ -d "$capture_scratch" ]; then
            capture_intent="$capture_scratch/transaction-$$.input"
            capture_owner="$capture_intent.owner"
            capture_pipe="$capture_scratch/transaction-$$.pipe"
            rm -f "$capture_intent" "$capture_intent.prefix" "$capture_intent.format" "$capture_intent.start" "$capture_owner" "$capture_pipe"
            if printf %s "$capture_prefix" > "$capture_intent.prefix"; then
              if [ "\${capture_nul:-0}" = 1 ]; then printf %s nul > "$capture_intent.format" || rm -f "$capture_intent.format";
              else printf %s text > "$capture_intent.format" || rm -f "$capture_intent.format"; fi
              { date +%s%N > "$capture_intent.start" 2>/dev/null || :; }
              capture_owner_line=$(awk -v pid="$$" '{print pid, $22}' "/proc/$$/stat" 2>/dev/null) || :
              if [ -n "$capture_owner_line" ]; then
                printf %s "$capture_owner_line" > "$capture_owner" 2>/dev/null || rm -f "$capture_owner"
              fi
              if [ -f /proc/$$/fd/0 ]; then
                # Reopening a regular-file stdin starts at offset zero. Copy
                # only the remainder Git will read without advancing fd 0.
                capture_pos=0
                if [ -r "/proc/$$/fdinfo/0" ]; then
                  capture_pos=$(awk '$1 == "pos:" { print $2; exit }' "/proc/$$/fdinfo/0" 2>/dev/null) || capture_pos=0
                  case "$capture_pos" in ''|*[!0-9]*) capture_pos=0 ;; esac
                fi
                tail -c "+$((capture_pos + 1))" /proc/$$/fd/0 > "$capture_intent" 2>/dev/null || :
                git "$@"
                capture_status=$?
                rm -f "$capture_intent" "$capture_intent.prefix" "$capture_intent.format" "$capture_intent.start" "$capture_owner"
                exit "$capture_status"
              fi
              if mkfifo "$capture_pipe" 2>/dev/null; then
                # dash and bash give a background job /dev/null as stdin before its
                # redirections run, so borrow fd 9 for the caller's stdin only for this group.
                # The shell restores the hook's own fd 9 afterwards, and tee closes the
                # borrowed copy, so git never inherits it.
                if [ -e /dev/fd/0 ]; then
                  { tee "$capture_intent" <&9 9<&- > "$capture_pipe" & } 9<&0
                  capture_tee=$!
                  git "$@" < "$capture_pipe"
                  capture_status=$?
                  kill "$capture_tee" 2>/dev/null || :
                  wait "$capture_tee" 2>/dev/null || :
                  rm -f "$capture_pipe" "$capture_intent" "$capture_intent.prefix" "$capture_intent.format" "$capture_intent.start" "$capture_owner"
                  exit "$capture_status"
                fi
              fi
            fi
            rm -f "$capture_intent.prefix" "$capture_intent.format" "$capture_intent.start" "$capture_owner" "$capture_pipe"
          fi
        fi
` : '';
  writeFileSync(join(bin, 'git'), `#!/bin/sh
# Strip only our inherited include before probing the user's configuration.
${stripScope}
# Remove only our shim, preserving PATH edits made inside the hook.
shim=$(cd ${pathArg(bin)} && pwd) || exit 1
search=":$PATH:"
while :; do
  case "$search" in
    *:"$shim":*) search=\${search%%:"$shim":*}:\${search#*:"$shim":} ;;
    *) break ;;
  esac
done
PATH=\${search#:}
PATH=\${PATH%:}
unset OMC_DRAIN_GIT_PATH
if [ -n "$OMC_DRAIN_EXEC_PATH" ]; then
  export GIT_EXEC_PATH="$OMC_DRAIN_EXEC_PATH"
  unset OMC_DRAIN_EXEC_PATH
fi
# Rotate global options behind the command, preserving argument boundaries.
# Probe with exactly those options so -C and config overrides apply too.
select_hooks() {
  shift "$remaining"
  [ "$(git "$@" rev-parse --path-format=absolute --git-common-dir)" -ef ${pathArg(common)} ] || return 1
  if [ "$capture_batch" = 1 ] || [ "$command_name" = commit ]; then
    writer_git_dir=$(git "$@" rev-parse --path-format=absolute --absolute-git-dir) || return 1
  fi
}
needs_tracking() {
  command_name=$1
  shift "$remaining"
  # Split simple aliases without globbing or evaluating their arguments.
  # Leave complex quoting and cycles to Git with tracking.
  set -f
  depth=0
  while [ "$depth" -lt 16 ]; do
    case "$command_name" in
      # Diff helpers, textconv filters and fsmonitor can launch writers.
      diff|diff-files|diff-index|diff-tree|show|log|status|ls-files) shell_alias=complex; return 1 ;;
      config|rev-parse|for-each-ref|show-ref) return 1 ;;
      pack-refs|update-ref|symbolic-ref|replace|reset|checkout|switch|merge|commit|branch|worktree|rebase|cherry-pick|revert|pull|fetch|push|tag|notes|stash|am) return 0 ;;
    esac
    # Installed helpers (notably git-subtree) require the real exec directory
    # first on PATH. Pass the scoped include through Git instead of a shim.
    case "$command_name" in */*) return 1 ;; esac
    if [ -x "$(git --exec-path)/git-$command_name" ]; then return 0; fi
    # External git-foo commands, like shell aliases, can run several Git
    # children. Let each child select its own repository and writer.
    if command -v "git-$command_name" >/dev/null; then
      wrapper=${pathArg(bin)}/git-"$command_name"
      [ -x "$wrapper" ] || ln ${pathArg(bin)}/external "$wrapper" || [ -x "$wrapper" ] || exit 1
      shell_alias=1
      return 1
    fi
    expansion=$(git "$@" config --get "alias.$command_name") || break
    if [ "$depth" = 0 ] && [ "$expanded" -lt 16 ]; then
      case "$expansion" in
        *"'"*|*'"'*|*'\\'*) ;;
        '-c '*|--config-env*)
          # Re-enter option parsing so the proxy follows alias-local config.
          # Globbing is disabled; never evaluate alias text as shell code.
          alias_options=$expansion
          return 0 ;;
      esac
    fi
    case "$expansion" in
      # Git for Windows can select git.exe ahead of the extensionless
      # shim. Track a single plain Git invocation at the alias boundary.
      '!git '*)
        case "\${expansion#!git }" in
          *[!a-zA-Z0-9_=' '-]*) shell_alias=1; return 1 ;;
          *) expansion=\${expansion#!git } ;;
        esac ;;
      # An explicit Git path bypasses the child shim. Classify its
      # subcommand just like a simple alias, without evaluating the shell.
      '!/'*/git' '*|'!'?:/*/git' '*) expansion=\${expansion#*/git } ;;
      '!"'*/git'" '*) expansion=\${expansion#*/git\\" } ;;
      "!'"*/git"' "*) expansion=\${expansion#*/git\\' } ;;
      '!'*) shell_alias=complex; return 1 ;;
    esac
    command_name=
    option=
    for word in $expansion; do
      # Only quoting and escapes invalidate simple splitting of option values.
      case "$word" in *"'"*|*'"'*|*'\\'*) return 0 ;; esac
      if [ -n "$option" ]; then
        set -- "$@" "$option" "$word"
        option=
        continue
      fi
      case "$word" in
        -c|--config-env) option=$word ;;
        --config-env=*) set -- "$@" "$word" ;;
        -p|-P|--paginate|--no-pager|--no-replace-objects|--no-optional-locks) ;;
        -*|*[!a-zA-Z0-9_-]*) return 0 ;;
        *) command_name=$word; break ;;
      esac
    done
    [ -n "$command_name" ] || return 0
    depth=$((depth+1))
  done
  [ "$depth" -gt 0 ]
}
track_writer() {
  remaining=$#
  while [ "$remaining" -gt 0 ]; do
    case "$1" in
      -C|-c|--git-dir|--work-tree|--namespace|--config-env|--super-prefix)
        [ "$remaining" -ge 2 ] || return
        set -- "$@" "$1" "$2"; shift 2
        remaining=$((remaining-2))
        ;;
      -*) set -- "$@" "$1"; shift; remaining=$((remaining-1)) ;;
      *)
        needs_tracking "$@" || return
        capture_batch=0
        capture_nul=0
        if [ "$command_name" = update-ref ]; then
          for capture_arg in "$@"; do
            case "$capture_arg" in
              --stdin) capture_batch=1 ;;
              -z) capture_nul=1 ;;
            esac
          done
        fi
        if [ -n "$alias_options" ]; then
          shift
          remaining=$((remaining-1))
          set -- "$@" $alias_options
          alias_options=
          expanded=$((expanded+1))
          while [ "$remaining" -gt 0 ]; do
            set -- "$@" "$1"; shift; remaining=$((remaining-1))
          done
          track_writer "$@"
          return
        fi
        select_hooks "$@" || return
        commit_mode=
        if [ "$command_name" = commit ]; then
          commit_mode=$(
            {
              printf '%s\\0' git
              commit_index=0
              for commit_arg in "$@"; do
                [ "$commit_index" -lt "$remaining" ] || break
                printf '%s\\0' "$commit_arg"
                commit_index=$((commit_index+1))
              done
            } | awk '${commitIndexAwk}'
          ) || commit_mode=
        fi
        if [ -n "$commit_mode" ]; then
          export OMC_DRAIN_COMMIT_INDEX="$commit_mode"
          export OMC_DRAIN_COMMIT_PID="$$"
          export OMC_DRAIN_COMMIT_DIR="$writer_git_dir"
        else
          unset OMC_DRAIN_COMMIT_INDEX OMC_DRAIN_COMMIT_PID OMC_DRAIN_COMMIT_DIR
        fi
        set -- "$@" -c omc.${marker}-begin=true -c include.path=${pathArg(scope)} -c omc.${marker}-end=true
        while [ "$remaining" -gt 0 ]; do
          set -- "$@" "$1"; shift; remaining=$((remaining-1))
        done
        export OMC_DRAIN_NESTED=1
        export OMC_DRAIN_WRITER="$command_name"
        # A user hook may have cleared tracing before invoking a complex alias.
        if [ -z "$command_name" ]; then
          case "$GIT_TRACE2" in
            ''|0|[Ff][Aa][Ll][Ss][Ee]|[Oo][Ff][Ff]|[Nn][Oo]) export GIT_TRACE2=${trace2Fallback} ;;
          esac
        fi
${captureIntent}        if [ "$command_name" = push ]; then
          # Local transport clears GIT_CONFIG_PARAMETERS for receive-pack. Keep
          # the shim on the exec path so a same-store receiver re-applies the
          # scoped include before running its transaction hooks. Transport
          # helpers remain reachable from the real exec path on PATH.
          export OMC_DRAIN_RECEIVE_EXEC="$GIT_EXEC_PATH"
          # The shim replaces GIT_EXEC_PATH below; nested shims restore the real path from this.
          export OMC_DRAIN_EXEC_PATH="$(git --exec-path)"
          if [ -n "$OMC_DRAIN_RECEIVE_EXEC" ]; then
            case ":$PATH:" in
              *":$OMC_DRAIN_RECEIVE_EXEC:"*) ;;
              *) PATH="$OMC_DRAIN_RECEIVE_EXEC:$PATH" ;;
            esac
          fi
          export GIT_EXEC_PATH="$shim"
        fi
        exec git "$@" ;;
    esac
  done
}
shell_alias=0
alias_options=
expanded=0
unset OMC_DRAIN_COMMIT_INDEX OMC_DRAIN_COMMIT_PID OMC_DRAIN_COMMIT_DIR
track_writer "$@"
if [ "$shell_alias" != 0 ]; then
  # Git prepends its exec directory to PATH before invoking the shell.
  # Put the shim there so each child selects tracking independently.
  export OMC_DRAIN_GIT_PATH="$PATH"
  export OMC_DRAIN_EXEC_PATH="$(git --exec-path)"
  # Absolute children of shell functions, external helpers and read helpers bypass the shim. Restore the
  # repository-scoped include; shimmed children strip it on entry.
  export GIT_CONFIG_PARAMETERS="\${GIT_CONFIG_PARAMETERS:+$GIT_CONFIG_PARAMETERS }"${hookScope}
  PATH="$OMC_DRAIN_EXEC_PATH:$PATH"
  exec git --exec-path=${pathArg(bin)} "$@"
fi
exec git "$@"
`, { mode: 0o700 });
  writeFileSync(join(bin, 'git-receive-pack'), `#!/bin/sh
# Local push transport drops GIT_CONFIG_PARAMETERS before exec'ing the
# receiver. Restore the real exec path and reapply the drain's scoped include
# so hooks in the same ref store still run through the capture proxy.
${stripScope}
shim=$(cd ${pathArg(bin)} && pwd) || exit 1
search=":$PATH:"
while :; do
  case "$search" in
    *:"$shim":*) search=\${search%%:"$shim":*}:\${search#*:"$shim":} ;;
    *) break ;;
  esac
done
PATH=\${search#:}
PATH=\${PATH%:}
if [ -n "$OMC_DRAIN_RECEIVE_EXEC" ]; then
  export GIT_EXEC_PATH="$OMC_DRAIN_RECEIVE_EXEC"
  unset OMC_DRAIN_RECEIVE_EXEC
elif [ -n "$OMC_DRAIN_EXEC_PATH" ]; then
  export GIT_EXEC_PATH="$OMC_DRAIN_EXEC_PATH"
else
  unset GIT_EXEC_PATH
fi
unset OMC_DRAIN_EXEC_PATH
export OMC_DRAIN_NESTED=1
export OMC_DRAIN_WRITER=push
exec git -c omc.${marker}-begin=true -c include.path=${pathArg(scope)} -c omc.${marker}-end=true receive-pack "$@"
`, { mode: 0o700 });
  // Keep closed commit pins separate for each checkout, without redirecting
  // shared ref pins or treating the merger's own reservation as a nested lock.
  const captureCommit = `(
    scratch=${pathArg(scratch)}
    if ! [ "$writer_dir" -ef ${pathArg(common)} ]; then
      [ "$writer_dir" -ef ${pathArg(dirname(scratch))} ] && exit 0
      relative="worktrees/\${writer_dir##*/}"
      [ "$writer_dir" -ef ${pathArg(common)}/"$relative" ] || exit 0
      scratch="$scratch/$relative"
      mkdir -p "$scratch" || exit 1
    fi
    ${nestedIndexCapture}
  ) || exit 1`;
  const defaultIndex = `[ "$(git rev-parse --path-format=absolute --git-path index)" = "$writer_dir/index" ]`;
  const capture = `if { [ "$GIT_DIR" -ef ${pathArg(dirname(scratch))} ] ||
     [ "$(git rev-parse --git-common-dir)" -ef ${pathArg(common)} ]; } &&
   { [ "$1" = prepared ] || [ "$1" = aborted ]; }; then
  scratch=${pathArg(scratch)}
  # Git can discover the main checkout without exporting GIT_DIR.
  writer_dir=$(git rev-parse --absolute-git-dir) || exit 1
  pseudo_prefix=
  private_prefix=
  if [ "$writer_dir" -ef ${pathArg(common)} ]; then
    pseudo_prefix=common-
    private_prefix=main/
  elif ! [ "$writer_dir" -ef ${pathArg(dirname(scratch))} ]; then
    private_prefix="worktrees/\${writer_dir##*/}/"
    [ "$writer_dir" -ef ${pathArg(common)}/"$private_prefix" ] || exit 1
    mkdir -p "$scratch/$private_prefix" || exit 1
    pseudo_prefix=$private_prefix
  fi
  pin() {
    if [ -f "$1" ] && ! [ "$1" -ef "$scratch/$2" ]; then
      ln -f "$1" "$scratch/$2" || exit 1
    fi
  }
  deletion_writer() {
    case "$OMC_DRAIN_WRITER" in
      branch|tag|fetch|remote|pull) return 0 ;;
    esac
    return 1
  }
  if [ "$1" = prepared ] && ${defaultIndex}; then
    ${captureCommit}
  fi
  input="$scratch/transaction-$$"
  cat > "$input" || exit 1
  if [ "$1" = prepared ]; then
    printf %s "$PPID" > "$input.prepared" || exit 1
  fi
  if [ "$1" = prepared ] && [ "$OMC_DRAIN_WRITER" = update-ref ] && [ -e "$scratch/hold" ]; then
    printf %s "$private_prefix" > "$input.writer" || exit 1
    ln "$input" "$input.owned" || exit 1
    while :; do sleep 0.05; done
  fi
  # Drivers inherit the proxy but can bypass the hook's git shim.
  case "\${GIT_TRACE2_PARENT_NAME##*/}" in
    pack-refs|update-ref|branch|tag|fetch|remote|pull) OMC_DRAIN_WRITER=\${GIT_TRACE2_PARENT_NAME##*/} ;;
  esac
  # A loose-only deletion aborts Git's inner packed transaction while
  # retaining the store lock for the outer transaction. Verify also emits
  # zero new OIDs, but never performs this inner transaction.
  evidence="$scratch/packed-abort-$PPID"
  if [ "$1" = aborted ]; then
    if [ "$OMC_DRAIN_WRITER" = update-ref ] &&
       awk 'NF != 3 || $1 !~ /^0+$/ || $2 !~ /^0+$/ || $3 !~ /^refs\\// { bad=1 } END { exit bad || !NR }' "$input"; then
      read -r old new name < "$input"
      loose=$(git rev-parse --git-path "$name.lock") || exit 1
      packed=$(git rev-parse --git-path packed-refs) || exit 1
      if [ -f "$loose" ] && [ -f "$packed.lock" ]; then
        ln -f "$packed.lock" "$evidence" || exit 1
      fi
    fi
  else
  if [ -f "$evidence" ]; then
    packed=$(git rev-parse --git-path packed-refs) || exit 1
    if [ "$packed.lock" -ef "$evidence" ]; then
      pin "$evidence" packed-refs.lock
    fi
    rm -f "$evidence"
  fi
  # Hand loose update batches to the drain owner in one atomic publication.
  # Git retains all locks until we receive the acknowledgement. Include
  # deletions here, but leave pack-refs transactions on their own path.
  if [ "$OMC_DRAIN_WRITER" = update-ref ] &&
     awk 'NF != 3 || ($3 !~ /^refs\\// && $3 !~ /^(${operationRefs.join('|')})$/) { bad=1 } END { exit bad || NR < 2 }' "$input"; then
    # Publish the handoff before persisting inode evidence so cancellation
    # can account for the whole transaction while the per-ref loop runs.
    printf %s "$private_prefix" > "$input.writer" || exit 1
    ln "$input" "$input.pending" || exit 1
    (
      set --
      target=
      common=${pathArg(common)}
      packed="$common/packed-refs"
      if [ -f "$packed.lock" ] && [ -f "$packed.new" ] && [ -f "$packed" ] &&
         awk 'FILENAME == ARGV[1] { if ($2 ~ /^0+$/) deleted[$3] = 1; next }
              FILENAME == ARGV[2] { delete deleted[$2]; next }
              $2 in deleted { found = 1; exit }
              END { exit !found }' "$input" "$packed.new" "$packed"; then
        pin "$packed.lock" packed-refs.lock
        pin "$packed.new" packed-refs.new
      fi
      case "$private_prefix" in
        main/) writer= ;;
        *) writer="worktrees/\${writer_dir##*/}/" ;;
      esac
      while read -r old new name; do
        case "$name" in
          refs/bisect/*|refs/worktree/*|refs/rewritten/*|${operationRefs.join('|')}) name="$writer$name" ;;
        esac
        path="$common/$name.lock"
        [ -f "$path" ] || continue
        open_root="$scratch/open/transaction-$$"
        [ "$path" -ef "$open_root/$name.lock" ] && continue
        destination="$open_root/\${name%/*}"
        case "$name" in */*) ;; *) destination="$open_root" ;; esac
        if [ "$destination" != "$target" ] || [ "$#" -ge 128 ]; then
          if [ "$#" -gt 0 ]; then ln -f "$@" "$target" || exit 1; fi
          if [ -e "$input.cancel" ]; then exit 1; fi
          if [ ! -e "$input.pending" ]; then
            [ -e "$input.pinned" ] || exit 1
            exit 0
          fi
          set --
          target=$destination
          mkdir -p "$target" || exit 1
        fi
        set -- "$@" "$path"
      done < "$input"
      if [ -e "$input.cancel" ]; then exit 1; fi
      if [ ! -e "$input.pending" ]; then
        [ -e "$input.pinned" ] || exit 1
      elif [ "$#" -gt 0 ]; then
        ln -f "$@" "$target" || exit 1
      fi
    ) || { [ -e "$input.cancel" ] || rm -f "$input.pending"; exit 1; }
    while [ -e "$input.pending" ] && [ ! -e "$input.cancel" ]; do
      ${process.platform === 'win32' ? ':' : `kill -0 ${process.pid} || exit 1`}
      ${process.platform === 'linux' ? `if grep -q '^State:[[:space:]]*Z' /proc/${process.pid}/status; then exit 1; fi` : ''}
      sleep 0.01
    done
    [ -e "$input.pinned" ] || exit 1
  else
  while read -r old new name; do
    # Qualified private refs belong to the named checkout, not the writer.
    # Use the same pin layout as a direct write from that checkout.
    case "$name" in
      main-worktree/*|worktrees/*/*)
        if [ "\${name%%/*}" = main-worktree ]; then
          qualified=\${name#*/}
          root=${pathArg(common)}
          prefix=main/
          pseudo=common-
        else
          qualified=\${name#worktrees/*/}
          prefix=\${name%"$qualified"}
          root=${pathArg(common)}/"$prefix"
          pseudo=$prefix
        fi
        case "$qualified" in
          ${operationRefs.join('|')}) target="$pseudo$qualified-pin" ;;
          refs/bisect/*|refs/worktree/*|refs/rewritten/*) target="$prefix$qualified.lock" ;;
          *) continue ;;
        esac
        mkdir -p "$scratch/$(dirname "$target")" || exit 1
        pin "$root/$qualified.lock" "$target"
        continue ;;
    esac
    # Packing creates the store before any separate loose-ref prune
    # transactions. Even an existing loose lock belongs to another writer.
    case "$name" in
      ${shellQuote(ref)}) path=${pathArg(lock)} ;;
      refs/*) path=$(git rev-parse --git-path "$name.lock") || exit 1 ;;
    esac
    # branch -D and tag -d on Git 2.43 and older can rewrite packed-refs in a
    # separate prepared transaction before taking any loose-ref lock. Any loose
    # lock present during that packed-only callback may belong to another writer.
    # Pin loose and pseudo-ref locks only when that pending packed rewrite is
    # absent, evidence that our writer's loose-ref transaction acquired them.
    # Git 2.44 and newer take the loose lock first, so a pending packed rewrite
    # proves nothing there; the hook then treats every loose lock as its own.
    packed_only=0
    case "$name:$new" in
      refs/*:0*)
        if ${packedOnlyCheck} && deletion_writer &&
           [ -f "$(git rev-parse --git-path packed-refs).new" ]; then
          packed_only=1
        fi ;;
    esac
    case "$name:$new" in
      refs/*:*[!0]*)
        if [ "$OMC_DRAIN_WRITER" = pack-refs ] || [ ! -e "$path" ]; then
          packed=$(git rev-parse --git-path packed-refs) || exit 1
          if [ -f "$packed.lock" ] && [ -f "$packed.new" ] &&
             awk -v ref="$name" -v oid="$new" '$1 == oid && $2 == ref { found = 1 } END { exit !found }' "$packed.new"; then
            pin "$packed.lock" packed-refs.lock
            pin "$packed.new" packed-refs.new
            break
          fi
          continue
        fi
        ;;
    esac
    if [ "$packed_only" = 0 ]; then
      case "$name" in
        ${shellQuote(ref)})
          pin "$path" leader-pin
          # The main checkout may not be on the leader. In that case only
          # an explicit HEAD transaction below can establish lock ownership.
          if [ -z "$pseudo_prefix" ] || [ "$(git symbolic-ref -q HEAD)" = "$name" ]; then
            pin "$writer_dir/HEAD.lock" "\${pseudo_prefix}HEAD-pin"
          fi ;;
        ${operationRefs.join('|')}) pin "$writer_dir/$name.lock" "$pseudo_prefix$name-pin" ;;
        refs/*)
          target=$name
          # A commit through symbolic HEAD can report just its branch in
          # prepared while holding both locks in the linked checkout.
          if [ "\${GIT_TRACE2_PARENT_NAME##*/}" = commit ] &&
             [ "$(git symbolic-ref -q HEAD)" = "$name" ]; then
            pin "$writer_dir/HEAD.lock" "\${pseudo_prefix}HEAD-pin"
          fi
          case "$name" in
            refs/bisect/*|refs/worktree/*|refs/rewritten/*) target="$private_prefix$name" ;;
          esac
          mkdir -p "$scratch/\${target%/*}" || exit 1
          # Git forbids .lock on every ref component, so pins cannot be directories.
          pin "$path" "$target.lock" ;;
      esac
    fi
    case "$name:$new" in
      refs/*:*[!0]*) continue ;;
      refs/*:0*)
        packed=$(git rev-parse --git-path packed-refs) || exit 1
        # branch -D and tag -d prepare the packed store even for loose-only refs.
        # Git 2.43 and older can prepare the packed pair before taking the loose lock.
        # Restrict that evidence to deletion commands: update-ref can also
        # report a zero new OID for verify while another writer holds the pair.
        if deletion_writer && [ -f "$packed.lock" ] && { [ -f "$path" ] || [ -f "$packed.new" ]; }; then
          pin "$packed.lock" packed-refs.lock
          # Some Git versions already discarded the unchanged replacement.
          pin "$packed.new" packed-refs.new
        elif [ -f "$packed.lock" ] && [ -f "$packed.new" ] &&
           awk -v ref="$name" '$2 == ref { found = 1 } END { exit !found }' "$packed" &&
           awk -v ref="$name" '$2 == ref { found = 1 } END { exit found }' "$packed.new"; then
          pin "$packed.lock" packed-refs.lock
          pin "$packed.new" packed-refs.new
        fi ;;
    esac
  done < "$input"
  fi
  fi
  exec < "$input"
fi
`;
  // Git looks up each hook when it fires. A preceding hook can enable,
  // install or remove a later validator during the same merge.
  const names = new Set([
    ...(statSync(hooks, { throwIfNoEntry: false })?.isDirectory() ? readdirSync(hooks) : []),
    'reference-transaction', 'pre-merge-commit', 'prepare-commit-msg', 'commit-msg',
    'pre-commit', 'post-commit', 'post-merge', 'post-checkout', 'post-index-change',
    'pre-rebase', 'post-rewrite', 'pre-push', 'applypatch-msg', 'pre-applypatch', 'post-applypatch',
  ]);
  for (const name of names) {
    if (!/^[a-z-]+$/.test(name)) continue;
    let preamble = name === 'reference-transaction' ? capture : '';
    if (name === 'post-index-change') {
      // commit --all has closed index.lock but still advertises the default index.
      preamble = `if writer_dir=$(git rev-parse --absolute-git-dir) && ${defaultIndex}; then
  ${captureCommit}
fi
`;
    }
    if (['pre-commit', 'prepare-commit-msg', 'commit-msg'].includes(name)) {
      // Before preparing refs Git exposes the temporary index to commit hooks.
      preamble = `if [ -n "$GIT_INDEX_FILE" ] &&
   writer_dir=$(git rev-parse --absolute-git-dir) &&
   { [ "$GIT_INDEX_FILE" -ef "$writer_dir/index.lock" ] ||
     [ "$GIT_INDEX_FILE" -ef "$writer_dir/next-index-$PPID.lock" ]; }; then
  ${captureCommit}
fi
`;
    }
    // Git exports its -c overrides to hooks. Nested Git calls in the user's
    // hook must see the caller's configuration, including the real hooks path.
    writeFileSync(join(proxy, name), `#!/bin/sh
${preamble}original=${pathArg(join(hooks, name))}
if [ "$OMC_DRAIN_NESTED" = 1 ]; then
  # Keep Git's quoting on both sides, including -c added by alias expansion.
  before=\${GIT_CONFIG_PARAMETERS%\\'omc.${marker}-begin\\'*}
  after=\${GIT_CONFIG_PARAMETERS#*\\'omc.${marker}-end\\'=\\'true\\'}
  export GIT_CONFIG_PARAMETERS="$before$after"
else
  # Filters and absolute Git children can append their own -c overrides.
  # Remove only our include, preserving the executing writer's config.
  ${stripScope}
fi
# Only the executing writer knows where a shell alias ultimately landed.
if [ "$OMC_DRAIN_NESTED" = 1 ] || [ "$OMC_DRAIN_IN_HOOK" = 1 ] ||
   ! [ "$GIT_DIR" -ef ${pathArg(dirname(scratch))} ]; then
  selected=$(git rev-parse --path-format=absolute --git-path hooks/) || exit 1
  original="$selected/${name}"
fi
[ -f "$original" ] && [ -x "$original" ] || exit 0
unset OMC_DRAIN_NESTED OMC_DRAIN_WRITER OMC_DRAIN_COMMIT_INDEX OMC_DRAIN_COMMIT_PID OMC_DRAIN_COMMIT_DIR
export OMC_DRAIN_IN_HOOK=1
export GIT_CONFIG_PARAMETERS="\${GIT_CONFIG_PARAMETERS:+$GIT_CONFIG_PARAMETERS }"${hookScope}
export PATH="$(cd ${pathArg(bin)} && pwd):$PATH"
exec "$original" "$@"
`, { mode: 0o700 });
  }
  return { scope: scope.split(sep).join('/'), bin };
}
