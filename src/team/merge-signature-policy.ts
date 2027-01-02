// Whether the merge options and the configuration of the leader demand a signature, and the check of it.
import { execFileSync } from 'node:child_process';
import { absoluteLeaderTreePath, leaderConfigPath } from './leader-command-paths.js';
import { leaderConfigContext, readMergeConfig } from './leader-merge-config.js';
import { canonicalConfigKey, type GitConfigSetting, mergeConfigArgs } from './merge-config.js';
import { gitConfigValue } from './merge-git.js';
import { gitConfigBoolean, mergeOptionsVerifySignatures, parseMergeOptions, quoteGitCommandLineWord, splitGitCommandLine } from './merge-options.js';


interface MergeSignaturePolicy {
  verify: boolean;
  gpg: GitConfigSetting[];
}

/**
 * Resolve a relative pathname argument of a branch merge option that belongs
 * to the leader checkout, so the detached merger reads the same file native Git
 * reads from the leader. -F and --file take a message file, whose tracked path
 * stays relative so the candidate checkout resolves it. With SSH signing, -S and
 * --gpg-sign take a key file, which is resolved like `user.signingKey`.
 */
export function leaderMergeOptions(
  cwd: string,
  mergeOptions: string,
  gpgFormat: string,
  mergerRoot: string,
  incomingTree?: string,
): string {
  if (!mergeOptions) return mergeOptions;
  const options = splitGitCommandLine(mergeOptions);
  if (!options) return mergeOptions;
  let changed = false;
  const parsed = parseMergeOptions(options, (name, negated, value) => {
    if (negated || !value?.text) return;
    let resolved: string | undefined;
    if (name === 'file' || name === 'F') {
      if (value.text !== '-') resolved = absoluteLeaderTreePath(cwd, value.text, incomingTree);
    } else if ((name === 'gpg-sign' || name === 'S') && gpgFormat === 'ssh') {
      resolved = leaderConfigPath(cwd, 'signing-key', value.text, mergerRoot, incomingTree);
    }
    if (resolved === undefined) return;
    options[value.tokenIndex] = `${value.prefix}${resolved}`;
    changed = true;
  });
  if (!parsed || !changed) return mergeOptions;
  return options.map(quoteGitCommandLineWord).join(' ');
}

/**
 * Verification policy of the effective leader merge settings, including the
 * leader's branch merge options (passed to the scratch merge as branch.HEAD
 * options) and every gpg.* setting verification depends on. Read again before
 * publication so a hook that changes the policy during the scratch merge
 * cannot publish an unverified worker behind --no-verify-signatures.
 */
function mergeSignaturePolicy(settings: GitConfigSetting[], mergeOptions: string): MergeSignaturePolicy {
  let verify = false;
  const gpg: GitConfigSetting[] = [];
  for (const setting of settings) {
    const canonical = canonicalConfigKey(setting.key);
    if (canonical === 'merge.verifysignatures') {
      verify = gitConfigBoolean(setting.value === null ? undefined : setting.value);
    } else if (canonical.startsWith('gpg.')) {
      gpg.push(setting);
    }
  }
  const options = splitGitCommandLine(mergeOptions);
  // Git refuses to merge with options it cannot split, so do not publish unverified work.
  if (!options) return { verify: true, gpg };
  const parsed = mergeOptionsVerifySignatures(options, verify);
  // If the options cannot be interpreted the way Git does, keep verification on.
  return { verify: parsed ?? true, gpg };
}

function hasGpgMinTrustLevel(settings: GitConfigSetting[]): boolean {
  return settings.some(setting => canonicalConfigKey(setting.key) === 'gpg.mintrustlevel');
}

/**
 * Verify the worker tip with the same rules as `git merge --verify-signatures`,
 * without running any hooks. Without gpg.minTrustLevel, merge requires at least
 * marginal trust (reported as `G` by `%G?`); with it set, merge defers to Git's
 * configured signature threshold, which `verify-commit` enforces.
 */
function verifyWorkerSignature(context: string, settings: GitConfigSetting[], workerSha: string): boolean {
  const config = mergeConfigArgs(context, settings);
  const env = { ...process.env, ...config.env };
  try {
    if (hasGpgMinTrustLevel(settings)) {
      execFileSync('git', [...config.args, 'verify-commit', workerSha], {
        cwd: context,
        stdio: 'pipe',
        windowsHide: true,
        env,
      });
      return true;
    }
    // log.showSignature would print GPG output before the format.
    const validity = execFileSync('git', [
      '--no-pager', ...config.args, 'log', '-1', '--no-show-signature', '--format=%G?', workerSha,
    ], {
      cwd: context,
      encoding: 'utf-8',
      stdio: 'pipe',
      windowsHide: true,
      env,
    }).trim();
    return validity === 'G';
  } catch {
    return false;
  }
}

/**
 * Whether the effective leader policy right now requires a fresh signature
 * check of `workerSha`. Re-verify against the current trust material on every
 * publication: hooks can change the keyring, allowed signers or revocation
 * file without changing any gpg.* setting.
 */
export function publicationSignatureRejected(
  repoRoot: string,
  leaderBranch: string,
  detachedFallback: string,
  workerSha: string,
): boolean {
  const context = leaderConfigContext(repoRoot, leaderBranch, detachedFallback);
  const settings = readMergeConfig(context, detachedFallback, workerSha);
  const mergeOptions = gitConfigValue(context, `branch.${leaderBranch}.mergeOptions`);
  const policy = mergeSignaturePolicy(settings, mergeOptions);
  return policy.verify && !verifyWorkerSignature(context, policy.gpg, workerSha);
}
