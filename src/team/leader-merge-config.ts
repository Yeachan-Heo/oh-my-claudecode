// The Git configuration of the leader as the merger checkout uses it.
import { createHash } from 'node:crypto';
import {
  autoMergeCommandDirectory, type AutoMergeCommandDirectory, commandMentionsLeaderLiteralPath, leaderConfigPath, leaderPathKind,
} from './leader-command-paths.js';
import {
  canonicalConfigKey, configSettingsOverrides, type GitConfigOverrides, type GitConfigSetting, type HookSource, mergeConfigArgs, parseGitConfigSettings,
} from './merge-config.js';
import { currentBranch, gitOutputRaw, gitOutputWithEnv, isDetachedHead, leaderWorktreePath, NoSingleLeaderCheckoutError } from './merge-git.js';


export function effectiveGpgFormat(settings: GitConfigSetting[]): string {
  return settings.reduce((format, setting) => {
    if (canonicalConfigKey(setting.key) !== 'gpg.format' || setting.value === null) return format;
    return setting.value;
  }, 'openpgp');
}

/** Whether the merge checkout interprets 120000 entries as symlinks; false materializes them as plain files. */
function effectiveCoreSymlinks(cwd: string, settings: GitConfigSetting[]): boolean {
  const overrides = configSettingsOverrides(
    settings.filter(setting => canonicalConfigKey(setting.key) === 'core.symlinks'),
  );
  return gitOutputWithEnv(
    cwd,
    { ...process.env, ...overrides.env },
    ...overrides.args,
    'config', '--bool', '--default=true', '--get', 'core.symlinks',
  ) === 'true';
}

// Detached HEAD skips onbranch includes. Share only merge-related settings
// in Git's config order, leaving credentials and worktree routing local.
export function readMergeConfig(cwd: string, mergerRoot: string, incomingTree?: string): GitConfigSetting[] {
  const commandDirectory = autoMergeCommandDirectory(cwd);
  let settings: GitConfigSetting[];
  try {
    settings = parseGitConfigSettings(gitOutputRaw(cwd, 'config', '--null', '--get-regexp',
      '^(core\\.(hookspath|attributesfile|autocrlf|eol|safecrlf|symlinks)|commit\\.gpgsign|gpg\\..*|' +
      'filter\\..+\\.(clean|smudge|process|required)|' +
      'user\\.(signingkey|useconfigonly)|(user|author|committer)\\.(name|email)|pull\\.twohead|' +
      'merge\\.(verifysignatures|default|renormalize|renames|renamelimit|directoryrenames|.+\\.(driver|recursive)))$'));
  } catch (err) {
    if ((err as { status?: number }).status === 1) return []; // No matching keys.
    throw err;
  }
  const gpgFormat = effectiveGpgFormat(settings);
  const symlinksEnabled = effectiveCoreSymlinks(cwd, settings);
  return settings.map(setting => {
    if (setting.value === null) return setting;
    const kind = leaderPathKind(canonicalConfigKey(setting.key), gpgFormat);
    if (!kind) return setting;
    const resolved = leaderConfigPath(cwd, kind, setting.value, mergerRoot, incomingTree, commandDirectory, symlinksEnabled);
    return resolved === undefined ? setting : { key: setting.key, value: resolved };
  });
}

/** Identifies the whole configuration seen from `cwd`, without keeping its values. */
export function configKey(cwd: string): string {
  return createHash('sha256').update(gitOutputRaw(cwd, 'config', '--null', '--list')).digest('hex');
}

const COMMAND_DIRECTORY_SETTING = 'omc.autoMergeCommandDirectory';

/** Git's own words for a failed filter; the command line in an error only has the `filter.<name>.` keys. */
const FILTER_FAILURE = /\b(?:clean|smudge|external) filter\b/i;

/**
 * When auto leaves a filter or merge driver in the merger checkout and the
 * command uses a variable, substitution, cd or glob, a failure may mean it
 * needs the leader checkout. A failed filter is named in the error; a failed
 * merge driver only shows up as a conflict.
 */
export function autoMergeCommandDirectoryHint(
  cwd: string,
  failure: { error?: string; conflict?: boolean },
  incomingTree?: string,
): string | undefined {
  const filterFailed = FILTER_FAILURE.test(failure.error ?? '');
  if (!filterFailed && !failure.conflict) return undefined;
  let mode: AutoMergeCommandDirectory;
  try {
    mode = autoMergeCommandDirectory(cwd);
  } catch {
    return undefined;
  }
  if (mode !== 'auto') return undefined;
  let settings: GitConfigSetting[];
  try {
    settings = parseGitConfigSettings(gitOutputRaw(cwd, 'config', '--null', '--get-regexp',
      '^(filter\\..+|merge\\..+)$'));
  } catch {
    return undefined;
  }
  for (const setting of settings) {
    if (setting.value === null) continue;
    const key = canonicalConfigKey(setting.key);
    const isCommand = (filterFailed && /^filter\..+\.(?:clean|smudge|process)$/.test(key))
      || (failure.conflict && /^merge\..+\.driver$/.test(key));
    if (!isCommand) continue;
    const value = setting.value;
    if (!value) continue;
    if (commandMentionsLeaderLiteralPath(cwd, value, incomingTree)) continue;
    if (/\$|`|\bcd\b|[*?\[]/.test(value)) {
      return `If \`${key}\` needs files that exist only in the leader checkout, run ` +
        `\`git config ${COMMAND_DIRECTORY_SETTING} leader\`.`;
    }
  }
  return undefined;
}

/**
 * Checkout whose effective configuration belongs to the target leader branch.
 * A detached HEAD skips onbranch includes, so never read from whichever branch
 * happens to occupy repoRoot when no worktree holds the leader.
 */
export function leaderConfigContext(repoRoot: string, leaderBranch: string, detachedFallback?: string): string {
  try {
    const leaderWt = leaderWorktreePath(repoRoot, leaderBranch);
    if (leaderWt) return leaderWt;
  } catch (err) {
    // A leader being rebased or held by several worktrees has no single checkout context.
    // Any other failure means checkout discovery was unreadable; do not treat it as absence.
    if (!(err instanceof NoSingleLeaderCheckoutError)) throw err;
  }
  if (isDetachedHead(repoRoot)) return repoRoot;
  if (detachedFallback && (currentBranch(detachedFallback) === leaderBranch || isDetachedHead(detachedFallback))) {
    return detachedFallback;
  }
  return detachedFallback ?? repoRoot;
}

/**
 * Checkout with the uncommitted hooks of the leader. Without a leader checkout that is `repoRoot`, also when it is on another
 * branch: its configuration is not the leader's then, but its untracked files belong to no branch.
 */
export function leaderHookSource(repoRoot: string, leaderBranch: string, mergerRoot: string, leaderSha: string): HookSource {
  const checkout = leaderConfigContext(repoRoot, leaderBranch, mergerRoot);
  return { checkout: checkout === mergerRoot ? repoRoot : checkout, leaderSha };
}

export function leaderMergeConfig(repoRoot: string, leaderBranch: string, mergerRoot: string, detachedFallback = mergerRoot, incomingTree?: string): GitConfigSetting[] {
  return readMergeConfig(leaderConfigContext(repoRoot, leaderBranch, detachedFallback), mergerRoot, incomingTree);
}

// Materialize files with the leader's filters without enabling its checkout hooks.
export function conversionArgs(cwd: string, settings: GitConfigSetting[]): GitConfigOverrides {
  const conversions = settings.filter(setting => {
    const key = canonicalConfigKey(setting.key);
    return key.startsWith('filter.') || /^core\.(attributesfile|autocrlf|eol|safecrlf|symlinks)$/.test(key);
  });
  return mergeConfigArgs(cwd, conversions);
}
