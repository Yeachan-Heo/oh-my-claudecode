// Moves the leader branch to a finished merge: the hooks that run for it and what can block it.
import { execFileSync } from 'node:child_process';
import { existsSync, rmSync, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { leaderHookSource } from './leader-merge-config.js';
import {
  configSettingsOverrides, createPostMergeSuppressedHookDir, gitConfigParameterWord, type GitConfigSetting, type HookSource, mergeConfigArgs,
  postMergeHookConfigOverrides,
} from './merge-config.js';
import { findGitShell, GIT_OUTPUT_MAX_BUFFER, gitOutput, gitOutputWithEnv, gitRevParseHead, leaderWorktreePath, resolveGitReportedPath } from './merge-git.js';


export function leaderBlocker(cwd: string): string | undefined {
  const gitDir = gitOutput(cwd, 'rev-parse', '--absolute-git-dir');
  const operation = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_START', 'sequencer']
    .find(marker => existsSync(join(gitDir, marker)));
  if (operation) return `Finish the Git operation indicated by ${operation}.`;
}

/** Outcome of moving the leader branch. Only `advanced` moves it. */
export type LeaderAdvance =
  | { status: 'advanced'; rejectedHookTip?: string; checkoutRequired?: boolean; recordSettled?: boolean }
  | { status: 'moved' }
  | { status: 'rebase-in-progress' }
  | { status: 'signature-rejected' }
  | { status: 'blocked'; worktreePath?: string; detail: string };

export function gitErrorText(err: unknown): string {
  const stderr = String((err as { stderr?: unknown }).stderr ?? '').trim();
  return stderr || (err instanceof Error ? err.message : String(err));
}

/**
 * Confirm the leader branch still points at `leaderSha` and, when expected,
 * still has the same checkout. Returns a non-publication outcome otherwise.
 */
function revalidatePinnedLeader(
  repoRoot: string,
  leaderBranch: string,
  leaderSha: string,
  expectedWorktree?: { path: string | undefined },
): LeaderAdvance | undefined {
  let tip: string;
  try {
    tip = gitRevParseHead(repoRoot, leaderBranch);
  } catch (err) {
    return { status: 'blocked', detail: gitErrorText(err) };
  }
  if (tip !== leaderSha) return { status: 'moved' };
  if (!expectedWorktree) return undefined;
  let worktree: string | undefined;
  try {
    worktree = leaderWorktreePath(repoRoot, leaderBranch);
  } catch (err) {
    return { status: 'blocked', detail: gitErrorText(err) };
  }
  return worktree === expectedWorktree.path ? undefined : { status: 'moved' };
}

function configParameterEnv(configArgs: string[], configEnv: Record<string, string> = {}): string | undefined {
  const entries: string[] = [];
  for (let index = 0; index < configArgs.length; index += 1) {
    const arg = configArgs[index]!;
    if (arg === '-c') {
      const setting = configArgs[index + 1];
      if (setting === undefined) continue;
      entries.push(gitConfigParameterWord(setting));
      index += 1;
    } else if (arg.startsWith('--config-env=')) {
      const body = arg.slice('--config-env='.length);
      const separator = body.lastIndexOf('=');
      if (separator < 0) continue;
      const key = body.slice(0, separator);
      const value = configEnv[body.slice(separator + 1)];
      if (value === undefined) continue;
      // Git 2.31+ GIT_CONFIG_PARAMETERS quotes key and value separately, which keys containing `=` need.
      entries.push(`${gitConfigParameterWord(key)}=${gitConfigParameterWord(value)}`);
    }
  }
  return entries.length > 0 ? entries.join(' ') : undefined;
}

/**
 * Git gained `git hook` in 2.36. Probe the command itself so a hook that
 * fails with its own "is not a git command" diagnostic is not mistaken for
 * an unsupported Git and executed a second time. Run only this probe in the
 * C locale so the probe's English diagnostic is independent of the user's
 * Git messages; the hook itself runs with the inherited environment.
 */
function supportsGitHookCommand(cwd: string, configArgs: string[], configEnv: Record<string, string> = {}): boolean {
  const probeEnv: NodeJS.ProcessEnv = { ...process.env, ...configEnv, LC_ALL: 'C', LC_MESSAGES: 'C' };
  delete probeEnv.LANGUAGE;
  try {
    execFileSync('git', [...configArgs, 'hook', '-h'], {
      cwd,
      encoding: 'utf-8',
      stdio: 'pipe',
      windowsHide: true,
      env: probeEnv,
    });
    return true;
  } catch (err) {
    const diagnostic = `${String((err as { stdout?: unknown }).stdout ?? '')}\n${String((err as { stderr?: unknown }).stderr ?? '')}`;
    return !/git: 'hook' is not a git command/i.test(diagnostic);
  }
}

class MissingHookShellError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MissingHookShellError';
  }
}

/**
 * Run a configured hook via Git's `hook run` (which supplies the hook
 * environment and configuration), falling back on older Git to executing the
 * resolved hook directly. Settings the published tree already has are not
 * replayed, so a hook can change repository config before its child Git
 * commands. A missing hook is not an error; a failing hook throws.
 */
export function runHook(
  cwd: string,
  hookName: string,
  hookArgs: string[],
  settings: GitConfigSetting[],
  options: { source?: HookSource } = {},
): void {
  const config = mergeConfigArgs(cwd, settings);
  const configArgs = config.args;
  const configEnv = { ...process.env, ...config.env };
  let candidateHooks: string | undefined;
  if (options.source) {
    // Route through the same wrapper as the candidate merge so a hook that is
    // not committed still runs from the source checkout's hooks folder.
    candidateHooks = createPostMergeSuppressedHookDir({ source: options.source, hookNames: [hookName] });
    configArgs.push('-c', `core.hooksPath=${candidateHooks}`);
  }
  try {
    if (supportsGitHookCommand(cwd, configArgs, config.env)) {
      execFileSync('git', [...configArgs, 'hook', 'run', '--ignore-missing', hookName, '--', ...hookArgs], {
        cwd,
        encoding: 'utf-8',
        stdio: 'pipe',
        maxBuffer: GIT_OUTPUT_MAX_BUFFER,
        windowsHide: true,
        env: configEnv,
      });
      return;
    }
    // Native Git supplies the repository-local hook environment. This is the
    // exact set a hook sees in a linked worktree (GIT_DIR points at the
    // worktree's git dir, GIT_PREFIX at the cwd relative to its root, and PATH
    // starts with Git's exec path); keep child Git commands in this worktree.
    let hookPath: string;
    let gitDir: string;
    let execPath: string;
    let prefix: string;
    try {
      hookPath = resolveGitReportedPath(cwd, gitOutputWithEnv(cwd, configEnv, ...configArgs, 'rev-parse', '--git-path', `hooks/${hookName}`));
      gitDir = gitOutputWithEnv(cwd, configEnv, ...configArgs, 'rev-parse', '--absolute-git-dir');
      execPath = gitOutputWithEnv(cwd, configEnv, ...configArgs, '--exec-path');
      prefix = gitOutputWithEnv(cwd, configEnv, ...configArgs, 'rev-parse', '--show-prefix');
    } catch {
      return;
    }
    const stat = statSync(hookPath, { throwIfNoEntry: false });
    if (!stat?.isFile() || (process.platform !== 'win32' && !(stat.mode & 0o111))) return;
    const inheritedPath = process.env.PATH ?? '';
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_DIR: gitDir,
      GIT_PREFIX: prefix,
      GIT_EXEC_PATH: execPath,
      PATH: inheritedPath ? `${execPath}${delimiter}${inheritedPath}` : execPath,
    };
    const forwarded = configParameterEnv(configArgs, config.env);
    if (forwarded !== undefined) {
      const inheritedParameters = process.env.GIT_CONFIG_PARAMETERS;
      env.GIT_CONFIG_PARAMETERS = inheritedParameters
        ? `${inheritedParameters} ${forwarded}`
        : forwarded;
    }
    if (process.platform === 'win32') {
      const shell = findGitShell(cwd, execPath, inheritedPath);
      if (!shell) {
        throw new MissingHookShellError(
          `Could not run ${hookName} hook at ${hookPath}: no sh.exe found from Git's exec path (${execPath}) or PATH`,
        );
      }
      // Git for Windows runs hooks through sh so their shebang decides the interpreter;
      // passing the path to sh as a script would parse non-shell hooks as shell code.
      execFileSync(shell, ['-c', '"$0" "$@"', hookPath, ...hookArgs], { cwd, stdio: 'pipe', maxBuffer: GIT_OUTPUT_MAX_BUFFER, windowsHide: true, env });
    } else {
      execFileSync(hookPath, hookArgs, { cwd, stdio: 'pipe', maxBuffer: GIT_OUTPUT_MAX_BUFFER, windowsHide: true, env });
    }
  } finally {
    if (candidateHooks) rmSync(candidateHooks, { recursive: true, force: true });
  }
}

function runPostMergeHook(cwd: string, settings: GitConfigSetting[], source?: HookSource): void {
  try {
    runHook(cwd, 'post-merge', ['0'], settings, { source });
  } catch (err) {
    if (err instanceof MissingHookShellError) throw err;
    // Node stopped the hook or could not start it, for example because of too much output. Git also goes on without a hook file
    // that cannot be executed.
    const { code } = err as NodeJS.ErrnoException;
    if (typeof code === 'string' && !['ENOENT', 'EACCES', 'ENOEXEC'].includes(code)) throw err;
    // The exit status of a post-merge hook cannot change the result of the candidate merge.
  }
}

/** Checkout status before and after the merge attempt; undefined when it cannot be read. */
function leaderCheckoutState(leaderWt: string): string | undefined {
  try {
    return execFileSync('git', ['--no-optional-locks', 'status', '--porcelain=v2', '-z', '--untracked-files=all'], {
      cwd: leaderWt,
      encoding: 'utf-8',
      stdio: 'pipe',
      windowsHide: true,
      maxBuffer: GIT_OUTPUT_MAX_BUFFER,
    });
  } catch {
    return undefined;
  }
}

/**
 * Fast-forward an existing leader checkout from `leaderSha` to `mergeCommit`.
 * `merge --ff-only` refuses when local changes overlap the merge or when HEAD is not an ancestor of
 * `mergeCommit`; the leader branch is also blocked while it is being rebased or several worktrees hold it.
 * On success it refreshes the checkout's files and index. With `suppressHooks`, only `post-merge` is
 * suppressed during the fast-forward (used when post-merge already ran against the candidate in the
 * scratch tree); every other configured hook still runs and can refuse the leader update.
 * A failed fast-forward never undoes what Git wrote: a hook that rejects the ref after the files and
 * index changed leaves the merged changes there, exactly as Git itself does, and the retry uses that
 * checkout as it stands. The blocked detail names the commit that may remain when the checkout changed
 * or the state cannot be determined.
 */
function fastForwardLeaderWorktree(
  repoRoot: string,
  leaderWt: string,
  leaderBranch: string,
  mergeCommit: string,
  leaderSha: string,
  suppressHooks = false,
  revalidateSource?: () => LeaderAdvance | undefined,
): LeaderAdvance {
  let suppressedHooks: string | undefined;
  let before: string | undefined;
  try {
    const lock = resolveGitReportedPath(leaderWt, gitOutput(leaderWt, 'rev-parse', '--git-path', `refs/heads/${leaderBranch}.lock`));
    if (existsSync(lock)) return { status: 'blocked', worktreePath: leaderWt, detail: `Leader ref is locked: ${lock}` };
    // The merge commit exists already. The leader's merge options would apply a second time: --squash would only stage it, and
    // -s ours, also as the default of pull.twohead, would add another merge.
    const { args, env } = configSettingsOverrides([
      { key: `branch.${leaderBranch}.mergeOptions`, value: '' }, { key: 'pull.twohead', value: 'recursive' },
    ]);
    const mergeEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
    if (suppressHooks) {
      suppressedHooks = createPostMergeSuppressedHookDir();
      // Config-defined hooks (hook.<name>.event) ignore core.hooksPath.
      // Remove only their post-merge event so other events still run.
      const hookOverrides = postMergeHookConfigOverrides(leaderWt);
      args.push(...hookOverrides.args);
      Object.assign(mergeEnv, hookOverrides.env);
      // Keep our own override last so the hook wrapper can drop only it.
      args.push('-c', `core.hooksPath=${suppressedHooks}`);
    }
    before = leaderCheckoutState(leaderWt);
    // `git status` can run filters and an fsmonitor hook, and the signature check runs a configured
    // program, so check the source after the first and the pinned leader after both.
    const refused = revalidateSource?.();
    if (refused) return refused;
    const rechecked = revalidatePinnedLeader(repoRoot, leaderBranch, leaderSha, { path: leaderWt });
    if (rechecked) return rechecked;
    gitOutputWithEnv(leaderWt, mergeEnv, ...args, 'merge', '--ff-only', '--no-verify-signatures', '--no-autostash', '--no-overwrite-ignore', mergeCommit);
  } catch (err) {
    const mergeError = gitErrorText(err);
    // Git can fail after a hook (with too much output) moved the ref and checkout. The publication landed then;
    // report it so the caller keeps its recovery state and fans out, instead of dropping the pending record as blocked.
    let landed = false;
    try {
      gitOutput(repoRoot, 'merge-base', '--is-ancestor', '--', mergeCommit, gitRevParseHead(repoRoot, leaderBranch));
      landed = true;
    } catch {
      // Status 1 means Git did not move the branch; any other failure keeps the original blocked report.
    }
    if (landed) return { status: 'advanced' };
    const after = leaderCheckoutState(leaderWt);
    const leftover = before === undefined || after === undefined || before !== after
      ? `\nThe leader branch did not move. Merged changes from ${mergeCommit} may be left in the leader's files and index; ` +
        `the files and index were left exactly as Git left them and nothing was undone. ` +
        `The merge is retried on the next poll. Inspect the leader checkout at \`${leaderWt}\` with \`git -C ${leaderWt} status\`.`
      : '';
    const detail = `${mergeError}${leftover}`;
    return {
      status: 'blocked',
      worktreePath: leaderWt,
      detail: /local changes|would be overwritten|untracked|commit your changes/i.test(mergeError)
        ? `Commit or set aside your tracked changes.\n${detail}`
        : detail,
    };
  } finally {
    if (suppressedHooks) rmSync(suppressedHooks, { recursive: true, force: true });
  }
  return { status: 'advanced' };
}

/**
 * Publish `mergeCommit` from `leaderSha`, or move nothing. With a leader checkout, fast-forward it with
 * hooks enabled so post-merge runs once on the checkout. Without one, run post-merge against the candidate
 * tree, keep a valid hook tip (or fall back to the plain merge), re-resolve the checkout in case the hook
 * created one, and publish the final tip in one step.
 */
export function advanceLeader(
  repoRoot: string,
  leaderBranch: string,
  leaderSha: string,
  mergeCommit: string,
  hookConfig: GitConfigSetting[] = [],
  publishedTree = repoRoot,
  workerSha?: string,
  verifyBeforePublish?: () => boolean,
  revalidateWorker?: () => LeaderAdvance | undefined,
  record?: { tip: string; ref: string; oldTarget: string },
): LeaderAdvance {
  let leaderWt: string | undefined;
  try {
    leaderWt = leaderWorktreePath(repoRoot, leaderBranch);
  } catch (err) {
    return { status: 'blocked', detail: gitErrorText(err) };
  }
  const recordAlreadySettled = record !== undefined && record.oldTarget === record.tip;
  /** Throws when Git cannot tell, which is no reason to drop the commit of a hook. */
  const keepsHistory = (tip: string): boolean => (workerSha ? [leaderSha, workerSha] : [leaderSha]).every((base) => {
    try {
      gitOutput(repoRoot, 'merge-base', '--is-ancestor', '--', base, tip);
      return true;
    } catch (err) {
      if ((err as { status?: number }).status === 1) return false;
      throw err;
    }
  });
  // The signature check runs a configured program, so the worker is read after it.
  const revalidateSource = (): LeaderAdvance | undefined =>
    verifyBeforePublish?.() ? { status: 'signature-rejected' } : revalidateWorker?.();
  // Read the ref and checkout again right before the update:
  // a reset during the merge must not be carried forward.
  const pinned = revalidatePinnedLeader(repoRoot, leaderBranch, leaderSha, { path: leaderWt });
  if (pinned) return pinned;
  if (leaderWt) {
    const landed = fastForwardLeaderWorktree(
      repoRoot, leaderWt, leaderBranch, mergeCommit, leaderSha, false, revalidateSource,
    );
    return landed.status === 'advanced'
      ? { status: 'advanced', checkoutRequired: true, recordSettled: recordAlreadySettled }
      : landed;
  }

  // Without a leader checkout, run post-merge against the candidate tree and
  // publish its valid result in the same compare-and-swap. The hook sees the
  // old leader ref; a refused publication leaves the leader untouched for retry.
  if (verifyBeforePublish?.()) return { status: 'signature-rejected' };
  const beforeHook = revalidatePinnedLeader(repoRoot, leaderBranch, leaderSha, { path: leaderWt });
  if (beforeHook) return beforeHook;
  try {
    runPostMergeHook(publishedTree, hookConfig, leaderHookSource(repoRoot, leaderBranch, publishedTree, leaderSha));
  } catch (err) {
    // The hook never ran or did not finish, so publishing would skip its work without telling anyone.
    return { status: 'blocked', detail: gitErrorText(err) };
  }
  // The post-merge hook can move the leader ref; it may also create a checkout.
  const afterHook = revalidatePinnedLeader(repoRoot, leaderBranch, leaderSha);
  if (afterHook) return afterHook;
  // The hook can create a worktree for the leader, so re-resolve the checkout
  // before verifying and publishing the final tip.
  let leaderWtAfter: string | undefined;
  try {
    leaderWtAfter = leaderWorktreePath(repoRoot, leaderBranch);
  } catch (err) {
    return { status: 'blocked', detail: gitErrorText(err) };
  }
  // The post-merge hook can change repository config before the ref update.
  if (verifyBeforePublish?.()) return { status: 'signature-rejected' };
  // Verification runs a configured gpg program; the leader can change under it.
  const afterVerify = revalidatePinnedLeader(repoRoot, leaderBranch, leaderSha, { path: leaderWtAfter });
  if (afterVerify) return afterVerify;
  let finalTip = mergeCommit;
  let rejectedHookTip: string | undefined;
  try {
    const hookTip = gitOutput(publishedTree, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}');
    if (hookTip !== mergeCommit) {
      if (keepsHistory(hookTip)) finalTip = hookTip;
      else rejectedHookTip = hookTip;
    }
  } catch (err) {
    // Status 1 means that the hook left HEAD without a commit. After any other error the hook may have made one.
    if ((err as { status?: number }).status !== 1) return { status: 'blocked', detail: gitErrorText(err) };
  }

  const advanced: LeaderAdvance = rejectedHookTip === undefined
    ? { status: 'advanced', checkoutRequired: false, recordSettled: recordAlreadySettled }
    : { status: 'advanced', rejectedHookTip, checkoutRequired: false, recordSettled: recordAlreadySettled };
  if (leaderWtAfter) {
    const landed = fastForwardLeaderWorktree(
      repoRoot, leaderWtAfter, leaderBranch, finalTip, leaderSha, true, revalidateSource,
    );
    return landed.status === 'advanced' ? { ...advanced, checkoutRequired: true } : landed;
  }
  const workerBlocked = revalidateWorker?.();
  if (workerBlocked) return workerBlocked;
  try {
    if (record) {
      // Without a leader worktree the branch moves by a ref update, so move it and
      // settle the pending merged-tip record in one atomic ref transaction.
      execFileSync('git', ['update-ref', '--stdin'], {
        cwd: repoRoot,
        input: [
          `update refs/heads/${leaderBranch} ${finalTip} ${leaderSha}`,
          `update ${record.ref} ${record.tip} ${record.oldTarget}`,
          '',
        ].join('\n'),
        encoding: 'utf-8',
        stdio: 'pipe',
        windowsHide: true,
      });
      return { ...advanced, recordSettled: true };
    }
    gitOutput(repoRoot, 'update-ref', '-m', 'omc auto-merge', `refs/heads/${leaderBranch}`, finalTip, leaderSha);
    return advanced;
  } catch (err) {
    let after: string | undefined;
    try {
      after = gitRevParseHead(repoRoot, leaderBranch);
    } catch {
      // Unknown ref state; report the update failure below.
    }
    if (after === finalTip) return advanced;
    if (after !== undefined && after !== leaderSha) return { status: 'moved' };
    return { status: 'blocked', detail: gitErrorText(err) };
  }
}
