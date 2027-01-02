import { accountSpawnEnv, runBounded } from './github-account.mjs';
import { noPromptDefaults } from './non-interactive-env.mjs';

// Checks before work starts whether this project's branch can be pushed and a pull request opened. It pushes nothing: git gets
// `--dry-run` with a ref that is never created, and a GitHub remote gets `gh auth status`. Every answer is a status and a fixed text.
// The output of git is never returned, because a remote address in it may carry a password.

const PUSH_REF = 'HEAD:refs/heads/omc-push-check';
const DEFAULT_SSH_COMMAND = 'ssh -o BatchMode=yes';
// The name shown for a branch setting that holds an address. The address itself may carry a password, so it is never printed.
const BRANCH_REMOTE_NAME = 'the branch remote';
// An ssh alias as `ssh -G` takes it; a leading '-' would be read as an option.
const SSH_ALIAS = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
// The config keys that choose the remote, and the ssh command. git prints section and variable names in lower case.
const CONFIG_KEYS = '^(core\\.sshcommand|remote\\.pushdefault|remote\\..+\\.(url|pushurl)|branch\\..+\\.(pushremote|remote))$';

// The first row with a matching pattern gives the reason. The last row has no pattern and takes every other error.
const FAILURE_ROWS = [
  {
    reason: 'host-key',
    patterns: ['Host key verification failed', 'REMOTE HOST IDENTIFICATION HAS CHANGED'],
    text: ' (the SSH host key is unknown or has changed). Connect once with ssh and check the key.',
  },
  {
    reason: 'ssh-key',
    patterns: ['Permission denied (publickey'],
    text: ' (the server did not accept your SSH key). Load the key with ssh-add, or check the key of this remote.',
  },
  {
    reason: 'auth',
    patterns: ['Authentication failed', 'could not read Username', 'could not read Password', 'terminal prompts disabled', 'Invalid username or'],
    text: ' (not logged in). Run gh auth login and gh auth setup-git, or save a login for this remote.',
  },
  {
    reason: 'permission',
    patterns: ['Permission to', 'error: 403', 'Repository not found', 'Write access to repository not granted'],
    text: ' (this account may not push there). Ask for write access or push to your fork.',
  },
  {
    reason: 'network',
    patterns: ['Could not resolve host', 'Connection timed out', 'Connection refused', 'Connection reset', 'Network is unreachable', 'Failed to connect'],
    text: ' (the server cannot be reached). Check the network or the VPN.',
  },
  {
    reason: 'other',
    patterns: [],
    text: '. Run omc doctor push to check it again, or git push --dry-run to see the git message.',
  },
];

// True when the prompt asks for a pull request. PR counts only in capitals; the other words match in any case.
export function wantsPr(prompt) {
  return /\b(?:pull request|merge request)\b/i.test(prompt) || /\bPR\b/.test(prompt) || /\bPRs\b/i.test(prompt);
}

// True when the prompt asks for a push, which includes a pull request.
export function wantsPush(prompt) {
  return wantsPr(prompt) || /\bpush\b/i.test(prompt) || /wypchn/i.test(prompt);
}

// The text for a failed push. It names the remote and says what to do; the reason comes from checkPush.
export function pushFailureText(remote, reason) {
  const row = FAILURE_ROWS.find((candidate) => candidate.reason === reason);
  return `Push check: git push to ${remote} would fail${row.text}`;
}

// The warnings of a check, in the order they are shown: the push, then gh. The remote and the host are names only, never the text of git.
export function pushCheckWarnings(result) {
  const lines = [];
  if (result.push === 'failed') lines.push(pushFailureText(result.remote ?? 'origin', result.reason ?? 'other'));
  else if (result.push === 'timeout') lines.push(`Push check: no answer from ${result.remote ?? 'origin'} in time, so push access is unknown.`);
  // host is set whenever gh ran, so a failed gh always has one.
  if (result.gh === 'failed') lines.push(ghFailedText(result.host));
  else if (result.gh === 'missing') lines.push('Push check: gh could not be started, so a pull request cannot be opened. Install the GitHub CLI (gh) and check that it runs.');
  else if (result.gh === 'timeout') lines.push('Push check: no answer from gh in time, so pull request access is unknown.');
  else if (result.gh === 'unresolved') lines.push('Push check: the SSH alias of the remote could not be resolved, so gh was not checked and pull request access is unknown.');
  return lines;
}

// Checks one push within timeoutMs for all calls together. Returns { push, gh, reason, remote, host }: push is ok, failed, timeout or skipped; gh is the same plus missing when gh did not start,
// and unresolved when an ssh alias of the remote could not be read, so gh was not asked. reason names why the push failed and is null otherwise; remote is the remote's name (BRANCH_REMOTE_NAME for an address in a branch setting), null when the check is skipped; host is the GitHub host gh was asked about, null when gh was not asked.
// Skipped: no repository, no commit, or no remote. A GitHub account token is fetched first, then the push and gh run in parallel.
export async function checkPush({ cwd, pr, env, timeoutMs }) {
  const deadline = Date.now() + timeoutMs;
  const timedOut = () => ({ push: 'timeout', gh: 'skipped', reason: null, remote: null, host: null });
  const skipped = () => ({ push: 'skipped', gh: 'skipped', reason: null, remote: null, host: null });
  const quiet = { cwd, env: { ...env, LC_ALL: 'C' }, deadline };

  const head = await runWithin('git', ['rev-parse', '--verify', '--quiet', 'HEAD'], quiet);
  if (head.timedOut) return timedOut();
  if (head.code !== 0) return skipped();

  const ref = await runWithin('git', ['symbolic-ref', '--quiet', 'HEAD'], quiet);
  if (ref.timedOut) return timedOut();
  // null when HEAD is detached: the branch-specific keys then do not apply.
  const branch = ref.code === 0 ? ref.stdout.trim().replace(/^refs\/heads\//, '') : null;

  const config = await runWithin('git', ['config', '-z', '--get-regexp', CONFIG_KEYS], quiet);
  if (config.timedOut) return timedOut();
  // Exit 1 means none of the keys is set.
  if (config.code !== 0 && config.code !== 1) return skipped();
  const values = parseConfig(config.stdout);

  const chosen = chooseRemote(values, branch);
  if (chosen === null) return skipped();
  const ghHost = pr ? await githubHostOf(chosen.url, quiet) : null;

  const account = await accountSpawnEnv(cwd, env, Math.max(0, deadline - Date.now()));
  // The push and gh never wait for a person, whatever OMC_GIT_NO_PROMPTS says: they get the defaults of OMC_GIT_NO_PROMPTS=1.
  const gitEnv = { ...env, ...Object.fromEntries(noPromptDefaults({ ...env, OMC_GIT_NO_PROMPTS: '1' }, cwd)), ...account, LC_ALL: 'C' };
  // A user's own ssh command stays as it is; otherwise ssh never waits for a passphrase or a host key answer.
  if (env.GIT_SSH_COMMAND === undefined && env.GIT_SSH === undefined && !values.has('core.sshcommand')) {
    gitEnv.GIT_SSH_COMMAND = DEFAULT_SSH_COMMAND;
  }

  const [push, gh] = await Promise.all([
    runWithin('git', ['push', '--dry-run', '--no-verify', '--no-recurse-submodules', chosen.target, PUSH_REF], { cwd, env: gitEnv, deadline }),
    ghHost === null ? null : ghHost === undefined ? 'unresolved' : ghStatus(ghHost, { cwd, env: gitEnv, deadline }),
  ]);

  const status = push.timedOut ? 'timeout' : push.code === 0 ? 'ok' : 'failed';
  return {
    push: status,
    gh: gh ?? 'skipped',
    reason: status === 'failed' ? failureReason(`${push.stderr}\n${push.stdout}`) : null,
    remote: chosen.name,
    host: ghHost ?? null,
  };
}

// One program with what is left of the shared deadline. Past the deadline nothing starts and the result is a timeout.
function runWithin(file, args, { cwd, env, deadline }) {
  const timeoutMs = deadline - Date.now();
  if (timeoutMs <= 0) return Promise.resolve({ code: null, stdout: '', stderr: '', timedOut: true });
  return runBounded(file, args, { cwd, env, timeoutMs });
}

// gh before --active existed rejects the flag; the check then asks again without it. A program that did not start, or was stopped by
// a signal, has no exit code: that is missing, not logged out.
async function ghStatus(host, options) {
  let result = await runWithin('gh', ['auth', 'status', '--active', '--hostname', host], options);
  if (!result.timedOut && result.code !== 0 && /unknown flag/i.test(result.stderr)) {
    result = await runWithin('gh', ['auth', 'status', '--hostname', host], options);
  }
  if (result.timedOut) return 'timeout';
  if (result.code === null) return 'missing';
  return result.code === 0 ? 'ok' : 'failed';
}

// `git config -z --get-regexp` prints key, newline, value, NUL for each entry. A repeated key keeps all its values, in order.
function parseConfig(stdout) {
  const values = new Map();
  for (const record of stdout.split('\0')) {
    if (record === '') continue;
    const newline = record.indexOf('\n');
    const key = newline === -1 ? record : record.slice(0, newline);
    const value = newline === -1 ? '' : record.slice(newline + 1);
    values.set(key, [...(values.get(key) ?? []), value]);
  }
  return values;
}

function first(values, key) {
  return values.get(key)?.[0];
}

function last(values, key) {
  const list = values.get(key);
  return list === undefined ? undefined : list[list.length - 1];
}

// The remote git would push to, in order: the branch's pushRemote, remote.pushDefault, the branch's remote, origin. The first name that
// has a URL wins. A branch setting may hold an address instead of a name (gh pr checkout writes one): git pushes to it, and it is shown
// as BRANCH_REMOTE_NAME. Null when none applies.
function chooseRemote(values, branch) {
  const candidates = [
    { name: branch === null ? undefined : last(values, `branch.${branch}.pushremote`), fromBranch: true },
    { name: last(values, 'remote.pushdefault'), fromBranch: false },
    { name: branch === null ? undefined : last(values, `branch.${branch}.remote`), fromBranch: true },
    { name: 'origin', fromBranch: false },
  ];
  for (const { name, fromBranch } of candidates) {
    if (name === undefined || name === '') continue;
    if (values.has(`remote.${name}.url`) || values.has(`remote.${name}.pushurl`)) {
      return { name, target: name, url: first(values, `remote.${name}.pushurl`) ?? first(values, `remote.${name}.url`) };
    }
    if (fromBranch && (name.includes(':') || name.includes('/'))) {
      return { name: BRANCH_REMOTE_NAME, target: name, url: name };
    }
  }
  return null;
}

// The host of a remote address: a URL (https, ssh) or an scp-like address (git@host:path). Null for a local path.
function remoteHost(url) {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
    try {
      return new URL(url).hostname.toLowerCase() || null;
    } catch {
      return null;
    }
  }
  const scp = /^(?:[^@/\\]+@)?([^:/\\]+):/.exec(url);
  return scp ? scp[1].toLowerCase() : null;
}

function isGithubHost(host) {
  return host === 'github.com' || host.endsWith('.ghe.com');
}

// The GitHub host a remote address reaches: null when it is not a GitHub one, undefined when an ssh alias (git@github-work:owner/repo)
// could not be resolved. The alias is resolved with `ssh -G`, which reads the ssh config and does not connect; when ssh gives no answer
// in time, the host is unknown, so gh is not checked and the result says so.
async function githubHostOf(url, options) {
  const host = remoteHost(url);
  if (host === null) return null;
  let target = host;
  if (!/^https?:\/\//i.test(url) && SSH_ALIAS.test(host)) {
    const result = await runWithin('ssh', ['-G', host], options);
    const match = result.code === 0 ? /^hostname (\S+)\s*$/m.exec(result.stdout) : null;
    if (match === null) return undefined;
    target = match[1].toLowerCase();
  }
  return isGithubHost(target) ? target : null;
}

// The text for a failed gh. github.com has the short command; another host needs its --hostname.
function ghFailedText(host) {
  const login = host === 'github.com' ? 'Run gh auth login.' : `Run gh auth login --hostname ${host}.`;
  return `Push check: gh is not logged in on ${host}, so a pull request cannot be opened. ${login}`;
}

// The reason of the first row whose pattern is in the text of git, in any case.
function failureReason(text) {
  const lower = text.toLowerCase();
  const row = FAILURE_ROWS.find((candidate) => candidate.patterns.some((pattern) => lower.includes(pattern.toLowerCase())));
  return row?.reason ?? 'other';
}
