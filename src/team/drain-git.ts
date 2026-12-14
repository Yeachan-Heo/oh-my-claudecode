import { exited, registerWriter, reservationExited } from './drain-process.js';
import { addDirectoryRenameCandidates, addSubtreeCandidates } from './drain-subtree.js';
import { nestedIndexCapture, releaseNestedIndex } from './drain-nested-index.js';
import { currentStrictProcessStartIdentity } from './team-owner-epoch.js';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  opendirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { shellQuote } from './tmux-session.js';
import { startWindowsDrainGit } from './windows-drain-git.js';
import { killProcessTree } from '../platform/process-utils.js';

export class DrainTimeout extends Error {}
export type DrainGit = (cwd: string, ...args: string[]) => Promise<string>;

function remaining(deadline: number): number {
  const ms = deadline - Date.now();
  if (ms <= 0) throw new DrainTimeout();
  return ms;
}

function recoverDrainIndex(scratch: string, dir: string, activeMerger?: string, deadline = Infinity): void {
  // An interrupted drain from a private Git directory may still have its
  // split-index backing files there. New drains use the worktree's own files.
  for (const entry of readdirSync(scratch, { withFileTypes: true })) {
    remaining(deadline);
    if (!entry.isFile() || !/^sharedindex\.(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(entry.name)) continue;
    const target = join(dir, entry.name);
    if (!existsSync(target)) linkSync(join(scratch, entry.name), target);
  }
  const journal = join(scratch, 'checkout.json');
  if (existsSync(journal)) {
    const { base, candidates } = JSON.parse(readFileSync(journal, 'utf8'));
    const merger = activeMerger ?? dirname(resolve(dir, readFileSync(join(dir, 'gitdir'), 'utf8').trimEnd()));
    if (!recoverCheckout(scratch, merger, base, candidates, activeMerger ? 100 : 5000, deadline)) {
      // Leave the journal and private index intact for the next restart.
      throw new Error('Cannot verify interrupted checkout index');
    }
  }
  renameSync(join(scratch, 'index'), join(dir, 'index'));
}

const operationRefs = ['HEAD', 'ORIG_HEAD', 'AUTO_MERGE', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD', 'MERGE_HEAD', 'BISECT_HEAD'];

// During 'prepared' Git holds the listed refs and also locks HEAD when
// updating its checked-out branch. Pin those files before the hook can block.
function installDrainHooks(hooks: string, scratch: string, ref: string, lock: string) {
  const proxy = mkdtempSync(join(scratch, 'hooks-'));
  const pathArg = (path: string) => shellQuote(path.split(sep).join('/'));
  // A shell alias can redirect its Git child to another repository. Let
  // each Git process match its own gitdir before selecting the proxy.
  const common = commonDir(dirname(scratch));
  const gitdir = (dir: string) => dir.split(sep).join('/').replace(/[\\*?[]/g, '\\$&');
  const scope = join(scratch, 'scope.config');
  const include = (dir: string) => `[includeIf ${JSON.stringify(`gitdir:${dir}`)}]\npath = hooks.config\n`;
  writeFileSync(scope, include(gitdir(dirname(scratch))));
  const nestedScope = join(scratch, 'nested.config');
  writeFileSync(nestedScope, include(gitdir(common)) + include(`${gitdir(common)}/worktrees/*`));
  // Nested writers need the same maintenance exclusion as direct fetch/merge:
  // implicit pack-refs transactions must not inherit the outer writer's identity.
  writeFileSync(join(scratch, 'hooks.config'),
    `[core]\nhooksPath = ${JSON.stringify(proxy.split(sep).join('/'))}\n[maintenance]\nauto = false\n`);
  const marker = basename(scratch);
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
exec "$helper" "$@"
`, { mode: 0o700 });
  writeFileSync(join(bin, 'git'), `#!/bin/sh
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
  OMC_DRAIN_HOOKS=$(git "$@" rev-parse --path-format=absolute --git-path hooks/) || return 1
  export OMC_DRAIN_HOOKS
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
      diff|diff-files|diff-index|diff-tree|show|log|status|ls-files) shell_alias=1; return 1 ;;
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
      '!'*) shell_alias=1; return 1 ;;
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
        set -- "$@" -c omc.${marker}-begin=true -c include.path=${pathArg(nestedScope)} -c omc.${marker}-end=true
        while [ "$remaining" -gt 0 ]; do
          set -- "$@" "$1"; shift; remaining=$((remaining-1))
        done
        export OMC_DRAIN_NESTED=1
        export OMC_DRAIN_WRITER="$command_name"
        # A user hook may have cleared tracing before invoking a complex alias.
        if [ -z "$command_name" ]; then
          case "$GIT_TRACE2" in
            ''|0|[Ff][Aa][Ll][Ss][Ee]|[Oo][Ff][Ff]|[Nn][Oo]) export GIT_TRACE2=1 ;;
          esac
        fi
        exec git "$@" ;;
    esac
  done
}
shell_alias=0
alias_options=
expanded=0
track_writer "$@"
if [ "$shell_alias" = 1 ]; then
  # Git prepends its exec directory to PATH before invoking the shell.
  # Put the shim there so each child selects tracking independently.
  export OMC_DRAIN_GIT_PATH="$PATH"
  export OMC_DRAIN_EXEC_PATH="$(git --exec-path)"
  PATH="$OMC_DRAIN_EXEC_PATH:$PATH"
  exec git --exec-path=${pathArg(bin)} "$@"
fi
exec git "$@"
`, { mode: 0o700 });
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
  ${nestedIndexCapture}
  input="$scratch/transaction-$$"
  cat > "$input" || exit 1
  # Drivers inherit the proxy but can bypass the hook's git shim.
  case "\${GIT_TRACE2_PARENT_NAME##*/}" in
    pack-refs|update-ref) OMC_DRAIN_WRITER=\${GIT_TRACE2_PARENT_NAME##*/} ;;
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
  # Batch pinning resolves private locks relative to the merger only.
  if [ "$writer_dir" -ef ${pathArg(dirname(scratch))} ] && [ "$OMC_DRAIN_WRITER" = update-ref ] &&
     awk 'NF != 3 || ($3 !~ /^refs\\// && $3 !~ /^(${operationRefs.join('|')})$/) { bad=1 } END { exit bad || NR < 2 }' "$input"; then
    ln "$input" "$input.pending" || exit 1
    while [ -e "$input.pending" ]; do
      ${process.platform === 'win32' ? ':' : `kill -0 ${process.pid} || exit 1`}
      ${process.platform === 'linux' ? `if grep -q '^State:[[:space:]]*Z' /proc/${process.pid}/status; then exit 1; fi` : ''}
      sleep 0.01
    done
    [ -e "$input.pinned" ] || exit 1
  else
  while read -r old new name; do
    # Packing creates the store before any separate loose-ref prune
    # transactions. Even an existing loose lock belongs to another writer.
    case "$name" in
      ${shellQuote(ref)}) path=${pathArg(lock)} ;;
      refs/*) path=$(git rev-parse --git-path "$name.lock") || exit 1 ;;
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
        case "$name" in
          refs/bisect/*|refs/worktree/*|refs/rewritten/*) target="$private_prefix$name" ;;
        esac
        mkdir -p "$scratch/\${target%/*}" || exit 1
        # Git forbids .lock on every ref component, so pins cannot be directories.
        pin "$path" "$target.lock" ;;
    esac
    case "$name:$new" in
      refs/*:*[!0]*) continue ;;
      refs/*:0*)
        packed=$(git rev-parse --git-path packed-refs) || exit 1
        if [ -f "$packed.lock" ] && [ -f "$packed.new" ] &&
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
    const preamble = name === 'reference-transaction' ? capture : '';
    // Git exports its -c overrides to hooks. Nested Git calls in the user's
    // hook must see the caller's configuration, including the real hooks path.
    writeFileSync(join(proxy, name), `#!/bin/sh
${preamble}original=${pathArg(join(hooks, name))}
if [ "$OMC_DRAIN_NESTED" = 1 ]; then
  original="$OMC_DRAIN_HOOKS/${name}"
  # Keep Git's quoting on both sides, including -c added by alias expansion.
  before=\${GIT_CONFIG_PARAMETERS%\\'omc.${marker}-begin\\'*}
  after=\${GIT_CONFIG_PARAMETERS#*\\'omc.${marker}-end\\'=\\'true\\'}
  export GIT_CONFIG_PARAMETERS="$before$after"
else
  export GIT_CONFIG_PARAMETERS="$OMC_DRAIN_PARENT_CONFIG"
fi
[ -f "$original" ] && [ -x "$original" ] || exit 0
unset OMC_DRAIN_PARENT_CONFIG OMC_DRAIN_NESTED OMC_DRAIN_WRITER OMC_DRAIN_HOOKS
export PATH="$(cd ${pathArg(bin)} && pwd):$PATH"
exec "$original" "$@"
`, { mode: 0o700 });
  }
  return { scope: scope.split(sep).join('/'), bin };
}

function sameFile(a: string, b: string): boolean {
  const left = lstatSync(a, { bigint: true, throwIfNoEntry: false });
  const right = lstatSync(b, { bigint: true, throwIfNoEntry: false });
  return !!left?.isFile() && !!right?.isFile() && left.ino !== 0n && left.ino === right.ino && left.dev === right.dev;
}

// Reject unacknowledged transactions early enough for Git to roll back.
// A partial capture must never acknowledge the batch or be replayed at timeout.
function captureBatches(scratch: string, leader: string, deadline: number, budget: { pins: number; exhausted: boolean }): void {
  const checkBudget = () => {
    if (Date.now() >= deadline - 100) {
      budget.exhausted = true;
      throw new DrainTimeout();
    }
  };
  const dir = dirname(scratch);
  let files: string[];
  try {
    files = readdirSync(scratch);
  } catch {
    return; // A missing reservation must not prevent deadline enforcement.
  }
  for (const file of files) {
    if (!/^transaction-\d+\.pending$/.test(file)) continue;
    const pending = join(scratch, file);
    try {
      checkBudget();
      const common = commonDir(dir);
      const pin = (source: string, target: string) => {
        if (sameFile(source, target)) return;
        mkdirSync(dirname(target), { recursive: true });
        if (existsSync(target)) unlinkSync(target);
        linkSync(source, target);
        budget.pins++;
      };
      const deletions = new Set<string>();
      for (const line of readFileSync(pending, 'utf8').trimEnd().split('\n')) {
        checkBudget();
        const [, next, name] = line.split(' ');
        if (operationRefs.includes(name)) {
          // Git may report HEAD alongside the leader without a separate lock.
          const pseudo = join(dir, name + '.lock');
          if (existsSync(pseudo)) pin(pseudo, join(scratch, name + '-pin'));
          continue;
        }
        if (/^0+$/.test(next)) deletions.add(name);
        const root = /^refs\/(bisect|worktree|rewritten)\//.test(name) ? dir : common;
        const lock = checkoutFile(root, name + '.lock');
        if (!lock || !name.startsWith('refs/')) throw new Error('Invalid batch ref');
        pin(lock, join(scratch, name === leader ? 'leader-pin' : name + '.lock'));
        if (name === leader && existsSync(join(dir, 'HEAD.lock'))) {
          pin(join(dir, 'HEAD.lock'), join(scratch, 'HEAD-pin'));
        }
      }
      // Loose-only deletions are captured by the inner transaction hook.
      const packed = join(common, 'packed-refs');
      if (deletions.size && existsSync(packed + '.lock') && existsSync(packed)) {
        if (existsSync(packed + '.new')) {
          const records = (path: string) => readFileSync(path, 'utf8').split('\n').map(line => {
            checkBudget();
            return line.split(' ')[1];
          });
          const remaining = new Set(records(packed + '.new'));
          if (records(packed).some(name => deletions.has(name) && !remaining.has(name))) {
            pin(packed + '.lock', join(scratch, 'packed-refs.lock'));
            pin(packed + '.new', join(scratch, 'packed-refs.new'));
          }
        }
      }
      checkBudget();
      renameSync(pending, pending.replace(/pending$/, 'pinned'));
    } catch {
      // Reject the transaction so Git rolls back rather than running an
      // unprotected hook. Never remove a lock by name alone.
      try { unlinkSync(pending); } catch { /* The timer still terminates Git. */ }
    }
  }
}

function releaseRefPins(scratch: string, deadline: number, dir = dirname(scratch), prefix = 'refs'): void {
  const directory = join(scratch, prefix);
  if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return;
  const entries = opendirSync(directory);
  try {
    for (let entry; (entry = entries.readSync());) {
      remaining(deadline);
      const name = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) releaseRefPins(scratch, deadline, dir, name);
      if (!entry.isFile() || !name.endsWith('.lock')) continue;
      const root = /^refs\/(bisect|worktree|rewritten)\//.test(name) ? dir : commonDir(dir);
      const lock = checkoutFile(root, name);
      const pin = join(scratch, name);
      if (lock && sameFile(pin, lock)) unlinkSync(lock);
      // Consume completed pins so the next claimant resumes at remaining locks.
      unlinkSync(pin);
    }
  } finally {
    entries.closeSync();
  }
}

// A shallow fetch holds this lock open during pack transfer, before any
// reference transaction. Require a writable descriptor in our Git group.
function captureShallowLock(scratch: string, group: number): void {
  if (process.platform !== 'linux') return;
  try {
    const lock = join(commonDir(dirname(scratch)), 'shallow.lock');
    const target = lstatSync(lock, { bigint: true, throwIfNoEntry: false });
    if (!target?.isFile() || !target.ino) return;
    for (const id of readdirSync('/proc')) {
      if (!/^\d+$/.test(id)) continue;
      const proc = `/proc/${id}`;
      try {
        const stat = readFileSync(`${proc}/stat`, 'utf8');
        if (Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[2]) !== group ||
            readFileSync(`${proc}/comm`, 'utf8').trim() !== 'git') continue;
        for (const fd of readdirSync(`${proc}/fd`)) {
          const open = statSync(`${proc}/fd/${fd}`, { bigint: true, throwIfNoEntry: false });
          if (open?.ino !== target.ino || open.dev !== target.dev) continue;
          const flags = /^flags:\s+([0-7]+)/m.exec(readFileSync(`${proc}/fdinfo/${fd}`, 'utf8'));
          if (!flags || !(parseInt(flags[1], 8) & 3)) continue;
          const pin = join(scratch, 'shallow.lock');
          linkSync(lock, pin);
          const pinned = lstatSync(pin, { bigint: true });
          if (pinned.ino !== target.ino || pinned.dev !== target.dev) unlinkSync(pin);
          return;
        }
      } catch {
        // Processes may exit or deny inspection.
      }
    }
  } catch {
    // Never prevent cancellation or remove an unverifiable lock.
  }
}

// The exclusive link to our owner record reserves Git's index.lock name.
function releaseReservation(scratch: string, leaderLock?: string, deadline = Infinity): void {
  const owner = join(scratch, 'owner');
  const lock = join(dirname(scratch), 'index.lock');
  if (sameFile(owner, lock)) {
    if (leaderLock) {
      releaseNestedIndex(scratch, commonDir(dirname(scratch)));
      releaseRefPins(scratch, deadline);
      remaining(deadline);
      for (const name of ['packed-refs.new', 'packed-refs.lock', 'shallow.lock']) {
        const path = join(commonDir(dirname(scratch)), name);
        if (sameFile(join(scratch, name), path)) unlinkSync(path);
      }
      if (sameFile(join(scratch, 'leader-pin'), leaderLock)) unlinkSync(leaderLock);
      const common = commonDir(dirname(scratch));
      releaseRefPins(join(scratch, 'main'), deadline, common);
      const releasePseudo = (pins: string, dir: string, prefix = '') => {
        for (const name of operationRefs) {
          const path = join(dir, name + '.lock');
          if (sameFile(join(pins, prefix + name + '-pin'), path)) unlinkSync(path);
        }
      };
      releasePseudo(scratch, dirname(scratch));
      releasePseudo(scratch, common, 'common-');
      const worktrees = join(scratch, 'worktrees');
      if (lstatSync(worktrees, { throwIfNoEntry: false })?.isDirectory()) {
        for (const entry of readdirSync(worktrees, { withFileTypes: true })) {
          remaining(deadline);
          if (!entry.isDirectory()) continue;
          const pins = join(worktrees, entry.name);
          const dir = join(common, 'worktrees', entry.name);
          releaseRefPins(pins, deadline, dir);
          releasePseudo(pins, dir);
        }
      }
    }
    unlinkSync(lock);
  }
  rmSync(scratch, { recursive: true, force: true });
}

function commonDir(dir: string): string {
  return resolve(dir, readFileSync(join(dir, 'commondir'), 'utf8').trim());
}

export function recoverDrainReservation(dir: string, leaderRef: string, deadline = Infinity): void {
  const lock = join(dir, 'index.lock');
  const stat = lstatSync(lock, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink < 2 || stat.size > 1024) return;
  try {
    const owner = JSON.parse(readFileSync(lock, 'utf8'));
    const { host, name } = owner;
    if (host !== hostname() || !/^omc-drain-[a-zA-Z0-9]{6}$/.test(name)) return;
    const scratch = join(dir, name);
    if (!lstatSync(scratch).isDirectory() || !sameFile(join(scratch, 'owner'), lock)) return;
    if (!sameFile(join(scratch, 'deferred'), lock) && !reservationExited(owner)) return;
    // A detached POSIX group or the Windows Job host can outlive the runtime.
    const child = join(scratch, 'git-pid');
    const prior = readdirSync(scratch).find(name => name.startsWith('recovering-'));
    if (prior) {
      const match = /^recovering-(\d+)(?:\.([\w-]+))?$/.exec(prior);
      if (!match || !reservationExited({
        pid: Number(match[1]),
        process_started_at: match[2] && Buffer.from(match[2], 'base64url').toString(),
      })) return;
    }
    const source = prior ? join(scratch, prior) : child;
    if (!reservationExited(JSON.parse(readFileSync(source, 'utf8')), process.platform !== 'win32')) return;
    // Rename atomically elects one restart without destroying the Git PID.
    // A later restart can take over if this process dies during pin cleanup.
    const identity = currentStrictProcessStartIdentity();
    const suffix = identity ? '.' + Buffer.from(identity).toString('base64url') : '';
    const claim = join(scratch, `recovering-${process.pid}${suffix}`);
    renameSync(source, claim);
    try {
      remaining(deadline);
      if (existsSync(join(scratch, 'index'))) recoverDrainIndex(scratch, dir, undefined, deadline);
      releaseReservation(scratch, join(commonDir(dir), leaderRef + '.lock'), deadline);
    } catch (error) {
      renameSync(claim, child); // Allow a retry in this same runtime.
      throw error;
    }
  } catch (error) {
    if (error instanceof DrainTimeout) throw error;
    // An unrecognized lock or an unverifiable owner is never ours to remove.
  }
}

// Never follow a directory symlink out of the merger when inspecting an
// incoming Git path. A blocked path cannot be a new checkout file.
function checkoutFile(root: string, name: string): string | undefined {
  const parts = name.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' ||
      (process.platform === 'win32' && /[\\:]/.test(part)))) return;
  let parent = root;
  for (const part of parts.slice(0, -1)) {
    parent = join(parent, part);
    const stat = lstatSync(parent, { throwIfNoEntry: false });
    if (stat && !stat.isDirectory()) return;
  }
  return join(root, name);
}

// A cancelled smudge can leave new files on disk before Git installs the
// index. Move those paths out of the way, retaining any concurrent edits.
function setAsideCheckout(merger: string, additions: string[], deadline: number): void {
  let saved: string | undefined;
  for (const name of additions) {
    remaining(deadline);
    const path = checkoutFile(merger, name);
    if (!path) continue;
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile() && !stat?.isSymbolicLink()) continue;
    saved ??= mkdtempSync(merger + '-interrupted-');
    const target = join(saved, name);
    mkdirSync(dirname(target), { recursive: true });
    renameSync(path, target);
  }
  if (saved) console.warn(`[team/merge-orchestrator] Interrupted checkout files preserved in ${saved}`);
}

function recoverCheckout(scratch: string, merger: string, base: string, candidates: string[], timeout: number, deadline: number): boolean {
  // Refreshing stat data may rewrite the index before checkout. For sets too
  // large for Windows argv, query additions relative to the verified base.
  const query = Buffer.byteLength(candidates.join('\0')) + candidates.length * 3 < 24_000
    ? ['--literal-pathspecs', 'ls-files', '-z', '--', ...candidates]
    : ['diff-index', '--cached', '--no-renames', '--name-only', '--diff-filter=A', '-z', base, '--'];
  const files = spawnSync('git', ['-c', 'core.fsmonitor=false', ...query], {
    cwd: merger, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_INDEX_FILE: join(scratch, 'index') },
    encoding: 'utf8', windowsHide: true, timeout: Math.min(timeout, remaining(deadline)), killSignal: 'SIGKILL',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (files.error || files.status !== 0) return false;
  const tracked = new Set(files.stdout.split('\0'));
  setAsideCheckout(merger, candidates.filter(name => !tracked.has(name)), deadline);
  return true;
}

/** Drain serializes Git commands. One timer covers both the mutex wait and every child. */
export function createDrainGit(deadline: number, mergerPath: string, leaderRef: string) {
  const env = {
    ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0',
    // Trace2 exports the actual command hierarchy to reference hooks.
    GIT_TRACE2: /^(?:0|false|off|no|)$/i.test(process.env.GIT_TRACE2 ?? '')
      ? (process.platform === 'win32' ? '1' : '/dev/null') : process.env.GIT_TRACE2,
    OMC_DRAIN_PARENT_CONFIG: process.env.GIT_CONFIG_PARAMETERS,
  };
  let leaderLock: string | undefined;
  let scratch: string | undefined;
  let additions: string[] = [];
  let checkoutBase = '';
  let active: ChildProcessWithoutNullStreams | undefined;
  let finishTimeout: (() => void) | undefined;
  let unverifiedGroup = false;
  let windows: ReturnType<typeof startWindowsDrainGit> | undefined;
  let expired = false;
  let terminationDeadline = Infinity;
  const cleanup = { pins: 0, exhausted: false };
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<'drain-timeout'>(resolve => {
    timer = setTimeout(() => {
      expired = true;
      if (windows) {
        void windows.stop().then(() => resolve('drain-timeout'));
        return;
      }
      if (!active?.pid) return resolve('drain-timeout');
      const child = active;
      const pid = active.pid;
      if (scratch) captureShallowLock(scratch, pid);
      // Let Git remove its index lock. Hooks can close their pipes and ignore TERM,
      // so finish the group even when Git exits before the escalation timer.
      const force = () => {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          // The detached group may already be gone. Never signal a recycled PID.
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }
      };
      if (child.exitCode === null && child.signalCode === null) void killProcessTree(pid, 'SIGTERM');
      else force();
      // An overdue finish retry can run before an overdue escalation. Only
      // start the reap window once SIGKILL has actually been dispatched.
      const escalation = setTimeout(() => {
        force();
        terminationDeadline = Date.now() + 50;
      }, 50);
      child.stdout.destroy();
      child.stderr.destroy();
      finishTimeout = () => {
        clearTimeout(escalation);
        resolve('drain-timeout');
      };
    }, Math.max(0, deadline - Date.now()));
    timer.unref();
  });

  async function run(cwd: string, args: string[], input?: string, proxy?: ReturnType<typeof installDrainHooks>): Promise<string> {
    if (expired || Date.now() >= deadline) throw new DrainTimeout();
    const indexDir = cwd === mergerPath ? scratch : undefined;
    // Keep the real Git directory for conditional settings. Only the index is private.
    // Automatic maintenance can start untracked pack-refs writers during fetch or merge.
    const argv = ['-c', 'maintenance.auto=false'];
    if (indexDir) argv.push('-c', 'submodule.recurse=false');
    // A rejecting hook can enable a new monitor. Neither diagnosis nor
    // rollback should call it while handling the original failure.
    if (['diff', 'diff-index', 'diff-files', 'status'].includes(args[0]) ||
        (args[0] === 'merge' && args[1] === '--abort')) argv.push('-c', 'core.fsmonitor=false');
    if (proxy) argv.push('-c', 'include.path=' + proxy.scope);
    // Both the legacy conflict preview and checkout recovery can list more
    // paths than the runners' bounded stdout. Git commands run serially.
    const paths = indexDir && args[0] === 'diff' && ['--name-only', '--name-status'].includes(args[1])
      ? join(indexDir, 'diff-paths') : undefined;
    if (paths) argv.push('diff', `--output=${paths.split(sep).join('/')}`, ...args.slice(1));
    else argv.push(...args);
    try {
      const { status, stdout } = process.platform === 'win32'
        ? await (windows ??= startWindowsDrainGit(env)).run(cwd, argv, input, indexDir)
        : await runPosix(cwd, argv, input, indexDir, args[0] === 'fetch' ? proxy?.bin : undefined);
      if (cleanup.exhausted || Date.now() >= deadline) throw new DrainTimeout();
      if (status !== 0) {
        throw Object.assign(new Error(`git ${args[0]} exited ${status}`), { status, stdout });
      }
      return (paths ? readFileSync(paths, 'utf8') : stdout).trimEnd();
    } catch (err) {
      if (expired) throw new DrainTimeout();
      throw err;
    }
  }

  function runPosix(cwd: string, args: string[], input?: string, indexDir?: string, transportBin?: string) {
    return new Promise<{ status: number | null; stdout: string }>((resolve, reject) => {
      // Register the detached group before Git can write. If the runtime
      // died before registration, do not start work after a restart took over.
      // The shell execs Git in place and passes every Git argument verbatim.
      // Local fetch strips Git config overrides before launching upload-pack.
      // Put the scoped writer shim ahead of Git's own PATH prefix, keeping
      // the real exec directory available for installed transport helpers.
      const launch = `read -r ready && [ "$ready" = registered ] || exit 1
${transportBin ? `export OMC_DRAIN_EXEC_PATH="$(git --exec-path)"
export PATH="$OMC_DRAIN_EXEC_PATH:$PATH"
export GIT_EXEC_PATH=${shellQuote(transportBin)}` : ''}
exec git "$@"`;
      const child = spawn(indexDir ? '/bin/sh' : 'git', indexDir
        ? ['-c', launch, 'omc-drain', ...args]
        : args, {
        cwd, windowsHide: true, detached: true,
        env: indexDir ? { ...env, GIT_INDEX_FILE: join(indexDir, 'index') } : env,
      });
      active = child;
      let stdout = '';
      let overflow = false;
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        if (stdout.length + chunk.length > 1024 * 1024) overflow = true;
        else if (!overflow) stdout += chunk;
      });
      child.stderr.resume();
      let failure: Error | undefined;
      child.once('error', err => { failure = err; });
      child.stdin.on('error', err => { failure = err; });
      try {
        if (indexDir && child.pid) {
          registerWriter(indexDir, child.pid);
          child.stdin.write('registered\n');
        }
        child.stdin.end(input);
      } catch (err) {
        failure = err as Error;
        child.stdin.end();
      }
      // Redirected hook children can survive close. Keep the group registered
      // (including git-pid for restart) until no writer can still be running.
      const finish = (status: number | null) => {
        if (child.pid && !exited(child.pid, true)) {
          if (Date.now() < terminationDeadline) {
            setTimeout(() => finish(status), 10);
            return;
          }
          unverifiedGroup = true;
        }
        active = undefined;
        finishTimeout?.();
        if (failure) return reject(failure);
        if (overflow) return reject(new Error(`git ${args[0]} output too large`));
        resolve({ status, stdout });
      };
      child.once('close', finish);
    });
  }

  async function prepareCheckout(leaderSha: string, tree: string | undefined, workerSha: string): Promise<void> {
    if (!scratch) return;
    // A configured strategy (e.g. resolve) may keep worker paths which
    // merge-tree relocated under a directory rename.
    const candidates = new Set<string>();
    for (const tip of tree ? [tree, workerSha] : [workerSha]) {
      const names = await run(mergerPath, [
        'diff', '--name-only', '--no-renames', '--diff-filter=A', '-z', leaderSha, tip, '--',
      ]);
      for (const name of names.split('\0')) {
        if (Date.now() >= deadline) throw new DrainTimeout();
        if (name) candidates.add(name);
      }
    }
    if (!tree) await addDirectoryRenameCandidates(run, mergerPath, leaderSha, workerSha, candidates, deadline);
    await addSubtreeCandidates(run, mergerPath, leaderRef, leaderSha, workerSha, candidates, deadline);
    checkoutBase = leaderSha;
    additions = [...candidates];
  }

  function emptyDirectoryTree(path: string): boolean {
    if (Date.now() >= deadline) throw new DrainTimeout();
    return readdirSync(path, { withFileTypes: true }).every(entry =>
      entry.isDirectory() && emptyDirectoryTree(join(path, entry.name)));
  }

  const git: DrainGit = async (cwd, ...args) => {
    if (!scratch && cwd === mergerPath && (args[0] === 'reset' || args[0] === 'read-tree')) {
      const dir = await run(cwd, ['rev-parse', '--absolute-git-dir']);
      const common = commonDir(dir);
      recoverDrainReservation(dir, leaderRef, deadline);
      remaining(deadline);
      const temp = mkdtempSync(join(dir, 'omc-drain-'));
      try {
        const owner = join(temp, 'owner');
        const process_started_at = windows?.runtimeStart ?? currentStrictProcessStartIdentity();
        writeFileSync(owner, JSON.stringify({ host: hostname(), pid: process.pid, process_started_at, name: basename(temp) }));
        registerWriter(temp, windows?.pid ?? process.pid, windows ? windows.hostStart : process_started_at);
        linkSync(owner, join(dir, 'index.lock'));
        // Recovery must never publish a copy interrupted by a runtime crash.
        copyFileSync(join(dir, 'index'), join(temp, 'index.lock'));
        renameSync(join(temp, 'index.lock'), join(temp, 'index'));
        leaderLock = join(common, leaderRef + '.lock');
        scratch = temp;
      } catch (err) {
        releaseReservation(temp);
        throw err;
      }
    }
    if (!scratch || !leaderLock || cwd !== mergerPath || !['reset', 'read-tree', 'checkout', 'merge', 'merge-tree', 'fetch'].includes(args[0])) {
      return run(cwd, args);
    }

    // Index hooks and preview drivers can launch ref writers. A prior command can change the hook directory
    // or install new hooks in place, so the proxy belongs to one Git invocation.
    const hooks = resolve(cwd, await run(cwd, ['rev-parse', '--git-path', 'hooks/']));
    const proxy = installDrainHooks(hooks, scratch, leaderRef, leaderLock);
    const indexDir = scratch;
    const invoke = async () => {
      const batches = setInterval(() => {
        if (!expired) captureBatches(indexDir, leaderRef, deadline, cleanup);
      }, 10);
      try {
        return await run(cwd, args, undefined, proxy);
      } finally {
        clearInterval(batches);
      }
    };
    if (args[0] === 'merge' && args[1] === '--no-ff') {
      const replaceable = additions.filter(name => {
        if (Date.now() >= deadline) throw new DrainTimeout();
        const path = checkoutFile(cwd, name);
        if (!path) return false;
        const stat = lstatSync(path, { throwIfNoEntry: false });
        // Git can replace a tree containing directories only, but not user files.
        return !stat || (stat.isDirectory() && emptyDirectoryTree(path));
      });
      if (replaceable.length) {
        const journal = join(indexDir, 'checkout.json');
        writeFileSync(journal + '.tmp', JSON.stringify({ base: checkoutBase, candidates: replaceable }));
        renameSync(journal + '.tmp', journal);
        try {
          return await invoke();
        } finally {
          if (!expired) unlinkSync(journal);
        }
      }
    }
    return invoke();
  };

  async function dispose(): Promise<void> {
    clearTimeout(timer);
    if (windows) await windows.stop();
    if (!scratch || unverifiedGroup || active) return;
    try {
      const dir = dirname(scratch);
      if (!sameFile(join(scratch, 'owner'), join(dir, 'index.lock'))) return;
      // Large batches can take longer to unlink than the entire reap window.
      // Leave ownership intact for restart rather than walking the pin tree
      // after the shutdown deadline. Small batches still release immediately.
      if (cleanup.pins > 4096 && (cleanup.exhausted || Date.now() >= deadline)) {
        linkSync(join(scratch, 'owner'), join(scratch, 'deferred'));
        return;
      }
      recoverDrainIndex(scratch, dir, mergerPath);
    } catch (error) {
      // Git has stopped. Hand the intact reservation to startup recovery,
      // even if another drain starts in the same long-lived runtime.
      linkSync(join(scratch, 'owner'), join(scratch, 'deferred'));
      console.warn('[team/merge-orchestrator] Deferred drain index recovery:', error);
      return;
    }
    releaseReservation(scratch, expired ? leaderLock : undefined);
  }

  return { deadline, git, run, timeout, prepareCheckout, dispose };
}
