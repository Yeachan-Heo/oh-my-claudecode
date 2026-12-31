/**
 * `omc github-account set|show|clear`: assigns this git clone to one GitHub account. The assignment lives in the clone's local git
 * config (omc.githubAccount, omc.githubHost), which every worktree of the clone shares. gh gets the token of the account at session
 * start (scripts/lib/github-account.mjs); a credential helper and pushInsteadOf rules send git push over HTTPS with it.
 * Each write is undone when a later check fails, and only values this command wrote are ever removed.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  accountToken,
  powershellMayRun,
  readGithubAccount,
  runBounded,
  type BoundedResult,
  type GithubAccount,
} from '../../../scripts/lib/github-account.mjs';
import { teamOmcRoot } from '../../team/state-paths.js';

const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/;
const HOST = /^[A-Za-z0-9.-]+$/;
// The ssh alias given to `ssh -G`: a leading '-' would be read as an option.
const SSH_ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const ACCOUNT_KEY = 'omc.githubAccount';
const HOST_KEY = 'omc.githubHost';
// The pushInsteadOf sources this command added, so clear removes only those.
const REWRITE_KEY = 'omc.githubPushRewrite';
// Every credential helper this command writes starts with this text; the helper's own line is the only one that names it.
const HELPER_PREFIX = '!omc_github_account() {';
// The credential helper key of a host; the host is the part between the scheme and ".helper".
const CREDENTIAL_KEY = /^credential\.https:\/\/(.+)\.helper$/;

const GIT_TIMEOUT_MS = 10_000;
const TOKEN_TIMEOUT_MS = 10_000;
const SSH_TIMEOUT_MS = 2_000;

const LOGIN_RULE = 'The GitHub login must start with a letter or digit and hold up to 39 letters, digits, "-" or "_". Nothing was changed.';
const HOST_RULE = 'The GitHub host may hold only letters, digits, "." and "-". Nothing was changed.';
const NOT_REPO = 'This directory is not inside a git repository. Nothing was changed.';
const INVALID_STORED =
  'The GitHub account of this project is not valid in git config (omc.githubAccount, omc.githubHost). Run: omc github-account clear, then set it again. Nothing was changed.';
const UNREADABLE =
  'The GitHub account of this project could not be read from git config (git failed or took longer than 2 s).';
const TEAM_PR_FLOW = (team: string): string =>
  `Team ${team} is running with the pull request flow. Shut it down first. Nothing was changed.`;
const GH_VERSION = 'gh 2.40 or later is required.';
const SET_OK_1 = (login: string, host: string): string =>
  `This project now uses the GitHub account ${login} on ${host}, in every worktree of this clone. Restart open Claude Code sessions.`;
const SET_OK_2 = (host: string): string => `git push for SSH remotes on ${host} now goes over HTTPS with this account.`;
const POWERSHELL_ON = (login: string): string =>
  `The PowerShell tool is on, so gh is blocked in this project and git push uses account ${login}. To use gh, set CLAUDE_CODE_USE_POWERSHELL_TOOL=0 and restart Claude Code.`;
const CLEARED = 'This project no longer uses a GitHub account set by omc. Restart open Claude Code sessions.';

function noLogin({ login, host }: GithubAccount): string {
  return `gh has no login for ${login} on ${host}. Run: gh auth login --hostname ${host}. Nothing was changed.`;
}

function foreignHelper(host: string): string {
  return `credential.https://${host}.helper already has a value that OMC did not write. Remove it or leave this project on its own account. Nothing was changed.`;
}

function fail(message: string): number {
  console.error(message);
  return 1;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function credentialKey(host: string): string {
  return `credential.https://${host}.helper`;
}

function pushKey(host: string): string {
  return `url.https://${host}/.pushInsteadOf`;
}

/**
 * The credential helper: an empty value first (it drops helpers of other files), then this command's helper.
 * When gh has no token, the helper prints quit=1: git then stops here and does not ask GIT_ASKPASS, which may hold another account.
 */
function helperValue({ login, host }: GithubAccount): string {
  return `${HELPER_PREFIX} [ "$1" = get ] || exit 0; t=$(env -u GH_TOKEN -u GITHUB_TOKEN -u GH_ENTERPRISE_TOKEN -u GITHUB_ENTERPRISE_TOKEN gh auth token --hostname ${host} --user ${login} 2>/dev/null) && [ -n "$t" ] || { printf 'quit=1\\n'; echo 'OMC: GitHub account ${login} is not available in gh. Run: gh auth login --hostname ${host}' >&2; exit 1; }; printf 'username=x-access-token\\npassword=%s\\n' "$t"; }; omc_github_account`;
}

function isOmcHelper(value: string): boolean {
  return value.startsWith(HELPER_PREFIX);
}

/** A helper value that OMC did not write. The empty reset counts as OMC's only next to an OMC helper, as set writes both. */
function hasForeignHelper(values: string[]): boolean {
  const ours = values.some(isOmcHelper);
  return values.some((value) => !isOmcHelper(value) && !(ours && value === ''));
}

function git(cwd: string, args: string[]): Promise<BoundedResult> {
  return runBounded('git', args, { cwd, timeoutMs: GIT_TIMEOUT_MS });
}

async function gitOk(cwd: string, args: string[], okCodes: number[] = [0]): Promise<BoundedResult> {
  const result = await git(cwd, args);
  if (result.timedOut || result.code === null || !okCodes.includes(result.code)) {
    throw new Error(`git ${args[0]} failed: ${result.stderr.trim()}`);
  }
  return result;
}

async function isGitRepo(cwd: string): Promise<boolean> {
  const result = await git(cwd, ['rev-parse', '--is-inside-work-tree']);
  return result.code === 0 && result.stdout.trim() === 'true';
}

/** All values of a key in the local config, in file order. A key that is not set gives an empty list. */
async function configValues(cwd: string, key: string): Promise<string[]> {
  const result = await git(cwd, ['config', '--local', '--null', '--get-all', '--', key]);
  if (result.code === 1) return [];
  if (result.timedOut || result.code !== 0) throw new Error(`git config --get-all ${key} failed: ${result.stderr.trim()}`);
  return result.stdout.endsWith('\0') ? result.stdout.slice(0, -1).split('\0') : [result.stdout];
}

async function addValue(cwd: string, key: string, value: string): Promise<void> {
  await gitOk(cwd, ['config', '--local', '--add', '--', key, value]);
}

async function setValue(cwd: string, key: string, value: string): Promise<void> {
  await gitOk(cwd, ['config', '--local', '--replace-all', '--', key, value]);
}

async function unsetAll(cwd: string, key: string): Promise<void> {
  await gitOk(cwd, ['config', '--local', '--unset-all', '--', key], [0, 5]);
}

/** Removes the values that `drop` matches and keeps the others in their order. Rewrites the key: exact-value removal needs git 2.30. */
async function removeValues(cwd: string, key: string, drop: (value: string) => boolean): Promise<void> {
  const values = await configValues(cwd, key);
  if (!values.some(drop)) return;
  await unsetAll(cwd, key);
  for (const value of values) {
    if (!drop(value)) await addValue(cwd, key, value);
  }
}

type Snapshot = Map<string, string[]>;

async function snapshot(cwd: string, keys: string[]): Promise<Snapshot> {
  const values: Snapshot = new Map();
  for (const key of new Set(keys)) values.set(key, await configValues(cwd, key));
  return values;
}

/** Puts every key back to its values in the snapshot, so a failed command leaves the clone's config as it found it. */
async function restore(cwd: string, before: Snapshot): Promise<void> {
  for (const [key, values] of before) {
    const now = await configValues(cwd, key);
    if (now.length === values.length && now.every((value, i) => value === values[i])) continue;
    await unsetAll(cwd, key);
    for (const value of values) await addValue(cwd, key, value);
  }
}

/** Restores the snapshot after a failed command. When the restore fails too, the message names the keys to check instead of saying nothing changed. */
async function rollback(cwd: string, before: Snapshot, reason: string): Promise<number> {
  try {
    await restore(cwd, before);
  } catch (error) {
    return fail(
      `${reason} Restoring the config also failed (${errorText(error)}). Check these keys with git config --local: ${[...before.keys()].join(', ')}.`,
    );
  }
  return fail(`${reason} Nothing was changed.`);
}

/** The name of a team with the pull request flow in any worktree of this clone, or null. Its base branch is stored in its config. */
async function teamWithPrFlow(cwd: string): Promise<string | null> {
  const listing = await gitOk(cwd, ['worktree', 'list', '--porcelain']);
  const roots = listing.stdout
    .split('\n')
    .filter((line) => line.startsWith('worktree '))
    .map((line) => line.slice('worktree '.length));
  for (const root of roots) {
    const teamsDir = join(teamOmcRoot(root), 'state', 'team');
    if (!existsSync(teamsDir)) continue;
    for (const name of readdirSync(teamsDir)) {
      const file = join(teamsDir, name, 'config.json');
      if (!existsSync(file)) continue;
      const config = JSON.parse(readFileSync(file, 'utf8')) as { pr_flow_base_branch?: unknown } | null;
      if (config?.pr_flow_base_branch !== undefined) return name;
    }
  }
  return null;
}

async function ghVersionOk(): Promise<boolean> {
  const result = await runBounded('gh', ['--version'], { timeoutMs: TOKEN_TIMEOUT_MS });
  const match = /gh version (\d+)\.(\d+)/.exec(result.stdout);
  if (result.code !== 0 || match === null) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 2 || (major === 2 && minor >= 40);
}

/** The first check of an account: gh 2.40 or newer, and a login for it in gh. Null when both hold. */
async function tokenProblem(account: GithubAccount): Promise<string | null> {
  if (!(await ghVersionOk())) return GH_VERSION;
  if ((await accountToken(account, process.env, TOKEN_TIMEOUT_MS)) === null) return noLogin(account);
  return null;
}

interface RemoteUrl {
  scheme: 'ssh' | 'https' | 'other';
  host: string;
  hasLogin: boolean;
}

/** The host of a remote URL: a URL with a scheme, or the `[user@]host:path` form of SSH. A local path has none. */
function parseRemote(url: string): RemoteUrl | null {
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(url)) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    const scheme = parsed.protocol === 'https:' ? 'https' : parsed.protocol === 'ssh:' || parsed.protocol === 'git+ssh:' ? 'ssh' : 'other';
    return { scheme, host: parsed.hostname.toLowerCase(), hasLogin: parsed.username !== '' || parsed.password !== '' };
  }
  const scp = /^(?:[^@/]+@)?([^:/]+):/.exec(url);
  return scp === null ? null : { scheme: 'ssh', host: scp[1].toLowerCase(), hasLogin: false };
}

/** The host an ssh alias really reaches, through `ssh -G` with a 2 s limit; the alias itself when that gives no answer. */
async function sshHostname(cwd: string, alias: string): Promise<string> {
  if (!SSH_ALIAS.test(alias)) return alias;
  const result = await runBounded('ssh', ['-G', alias], { cwd, timeoutMs: SSH_TIMEOUT_MS });
  const match = result.code === 0 ? /^hostname (\S+)\s*$/m.exec(result.stdout) : null;
  return match === null ? alias : match[1].toLowerCase();
}

/** ssh.<host> is the SSH endpoint of <host>, so it counts as <host>. */
function canonicalHost(host: string): string {
  return host.startsWith('ssh.') ? host.slice(4) : host;
}

/** Why a push URL does not use the account on its host, or null when it does (or is not on that host). */
async function urlReason(cwd: string, url: string, host: string): Promise<string | null> {
  const remote = parseRemote(url);
  if (remote === null) return null;
  const reached = remote.scheme === 'ssh' ? await sshHostname(cwd, remote.host) : remote.host;
  if (canonicalHost(reached) !== host) return null;
  // Prefix also rules out a login, which sits between the scheme and the host.
  if (url.startsWith(`https://${host}/`)) return null;
  if (remote.scheme === 'ssh') return 'it goes over SSH';
  if (remote.hasLogin) return 'its URL holds a login';
  return `its URL is not https://${host}/`;
}

/** The first push URL on the account's host that would not use the account, as a message without a URL; null when all do. */
async function remoteProblem(cwd: string, host: string): Promise<string | null> {
  const remotes = await gitLines(cwd, ['remote']);
  for (const remote of remotes) {
    for (const url of await gitLines(cwd, ['remote', 'get-url', '--push', '--all', remote])) {
      const reason = await urlReason(cwd, url, host);
      if (reason !== null) {
        return `git push to ${remote} would not use this account (${reason}). Set an https://${host}/ URL for it.`;
      }
    }
  }
  return null;
}

async function gitLines(cwd: string, args: string[]): Promise<string[]> {
  const result = await gitOk(cwd, args);
  return result.stdout.split('\n').map((line) => line.trim()).filter((line) => line !== '');
}

/** The hosts that have a helper this command wrote. The helper is found by HELPER_PREFIX; its host is in its key. */
async function ownedHosts(cwd: string): Promise<string[]> {
  const result = await gitOk(cwd, ['config', '--local', '--null', '--list']);
  const hosts = new Set<string>();
  for (const entry of result.stdout.split('\0')) {
    const eol = entry.indexOf('\n');
    if (eol === -1) continue;
    const match = CREDENTIAL_KEY.exec(entry.slice(0, eol));
    if (match !== null && isOmcHelper(entry.slice(eol + 1))) hosts.add(match[1]);
  }
  return [...hosts];
}

/** The values this command wrote for the hosts, removed: the helper (with the empty reset), the pushInsteadOf sources and the record. */
async function removeOwned(cwd: string, hosts: string[]): Promise<void> {
  const sources = await configValues(cwd, REWRITE_KEY);
  for (const host of hosts) {
    const helper = credentialKey(host);
    if ((await configValues(cwd, helper)).some(isOmcHelper)) {
      await removeValues(cwd, helper, (value) => isOmcHelper(value) || value === '');
    }
    await removeValues(cwd, pushKey(host), (value) => sources.includes(value));
  }
  await unsetAll(cwd, REWRITE_KEY);
}

/** The account's own entries: the login, the host, the helper and the recorded pushInsteadOf sources. */
async function writeAccount(cwd: string, account: GithubAccount): Promise<void> {
  await setValue(cwd, ACCOUNT_KEY, account.login);
  await setValue(cwd, HOST_KEY, account.host);
  await addValue(cwd, credentialKey(account.host), '');
  await addValue(cwd, credentialKey(account.host), helperValue(account));
  for (const from of [`git@${account.host}:`, `ssh://git@${account.host}/`]) {
    if ((await configValues(cwd, pushKey(account.host))).includes(from)) continue;
    await addValue(cwd, pushKey(account.host), from);
    await addValue(cwd, REWRITE_KEY, from);
  }
}

async function storedValue(cwd: string, key: string): Promise<string | null> {
  const values = await configValues(cwd, key);
  return values.length === 0 ? null : values[values.length - 1];
}

async function guarded(run: () => Promise<number>): Promise<number> {
  try {
    return await run();
  } catch (error) {
    return fail(`${errorText(error)} Nothing was changed.`);
  }
}

/** `omc github-account set <login> --host <host>`: returns the exit code; on any failure the clone's config is as it was. */
export async function githubAccountSetCommand(login: string, host: string, cwd: string = process.cwd()): Promise<number> {
  return guarded(async () => {
    if (!LOGIN.test(login)) return fail(LOGIN_RULE);
    if (!HOST.test(host)) return fail(HOST_RULE);
    if (!(await isGitRepo(cwd))) return fail(NOT_REPO);

    const account: GithubAccount = { login, host: host.toLowerCase() };
    const previous = readGithubAccount(cwd);
    if (previous !== null && 'invalid' in previous) return fail(INVALID_STORED);
    if (previous !== null && 'unreadable' in previous) return fail(`${UNREADABLE} Nothing was changed.`);
    const tokenIssue = await tokenProblem(account);
    if (tokenIssue !== null) return fail(tokenIssue);
    const team = await teamWithPrFlow(cwd);
    if (team !== null) return fail(TEAM_PR_FLOW(team));
    if (hasForeignHelper(await configValues(cwd, credentialKey(account.host)))) return fail(foreignHelper(account.host));

    const keys = [ACCOUNT_KEY, HOST_KEY, REWRITE_KEY, credentialKey(account.host), pushKey(account.host)];
    if (previous !== null) keys.push(credentialKey(previous.host), pushKey(previous.host));
    const before = await snapshot(cwd, keys);
    let failure: string | null = null;
    try {
      if (previous !== null) await removeOwned(cwd, [previous.host]);
      await writeAccount(cwd, account);
      failure = await remoteProblem(cwd, account.host);
    } catch (error) {
      failure = errorText(error);
    }
    if (failure !== null) return rollback(cwd, before, failure);

    console.log(SET_OK_1(login, account.host));
    console.log(SET_OK_2(account.host));
    if (powershellMayRun(process.env, process.platform)) console.log(POWERSHELL_ON(login));
    return 0;
  });
}

/** `omc github-account show [--json]`: checks the token and the remotes of the assigned account; exit 1 on a problem. */
export async function githubAccountShowCommand(options: { json: boolean }, cwd: string = process.cwd()): Promise<number> {
  return guarded(async () => {
    const report = (data: object, text: string, exitCode: number): number => {
      if (options.json) console.log(JSON.stringify(data));
      else if (exitCode === 0) console.log(text);
      else console.error(text);
      return exitCode;
    };
    if (!(await isGitRepo(cwd))) return report({ login: null, host: null, ok: true, problem: null }, 'This project has no GitHub account set.', 0);
    const account = readGithubAccount(cwd);
    if (account === null) return report({ login: null, host: null, ok: true, problem: null }, 'This project has no GitHub account set.', 0);
    if ('unreadable' in account) return report({ login: null, host: null, ok: false, problem: UNREADABLE }, UNREADABLE, 1);
    if ('invalid' in account) return report({ login: null, host: null, ok: false, problem: INVALID_STORED }, INVALID_STORED, 1);

    const problem = (await tokenProblem(account)) ?? (await remoteProblem(cwd, account.host));
    if (problem !== null) {
      return report({ login: account.login, host: account.host, ok: false, problem }, problem, 1);
    }
    return report(
      { login: account.login, host: account.host, ok: true, problem: null },
      `This project uses the GitHub account ${account.login} on ${account.host}.`,
      0,
    );
  });
}

/** `omc github-account clear`: removes exactly the values `set` wrote; nothing else in the config is touched. */
export async function githubAccountClearCommand(cwd: string = process.cwd()): Promise<number> {
  return guarded(async () => {
    if (!(await isGitRepo(cwd))) {
      console.log('This project has no GitHub account set. Nothing was changed.');
      return 0;
    }
    const current = readGithubAccount(cwd);
    if (current !== null && 'unreadable' in current) return fail(`${UNREADABLE} Nothing was changed.`);
    const team = await teamWithPrFlow(cwd);
    if (team !== null) return fail(TEAM_PR_FLOW(team));

    const login = await storedValue(cwd, ACCOUNT_KEY);
    const stored = await storedValue(cwd, HOST_KEY);
    // A missing or invalid omc.githubHost does not stop clear: the hosts come from the helpers OMC wrote, found by their prefix.
    const storedHosts = stored !== null && HOST.test(stored) ? [stored] : [];
    const hosts = [...new Set([...(await ownedHosts(cwd)), ...storedHosts])];
    if (login === null && stored === null && hosts.length === 0) {
      console.log('This project has no GitHub account set. Nothing was changed.');
      return 0;
    }

    const keys = [ACCOUNT_KEY, HOST_KEY, REWRITE_KEY, ...hosts.flatMap((host) => [credentialKey(host), pushKey(host)])];
    const before = await snapshot(cwd, keys);
    try {
      await removeOwned(cwd, hosts);
      await unsetAll(cwd, ACCOUNT_KEY);
      await unsetAll(cwd, HOST_KEY);
    } catch (error) {
      return rollback(cwd, before, errorText(error));
    }
    console.log(CLEARED);
    return 0;
  });
}
