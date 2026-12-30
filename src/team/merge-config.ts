// src/team/merge-config.ts

/**
 * Git config normalization and override helpers shared by the merge
 * coordinator and orchestrator, including the temporary post-merge hook
 * wrapper directory.
 */

import { execFileSync } from 'node:child_process';
import { accessSync, constants, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { shellQuote } from './tmux-session.js';

/** ASCII-only case folding, matching Git's tolower() and strcasecmp(). */
export function asciiLowerCase(value: string): string {
  return value.replace(/[A-Z]/g, char => String.fromCharCode(char.charCodeAt(0) + 32));
}

// Git hooks forwarded by the temporary wrapper directory. The wrapper resolves
// each hook from the checkout Git runs it in, so a relative or versioned
// core.hooksPath can add or remove validators with the tree. post-merge is
// intentionally absent: its callers run it separately.
const CANDIDATE_HOOK_NAMES = [
  'applypatch-msg', 'pre-applypatch', 'post-applypatch', 'pre-commit',
  'pre-merge-commit', 'prepare-commit-msg', 'commit-msg', 'post-commit',
  'pre-rebase', 'post-checkout', 'pre-push', 'pre-receive', 'update',
  'proc-receive', 'post-receive', 'post-update', 'reference-transaction',
  'push-to-checkout', 'pre-auto-gc', 'post-rewrite', 'sendemail-validate',
  'fsmonitor-watchman', 'p4-changelist', 'p4-prepare-changelist',
  'p4-post-changelist', 'p4-pre-submit', 'post-index-change',
] as const;

/** Checkout whose files supply uncommitted hooks, and the leader commit the merge starts from. */
export interface HookSource {
  checkout: string;
  leaderSha: string;
}

/**
 * Canonicalize a Git config key for comparison: section and variable names
 * are case-insensitive, while the subsection between the first and last dot
 * is case-sensitive (for example branch.HEAD vs branch.head and filter drivers).
 */
export function canonicalConfigKey(key: string): string {
  const firstDot = key.indexOf('.');
  if (firstDot < 0) return asciiLowerCase(key);
  const lastDot = key.lastIndexOf('.');
  const section = asciiLowerCase(key.slice(0, firstDot));
  const variable = asciiLowerCase(key.slice(lastDot + 1));
  if (firstDot === lastDot) return `${section}.${variable}`;
  return `${section}${key.slice(firstDot, lastDot + 1)}${variable}`;
}

/** gpg.program is a legacy spelling of gpg.openpgp.program; Git lets the last one win. */
function configComparisonKey(key: string): string {
  return key === 'gpg.openpgp.program' ? 'gpg.program' : key;
}

/** Hook name from a `hook.<name>.event` key, preserving its case. */
function hookEventName(key: string): string | undefined {
  const firstDot = key.indexOf('.');
  const lastDot = key.lastIndexOf('.');
  if (firstDot < 0 || lastDot <= firstDot) return undefined;
  if (asciiLowerCase(key.slice(0, firstDot)) !== 'hook') return undefined;
  if (asciiLowerCase(key.slice(lastDot + 1)) !== 'event') return undefined;
  return key.slice(firstDot + 1, lastDot);
}

export interface PostMergeHookConfigOverrides {
  args: string[];
  env: Record<string, string>;
}

/**
 * Git arguments that remove only `post-merge` from config-defined hooks
 * (`hook.<name>.event`, Git 2.54+; config-defined hooks ignore core.hooksPath)
 * while keeping the native execution order of every hook on its other events.
 * Reads the effective configuration in `cwd`, which includes config scopes and
 * includes in parse order. Git runs configured hooks in the order it parses
 * their event entries and appends the traditional hooks last, so resetting a
 * hook and restoring it later would move it behind the hooks that followed it.
 * Every configured hook is cleared and its remaining events are re-emitted in
 * their original order: Git removes hooks from an event list with a swap and
 * append, so re-registering a single hook would scramble the others. Returns
 * no arguments when no config-defined hook listens for `post-merge`, which also
 * covers older Git. A hook name containing `=` cannot be passed with `-c`
 * (which splits at the first `=`), so those use `--config-env` with the
 * returned environment.
 */
export function postMergeHookConfigOverrides(
  cwd: string,
  configArgs: string[] = [],
): PostMergeHookConfigOverrides {
  const output = execFileSync('git', [...configArgs, 'config', '--null', '--list'], {
    cwd,
    encoding: 'utf-8',
    stdio: 'pipe',
    windowsHide: true,
  });
  // Mirror Git's hook-event parse: an empty value clears the hook from every
  // event, while a value removes it from that event's list and appends it.
  // Git's remove swaps the last entry into the gap, so reproduce that order.
  const removeHook = (hooks: string[], name: string): void => {
    const index = hooks.indexOf(name);
    if (index < 0) return;
    hooks[index] = hooks[hooks.length - 1]!;
    hooks.pop();
  };
  const hooksByEvent = new Map<string, string[]>();
  for (const entry of output.split('\0')) {
    if (!entry) continue;
    const newline = entry.indexOf('\n');
    if (newline < 0) continue; // hook.<name>.event requires a value.
    const name = hookEventName(entry.slice(0, newline));
    if (name === undefined) continue;
    const event = entry.slice(newline + 1);
    if (event === '') {
      for (const hooks of hooksByEvent.values()) removeHook(hooks, name);
      continue;
    }
    const hooks = hooksByEvent.get(event) ?? [];
    removeHook(hooks, name);
    hooks.push(name);
    hooksByEvent.set(event, hooks);
  }
  if (!hooksByEvent.get('post-merge')?.length) return { args: [], env: {} };
  const args: string[] = [];
  const env: Record<string, string> = {};
  let envIndex = 0;
  const addEvent = (name: string, event: string): void => {
    if (!name.includes('=')) {
      args.push('-c', `hook.${name}.event=${event}`);
    } else {
      const envName = `OMC_HOOK_EVENT_${envIndex++}`;
      args.push(`--config-env=hook.${name}.event=${envName}`);
      env[envName] = event;
    }
  };
  // Clear every configured hook first so each event list is empty, then append
  // the surviving events in their native order.
  const configured = new Set<string>();
  for (const hooks of hooksByEvent.values()) {
    for (const name of hooks) configured.add(name);
  }
  for (const name of configured) addEvent(name, '');
  for (const [event, hooks] of hooksByEvent) {
    if (event === 'post-merge') continue;
    for (const name of hooks) addEvent(name, event);
  }
  return { args, env };
}

/**
 * Return only the settings that differ from what Git already reads in `cwd`.
 * Replaying unchanged values with `-c` exports GIT_CONFIG_PARAMETERS and can
 * override repository config that a hook, filter or merge driver updates
 * before its child Git commands.
 */
function hookConfigOverrides(cwd: string, settings: string[]): string[] {
  if (settings.length === 0) return [];
  const effective = new Map<string, Array<string | null>>();
  try {
    const output = execFileSync('git', ['config', '--null', '--list'], {
      cwd,
      encoding: 'utf-8',
      stdio: 'pipe',
      windowsHide: true,
    });
    for (const entry of output.split('\0').filter(Boolean)) {
      const newline = entry.indexOf('\n');
      const key = configComparisonKey(canonicalConfigKey(newline < 0 ? entry : entry.slice(0, newline)));
      // A key without a value is implicit true; keep it distinct from an empty value.
      const value = newline < 0 ? null : entry.slice(newline + 1);
      const values = effective.get(key) ?? [];
      values.push(value);
      effective.set(key, values);
    }
  } catch {
    return settings;
  }
  const grouped = new Map<string, { settings: string[]; values: Array<string | null> }>();
  for (const setting of settings) {
    const separator = setting.indexOf('=');
    const key = configComparisonKey(canonicalConfigKey(separator < 0 ? setting : setting.slice(0, separator)));
    const value = separator < 0 ? null : setting.slice(separator + 1);
    const group = grouped.get(key) ?? { settings: [], values: [] };
    group.settings.push(setting);
    group.values.push(value);
    grouped.set(key, group);
  }
  const overrides: string[] = [];
  for (const [key, group] of grouped) {
    const current = effective.get(key) ?? [];
    // Every key readMergeConfig() forwards, its aliases, and branch.<name>.mergeOptions
    // are single-valued in Git with last-one-wins semantics; compare final values.
    const currentLast = current.length ? current[current.length - 1] : undefined;
    const settingLast = group.values[group.values.length - 1];
    if (currentLast === settingLast) continue;
    overrides.push(...group.settings);
  }
  return overrides;
}

/**
 * Build `-c` overrides for settings taken from another checkout. Keep only the
 * settings that differ from what Git already reads in `cwd`, so child Git
 * processes in that directory do not see stale GIT_CONFIG_PARAMETERS values.
 */
export function mergeConfigArgs(cwd: string, settings: string[] = []): string[] {
  return hookConfigOverrides(cwd, settings).flatMap(setting => ['-c', setting]);
}

/** Quote one `-c` setting for GIT_CONFIG_PARAMETERS. Every Git version reads a whole quoted `key=value`; Git before 2.31 reads nothing else. */
export function gitConfigParameterWord(text: string): string {
  return `'${text.replace(/['!]/g, char => (char === "'" ? "'\\''" : "'\\!'"))}'`;
}

/**
 * Create a temporary hooks directory whose wrappers forward every configured
 * hook except `post-merge` to the hook resolved for the checkout Git runs it
 * in. Callers that ran post-merge separately install it with
 * `-c core.hooksPath=<dir>` and the config hook overrides from
 * `postMergeHookConfigOverrides` (which remove only the post-merge event from
 * config-defined hooks on Git 2.54+) and remove the directory when done.
 *
 * With `source`, a hook missing from the checkout Git runs in (for example
 * the merger worktree, which has only tracked files) also falls back to a hook
 * file in the source checkout's hooks folder when both resolve to the same
 * hooks folder path inside their checkouts. A hook that `leaderSha` has is not
 * used: the merge deleted it. A dangling link that matches the leader's link
 * chain and resolves to a working leader hook runs that hook; a dangling link
 * whose chain differs fails the merge if either link leads to a file in the
 * leader, and is ignored otherwise. `hookNames` selects other hooks to
 * forward.
 */
export function createPostMergeSuppressedHookDir(
  options: { source?: HookSource; hookNames?: readonly string[] } = {},
): string {
  const hooksDir = mkdtempSync(join(tmpdir(), 'omc-merge-hooks-'));
  const leaderRoot = options.source?.checkout;
  try {
    const executableCheck = process.platform === 'win32'
      ? '[ -f "$hook" ] || exit 0'
      : '[ -f "$hook" ] && [ -x "$hook" ] || exit 0';
    const leaderExecutableCheck = process.platform === 'win32'
      ? '[ -f "$omc_leader_hook" ] || exit 0'
      : '[ -f "$omc_leader_hook" ] && [ -x "$omc_leader_hook" ] || exit 0';
    // Git exports -c settings to hooks in GIT_CONFIG_PARAMETERS. Git 2.31+
    // quotes key and value separately ('key'='value'); older Git quotes the
    // whole word ('key=value'). Match the exact encoded form of our own last
    // override and drop only it, leaving the user's other -c settings intact.
    const overrideNew = `'core.hooksPath'=${gitConfigParameterWord(hooksDir)}`;
    const overrideOld = gitConfigParameterWord(`core.hooksPath=${hooksDir}`);
    const hooksDirLiteral = shellQuote(hooksDir);
    const hooksDirPosixLiteral = shellQuote(hooksDir.replace(/\\/g, '/'));
    for (const name of options.hookNames ?? CANDIDATE_HOOK_NAMES) {
      const wrapper = join(hooksDir, name);
      const lines = [
        '#!/bin/sh',
        `omc_hooks_dir=${hooksDirLiteral}`,
        `omc_hooks_dir_posix=${hooksDirPosixLiteral}`,
        `omc_override_new=${shellQuote(overrideNew)}`,
        `omc_override_old=${shellQuote(overrideOld)}`,
        'case "$GIT_CONFIG_PARAMETERS" in',
        '  "$omc_override_new"|"$omc_override_old") unset GIT_CONFIG_PARAMETERS ;;',
        '  *" $omc_override_new") GIT_CONFIG_PARAMETERS=${GIT_CONFIG_PARAMETERS%" $omc_override_new"} ;;',
        '  *" $omc_override_old") GIT_CONFIG_PARAMETERS=${GIT_CONFIG_PARAMETERS%" $omc_override_old"} ;;',
        'esac',
        `hook=$(git rev-parse --git-path ${shellQuote(`hooks/${name}`)}) || { echo "omc: failed to resolve hook ${name}" >&2; exit 1; }`,
        `case "$hook" in ''|*'`,
        `'*) echo "omc: unusable hook path for ${name}: $hook" >&2; exit 1 ;; esac`,
        `case "$hook" in /*|[A-Za-z]:*) ;; *) hook="$PWD/$hook" ;; esac`,
        'case "$hook" in',
        '  "$omc_hooks_dir"|"$omc_hooks_dir"/*|"$omc_hooks_dir_posix"|"$omc_hooks_dir_posix"/*|"$0")',
        `    echo "omc: refusing to run hook wrapper as ${name}: $hook" >&2; exit 1 ;;`,
        'esac',
      ];
      if (leaderRoot) {
        // Follow symlinks so a dangling hook link can be matched against the
        // leader's link chain instead of being skipped as a missing hook.
        lines.push(
          `omc_leader_root=${shellQuote(leaderRoot)}`,
          `omc_leader_sha=${shellQuote(options.source!.leaderSha)}`,
          "omc_nl='",
          "'",
          // Resolve $2 inside checkout $1. Links above the checkout are not part of the chain.
          'omc_walk() {',
          '  omc_w_root=$(cd -P -- "$1" 2>/dev/null && pwd -P) || { echo "omc: cannot read checkout $1" >&2; exit 1; }',
          '  omc_w_resolved=$omc_w_root',
          '  omc_w_rest=$2',
          '  omc_w_chain=',
          '  omc_w_dangling=0',
          '  omc_w_steps=0',
          '  while :; do',
          '    while :; do',
          '      case "$omc_w_rest" in',
          '        /*) omc_w_rest=${omc_w_rest#/} ;;',
          '        *) break ;;',
          '      esac',
          '    done',
          '    if [ -z "$omc_w_rest" ]; then',
          '      omc_w_final=$omc_w_resolved',
          '      return',
          '    fi',
          '    case "$omc_w_rest" in',
          '      */*) omc_w_comp=${omc_w_rest%%/*}; omc_w_rest=${omc_w_rest#*/} ;;',
          '      *) omc_w_comp=$omc_w_rest; omc_w_rest= ;;',
          '    esac',
          '    case "$omc_w_comp" in',
          "      ''|.) continue ;;",
          '      ..)',
          '        case "$omc_w_resolved" in',
          '          /) ;;',
          '          *) omc_w_resolved=${omc_w_resolved%/*}; [ -n "$omc_w_resolved" ] || omc_w_resolved=/ ;;',
          '        esac',
          '        continue ;;',
          '    esac',
          '    if [ "$omc_w_resolved" = / ]; then',
          '      omc_w_next="/$omc_w_comp"',
          '    else',
          '      omc_w_next="$omc_w_resolved/$omc_w_comp"',
          '    fi',
          '    if [ -L "$omc_w_next" ]; then',
          '      omc_w_steps=$((omc_w_steps + 1))',
          '      if [ "$omc_w_steps" -gt 40 ]; then',
          '        omc_w_dangling=1',
          '        omc_w_final=$omc_w_next',
          '        return',
          '      fi',
          '      if [ ! -e "$omc_w_next" ]; then omc_w_dangling=1; fi',
          '      omc_w_target=$(readlink "$omc_w_next" 2>/dev/null)',
          '      if [ -z "$omc_w_target" ]; then',
          '        omc_w_dangling=1',
          '        omc_w_final=$omc_w_next',
          '        return',
          '      fi',
          '      omc_w_chain="$omc_w_chain$omc_w_target$omc_nl"',
          '      case "$omc_w_target" in',
          '        /*) omc_w_resolved=/; omc_w_target=${omc_w_target#/} ;;',
          '      esac',
          '      if [ -n "$omc_w_rest" ]; then',
          '        omc_w_rest="$omc_w_target/$omc_w_rest"',
          '      else',
          '        omc_w_rest=$omc_w_target',
          '      fi',
          '      continue',
          '    fi',
          '    omc_w_resolved=$omc_w_next',
          '  done',
          '}',
          'if [ -e "$hook" ]; then',
          `  ${executableCheck}`,
          '  exec "$hook" "$@"',
          'fi',
          'omc_rel=',
          'case "$hook" in',
          '  "$PWD"/*) omc_rel=${hook#"$PWD"/} ;;',
          '  *) exit 0 ;;',
          'esac',
          'omc_walk "$PWD" "$omc_rel"',
          'omc_merge_chain=$omc_w_chain',
          'if [ "$omc_w_dangling" = 1 ]; then',
          '  omc_leader_hook="$omc_leader_root/$omc_rel"',
          // Where the merged link would lead once it is in the leader checkout.
          '  case "$omc_w_final" in',
          '    "$omc_w_root"/*) omc_merged_target="$omc_leader_root/${omc_w_final#"$omc_w_root"/}" ;;',
          '    *) omc_merged_target=$omc_w_final ;;',
          '  esac',
          '  omc_walk "$omc_leader_root" "$omc_rel"',
          '  if [ "$omc_merge_chain" != "$omc_w_chain" ]; then',
          // Git ignores a dangling hook link, so only a hook that works in the leader stops the merge.
          '    [ -f "$omc_leader_hook" ] || [ -f "$omc_merged_target" ] || exit 0',
          `    echo "omc: refusing hook ${name}: dangling symlink in the merge checkout differs from the leader: $hook" >&2`,
          '    exit 1',
          '  fi',
          '  omc_leader_final=$omc_w_final',
          leaderExecutableCheck,
          '  case "$omc_leader_final" in',
          '    "$omc_w_root"/*)',
          '      omc_leader_final_rel=${omc_leader_final#"$omc_w_root"/}',
          '      if (cd "$omc_leader_root" 2>/dev/null && unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX GIT_COMMON_DIR GIT_CONFIG_PARAMETERS && git cat-file -e "$omc_leader_sha:$omc_leader_final_rel" >/dev/null 2>&1); then',
          '        exit 0',
          '      fi',
          '      ;;',
          '  esac',
          '  exec "$omc_leader_hook" "$@"',
          'fi',
          'omc_hook_dir=${hook%/*}',
          'omc_cand_dir=$omc_hook_dir',
          'omc_cand_tail=',
          'while ! omc_cand_base=$(cd -P -- "$omc_cand_dir" 2>/dev/null && pwd -P); do',
          '  if [ -e "$omc_cand_dir" ] || [ -L "$omc_cand_dir" ]; then exit 0; fi',
          '  case "$omc_cand_dir" in',
          '    */*) ;;',
          '    *) exit 0 ;;',
          '  esac',
          '  omc_cand_missing=${omc_cand_dir##*/}',
          '  omc_cand_dir=${omc_cand_dir%/*}',
          '  [ -n "$omc_cand_dir" ] || omc_cand_dir=/',
          '  if [ -n "$omc_cand_tail" ]; then omc_cand_tail="$omc_cand_missing/$omc_cand_tail"; else omc_cand_tail=$omc_cand_missing; fi',
          'done',
          'if [ -n "$omc_cand_tail" ]; then',
          '  case "$omc_cand_base" in',
          '    /) omc_cand_dir="/$omc_cand_tail" ;;',
          '    *) omc_cand_dir="$omc_cand_base/$omc_cand_tail" ;;',
          '  esac',
          'else omc_cand_dir=$omc_cand_base; fi',
          'omc_cand_root=$(cd -P -- "$PWD" 2>/dev/null && pwd -P) || exit 0',
          'case "$omc_cand_dir" in',
          '  "$omc_cand_root") omc_cand_rel=. ;;',
          '  "$omc_cand_root"/*) omc_cand_rel=${omc_cand_dir#"$omc_cand_root"/} ;;',
          '  *) exit 0 ;;',
          'esac',
          'omc_leader_hook="$omc_leader_root/$omc_rel"',
          'omc_leader_hook_dir=${omc_leader_hook%/*}',
          'omc_leader_dir=$(cd -P -- "$omc_leader_hook_dir" 2>/dev/null && pwd -P) || exit 0',
          'omc_leader_root_real=$(cd -P -- "$omc_leader_root" 2>/dev/null && pwd -P) || exit 0',
          'case "$omc_leader_dir" in',
          '  "$omc_leader_root_real") omc_leader_rel_dir=. ;;',
          '  "$omc_leader_root_real"/*) omc_leader_rel_dir=${omc_leader_dir#"$omc_leader_root_real"/} ;;',
          '  *) exit 0 ;;',
          'esac',
          '[ "$omc_cand_rel" = "$omc_leader_rel_dir" ] || exit 0',
          leaderExecutableCheck,
          `case "$omc_leader_rel_dir" in .) omc_tracked=${shellQuote(name)} ;; *) omc_tracked="$omc_leader_rel_dir/${name}" ;; esac`,
          'for omc_path in "$omc_tracked" "$omc_rel"; do',
          '  if (cd "$omc_leader_root" 2>/dev/null && unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX GIT_COMMON_DIR GIT_CONFIG_PARAMETERS && git cat-file -e "$omc_leader_sha:$omc_path" >/dev/null 2>&1); then',
          '    exit 0',
          '  fi',
          'done',
          'exec "$omc_leader_hook" "$@"',
          'exit 0',
        );
      } else {
        lines.push(
          executableCheck,
          'exec "$hook" "$@"',
        );
      }
      lines.push('');
      writeFileSync(wrapper, lines.join('\n'), { mode: 0o700 });
      accessSync(wrapper, constants.X_OK); // Fail closed if the temporary directory is mounted noexec.
    }
    return hooksDir;
  } catch (err) {
    rmSync(hooksDir, { recursive: true, force: true });
    throw err;
  }
}
