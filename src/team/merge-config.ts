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

/** One Git config setting with its key and value kept apart. A null value is a key without a value (implicit true). */
export interface GitConfigSetting {
  key: string;
  value: string | null;
}

/** Command-line config arguments and the environment their `--config-env` arguments read. */
export interface GitConfigOverrides {
  args: string[];
  env: Record<string, string>;
}

/** Parse NUL-delimited `git config --null` output, keeping the boundary between key and value. */
export function parseGitConfigSettings(output: string): GitConfigSetting[] {
  return output.split('\0').filter(Boolean).map(entry => {
    const newline = entry.indexOf('\n');
    return newline < 0
      ? { key: entry, value: null }
      : { key: entry.slice(0, newline), value: entry.slice(newline + 1) };
  });
}

/**
 * Command-line arguments for config settings. `-c` splits at the first `=`, so
 * a key containing `=` must use `--config-env` with its value in the returned
 * environment. A key without a value stays a key-only `-c`, which Git reads
 * as implicit true and is distinct from an empty value (`key=`).
 */
export function configSettingsOverrides(settings: GitConfigSetting[]): GitConfigOverrides {
  const args: string[] = [];
  const env: Record<string, string> = {};
  let envIndex = 0;
  for (const { key, value } of settings) {
    if (!key.includes('=')) {
      args.push('-c', value === null ? key : `${key}=${value}`);
      continue;
    }
    // --config-env always takes a string; Git reads a boolean key without a
    // value as true, the closest value a valueless key can have on the CLI.
    const envName = `OMC_CONFIG_VALUE_${envIndex++}`;
    args.push(`--config-env=${key}=${envName}`);
    env[envName] = value === null ? 'true' : value;
  }
  return { args, env };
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

export type PostMergeHookConfigOverrides = GitConfigOverrides;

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
  config: GitConfigOverrides = { args: [], env: {} },
): PostMergeHookConfigOverrides {
  const output = execFileSync('git', [...config.args, 'config', '--null', '--list'], {
    cwd,
    encoding: 'utf-8',
    stdio: 'pipe',
    windowsHide: true,
    env: { ...process.env, ...config.env },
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
export function hookConfigOverrides(cwd: string, settings: GitConfigSetting[]): GitConfigSetting[] {
  if (settings.length === 0) return [];
  const effective = new Map<string, Array<string | null>>();
  try {
    const output = execFileSync('git', ['config', '--null', '--list'], {
      cwd,
      encoding: 'utf-8',
      stdio: 'pipe',
      windowsHide: true,
    });
    for (const entry of parseGitConfigSettings(output)) {
      const key = configComparisonKey(canonicalConfigKey(entry.key));
      const values = effective.get(key) ?? [];
      values.push(entry.value);
      effective.set(key, values);
    }
  } catch {
    return settings;
  }
  const grouped = new Map<string, { settings: GitConfigSetting[]; values: Array<string | null> }>();
  for (const setting of settings) {
    const key = configComparisonKey(canonicalConfigKey(setting.key));
    const group = grouped.get(key) ?? { settings: [], values: [] };
    group.settings.push(setting);
    group.values.push(setting.value);
    grouped.set(key, group);
  }
  const overrides: GitConfigSetting[] = [];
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
 * Build Git config overrides for settings taken from another checkout. Keep only the
 * settings that differ from what Git already reads in `cwd`, so child Git
 * processes in that directory do not see stale GIT_CONFIG_PARAMETERS values.
 */
export function mergeConfigArgs(cwd: string, settings: GitConfigSetting[] = []): GitConfigOverrides {
  return configSettingsOverrides(hookConfigOverrides(cwd, settings));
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
 * the merger worktree, which has only tracked files) also falls back to the
 * source checkout. The hook path is followed up to the first missing part. If
 * neither `leaderSha` nor the source's own commit has that part, it is an
 * untracked file, folder or link, and the source's hook runs. If `leaderSha`
 * has it, the merge deleted the hook. If only the source's commit has it, which
 * can be a detached checkout of another commit, the leader does not have the
 * hook. In both cases nothing runs. A dangling link that differs from the leader's
 * fails the merge if either link leads to a file in the leader.
 * `hookNames` selects other hooks to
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
    // whole word ('key=value'). Match the exact encoded form of our own
    // override and drop only it, leaving the user's other -c settings intact.
    // A nested `git -c` appends its settings, so ours can stand anywhere.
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
        'omc_parameters=" $GIT_CONFIG_PARAMETERS "',
        'for omc_override in "$omc_override_new" "$omc_override_old"; do',
        '  while :; do',
        '    case "$omc_parameters" in *" $omc_override "*) ;; *) break ;; esac',
        '    omc_before=${omc_parameters%%" $omc_override "*}',
        '    omc_parameters="$omc_before ${omc_parameters#*" $omc_override "}"',
        '  done',
        'done',
        'omc_parameters=${omc_parameters# }',
        'GIT_CONFIG_PARAMETERS=${omc_parameters% }',
        '[ -n "$GIT_CONFIG_PARAMETERS" ] || unset GIT_CONFIG_PARAMETERS',
        `hook=$(git rev-parse --git-path ${shellQuote(`hooks/${name}`)}) || { echo "omc: failed to resolve hook ${name}" >&2; exit 1; }`,
        `[ -n "$hook" ] || { echo "omc: empty hook path for ${name}" >&2; exit 1; }`,
        `case "$hook" in /*|[A-Za-z]:*) ;; *) hook="$PWD/$hook" ;; esac`,
        'case "$hook" in',
        '  "$omc_hooks_dir"|"$omc_hooks_dir"/*|"$omc_hooks_dir_posix"|"$omc_hooks_dir_posix"/*|"$0")',
        `    echo "omc: refusing to run hook wrapper as ${name}: $hook" >&2; exit 1 ;;`,
        'esac',
      ];
      if (leaderRoot) {
        // A hook missing here can be an untracked file, folder or link target in the leader, which this checkout lacks.
        lines.push(
          `omc_leader_root=${shellQuote(leaderRoot)}`,
          `omc_leader_sha=${shellQuote(options.source!.leaderSha)}`,
          // readlink ends its output with one newline. Keep trailing newlines in the target by appending
          // a marker before command substitution, then remove the marker and only readlink's newline.
          "omc_nl='",
          "'",
          'omc_readlink() {',
          '  omc_link=$(readlink "$1" && printf x) || return 1',
          '  omc_link=${omc_link%x}',
          '  omc_link=${omc_link%"$omc_nl"}',
          '  omc_read_link=$omc_link',
          '}',
          // Follow $2 inside checkout $1, link by link, up to the first missing part.
          'omc_walk() {',
          '  omc_at=$1',
          '  omc_rest=$2',
          '  omc_missing=',
          '  omc_links_differ=',
          '  omc_steps=0',
          '  while [ -n "$omc_rest" ]; do',
          '    case "$omc_rest" in',
          '      */*) omc_part=${omc_rest%%/*}; omc_rest=${omc_rest#*/} ;;',
          '      *) omc_part=$omc_rest; omc_rest= ;;',
          '    esac',
          '    case "$omc_part" in',
          '      \'\'|.) continue ;;',
          '      ..) omc_at=${omc_at%/*}; continue ;;',
          '    esac',
          '    omc_next="$omc_at/$omc_part"',
          '    if [ -L "$omc_next" ]; then',
          '      omc_steps=$((omc_steps + 1))',
          '      [ "$omc_steps" -le 40 ] || return',
          '      omc_readlink "$omc_next" || { echo "omc: cannot read link $omc_next" >&2; exit 1; }',
          '      omc_target=$omc_read_link',
          '      case "$omc_next" in',
          '        "$1"/*)',
          '          omc_leader_link="$omc_leader_real/${omc_next#"$1"/}"',
          '          omc_leader_target=',
          '          if [ -L "$omc_leader_link" ]; then',
          '            omc_readlink "$omc_leader_link" || { echo "omc: cannot read link $omc_leader_link" >&2; exit 1; }',
          '            omc_leader_target=$omc_read_link',
          '          fi',
          '          if [ ! -L "$omc_leader_link" ] || [ "$omc_leader_target" != "$omc_target" ]; then omc_links_differ=1; fi',
          '          ;;',
          '      esac',
          '      case "$omc_target" in /*) omc_at= ;; esac',
          '      omc_rest="$omc_target${omc_rest:+/$omc_rest}"',
          '    elif [ -e "$omc_next" ]; then',
          '      omc_at=$omc_next',
          '    else',
          '      omc_missing="$omc_next${omc_rest:+/$omc_rest}"',
          '      return',
          '    fi',
          '  done',
          '}',
          'omc_type_in() {',
          '  (cd "$omc_leader_root" 2>/dev/null && unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_PREFIX GIT_COMMON_DIR GIT_CONFIG_PARAMETERS && git cat-file -t "$1:$2" 2>/dev/null)',
          '}',
          'if [ -e "$hook" ]; then',
          `  ${executableCheck}`,
          '  exec "$hook" "$@"',
          'fi',
          'case "$hook" in',
          '  "$PWD"/*) omc_rel=${hook#"$PWD"/} ;;',
          '  *) exit 0 ;;',
          'esac',
          'omc_root=$(cd -P -- "$PWD" && pwd -P) || exit 1',
          'omc_leader_real=$(cd -P -- "$omc_leader_root" && pwd -P) || exit 1',
          'omc_leader_hook="$omc_leader_root/$omc_rel"',
          'omc_walk "$omc_root" "$omc_rel"',
          '[ -n "$omc_missing" ] || exit 0',
          'omc_inside=',
          'case "$omc_missing" in "$omc_root"/*) omc_inside=${omc_missing#"$omc_root"/} ;; esac',
          'if [ -n "$omc_links_differ" ]; then',
          // Git ignores a dangling hook link, so only a hook that works in the leader stops the merge.
          '  omc_merged_target=$omc_missing',
          '  [ -z "$omc_inside" ] || omc_merged_target="$omc_leader_real/$omc_inside"',
          '  [ -f "$omc_leader_hook" ] || [ -f "$omc_merged_target" ] || exit 0',
          `  echo "omc: refusing hook ${name}: dangling symlink in the merge checkout differs from the leader: $hook" >&2`,
          '  exit 1',
          'fi',
          // Anything the leader commit has on this path was deleted or replaced by the merge, and anything only the
          // source's commit has is not the leader's. The first part that both lack is untracked.
          'omc_path=',
          'omc_rest=$omc_inside',
          'while [ -n "$omc_rest" ]; do',
          '  case "$omc_rest" in',
          '    */*) omc_part=${omc_rest%%/*}; omc_rest=${omc_rest#*/} ;;',
          '    *) omc_part=$omc_rest; omc_rest= ;;',
          '  esac',
          '  case "$omc_part" in',
          '    \'\'|.) continue ;;',
          '    ..) case "$omc_path" in */*) omc_path=${omc_path%/*} ;; *) omc_path= ;; esac; continue ;;',
          '  esac',
          '  omc_path="${omc_path:+$omc_path/}$omc_part"',
          '  omc_type=$(omc_type_in "$omc_leader_sha" "$omc_path")',
          '  omc_source_type=$(omc_type_in HEAD "$omc_path")',
          '  case "$omc_type,$omc_source_type" in',
          '    ,) break ;;',
          '    tree,|,tree|tree,tree) ;;',
          '    *) exit 0 ;;',
          '  esac',
          'done',
          leaderExecutableCheck,
          'exec "$omc_leader_hook" "$@"',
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
