import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

// The GitHub account a project is assigned to, kept in its clone's git config as omc.githubAccount and omc.githubHost.
// Set and cleared by `omc github-account`; read here at session start. The token itself is never written to a file.
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/;
const HOST = /^[A-Za-z0-9.-]+$/;
const TOKEN_VARIABLES = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'];
const UNAVAILABLE = 'omc-account-unavailable';
const GIT_CONFIG_TIMEOUT_MS = 2_000;
// git's message for --local outside a repository. LC_ALL=C is set for the call, so the text does not depend on the locale.
const NO_REPOSITORY = 'can only be used inside a git repository';
const NO_ENV_FILE_WARNING = 'OMC: CLAUDE_ENV_FILE is not set, so the GitHub account of this project is not applied to gh in this session.';
const UNREADABLE_WARNING = 'OMC: the GitHub account of this project could not be read from git config (git failed or took longer than 2 s). The session env file is left unchanged, so gh in this session may use the default account. Run: omc github-account show, then start the session again.';
const UNREADABLE_WORKER_WARNING = 'OMC: the GitHub account of this project could not be read from git config (git failed or took longer than 2 s), so this worker gets no gh token: gh and git push stay blocked for it. Run: omc github-account show.';
// The session-start lines this module owns. Found by their start, so a line written for another login is still ours.
const OWN_LINE = /^(?:export (?:GH_TOKEN|GH_ENTERPRISE_TOKEN)=omc-account-unavailable$|if _omc_gh=\$\(env -u GH_TOKEN -u GITHUB_TOKEN -u GH_ENTERPRISE_TOKEN -u GITHUB_ENTERPRISE_TOKEN gh auth token )/;

// null when the project has no account. { invalid: true } when a value is missing or malformed: the caller treats it as unavailable.
// { unreadable: true } when git failed or ran past its limit: the caller keeps the session env file as it is.
// { unreadable: true, gitMissing: true } when git cannot be started (not on PATH): the same, and the caller says nothing.
// One git call reads both keys. Exit 1 means neither key is set; a directory outside a repository has no account either.
// git prints keys in lower case, and the last value of a key is the one `git config --get` returns.
export function readGithubAccount(cwd) {
  const probe = spawnSync('git', ['config', '--local', '--get-regexp', '^omc\\.(githubaccount|githubhost)$'], {
    cwd,
    encoding: 'utf8',
    timeout: GIT_CONFIG_TIMEOUT_MS,
    env: { ...process.env, LC_ALL: 'C' },
    windowsHide: true,
  });
  if (probe.status === 1) return null;
  if (probe.status === 128 && probe.stderr.includes(NO_REPOSITORY)) return null;
  if (probe.error?.code === 'ENOENT') return { unreadable: true, gitMissing: true };
  if (probe.error || probe.status !== 0) return { unreadable: true };
  const values = new Map();
  for (const line of probe.stdout.split(/\r?\n/)) {
    const space = line.indexOf(' ');
    values.set(space === -1 ? line : line.slice(0, space), space === -1 ? '' : line.slice(space + 1));
  }
  const login = values.get('omc.githubaccount') ?? null;
  const host = values.get('omc.githubhost') ?? null;
  if (login === null && host === null) return null;
  if (login === null || host === null || !LOGIN.test(login) || !HOST.test(host)) return { invalid: true };
  return { login, host: host.toLowerCase() };
}

// Runs a program without a shell and without stdin. Past timeoutMs it kills the process, closes its streams and resolves at once,
// without waiting for processes the program started. A spawn failure (for example gh not installed) resolves with code null.
export function runBounded(file, args, { cwd, env, timeoutMs }) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timer;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    let child;
    try {
      child = spawn(file, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      finish({ code: null, stdout, stderr: error.message, timedOut: false });
      return;
    }
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    timer = setTimeout(() => {
      child.kill();
      child.stdout.destroy();
      child.stderr.destroy();
      finish({ code: null, stdout, stderr, timedOut: true });
    }, timeoutMs);
    child.on('error', (error) => finish({ code: null, stdout, stderr: stderr + error.message, timedOut: false }));
    child.on('close', (code) => finish({ code, stdout, stderr, timedOut: false }));
  });
}

// The token for one account, from `gh auth token`. The token variables are removed from the environment, so gh reads the
// stored login for this account and not a token the user exported. Null when gh has no login or the call times out.
export async function accountToken({ login, host }, env, timeoutMs = 10_000) {
  const clean = { ...env };
  for (const name of TOKEN_VARIABLES) delete clean[name];
  const result = await runBounded('gh', ['auth', 'token', '--hostname', host, '--user', login], { env: clean, timeoutMs });
  if (result.timedOut || result.code !== 0) return null;
  const token = result.stdout.trim();
  return token === '' ? null : token;
}

// The variable gh reads for a host: GH_TOKEN for github.com and GitHub Enterprise Cloud (*.ghe.com), GH_ENTERPRISE_TOKEN otherwise.
export function tokenVariable(host) {
  const name = host.toLowerCase();
  return name === 'github.com' || name.endsWith('.ghe.com') ? 'GH_TOKEN' : 'GH_ENTERPRISE_TOKEN';
}

// The variables gh needs to reach the keyring of this user. They hold addresses and directories, never tokens.
const PASSTHROUGH_VARIABLES = ['DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME', 'GH_CONFIG_DIR', 'APPDATA'];

// The variables of this environment that a worker of a project with a GitHub account needs. Empty when the project has no account,
// or when git could not say: then no gh call is made and nothing is passed on.
export function accountPassthrough(cwd, env) {
  const account = readGithubAccount(cwd);
  if (account === null || account.unreadable) return {};
  const passed = {};
  for (const name of PASSTHROUGH_VARIABLES) {
    if (env[name]) passed[name] = env[name];
  }
  return passed;
}

// The environment that gives a worker the token of the project's GitHub account. Empty when the project has no account. When the account
// is invalid or git could not say, the unavailable value goes in both token variables, without any gh call: the worker never gets the
// default account. When git could not say, one line without the account goes to stderr. Otherwise the token goes in the variable for its
// host, or the unavailable value when gh gives no token within timeoutMs. The token is returned, never logged or stored here.
export async function accountSpawnEnv(cwd, env, timeoutMs) {
  const account = readGithubAccount(cwd);
  if (account === null) return {};
  if (account.unreadable) {
    process.stderr.write(`${UNREADABLE_WORKER_WARNING}\n`);
    return { GH_TOKEN: UNAVAILABLE, GH_ENTERPRISE_TOKEN: UNAVAILABLE };
  }
  if (account.invalid === true) return { GH_TOKEN: UNAVAILABLE, GH_ENTERPRISE_TOKEN: UNAVAILABLE };
  const token = await accountToken(account, env, timeoutMs);
  return { [tokenVariable(account.host)]: token ?? UNAVAILABLE };
}

const POWERSHELL_ON = new Set(['1', 'true', 'yes', 'on']);
const POWERSHELL_OFF = new Set(['0', 'false', 'no', 'off']);

// True when the PowerShell tool may run in this session. CLAUDE_CODE_USE_POWERSHELL_TOOL decides when set: 1, true, yes or on turn it on,
// 0, false, no or off turn it off (any case). Otherwise it is on by default on Windows.
export function powershellMayRun(env, platform) {
  const value = (env.CLAUDE_CODE_USE_POWERSHELL_TOOL ?? '').trim().toLowerCase();
  if (POWERSHELL_OFF.has(value)) return false;
  return POWERSHELL_ON.has(value) || platform === 'win32';
}

// The bash line: gets the token for the account with gh, and when that fails sets a value gh refuses and prints why.
// login and host are checked by readGithubAccount, so they contain no shell syntax.
function shellAccountLine({ login, host }, variable) {
  const unset = '-u GH_TOKEN -u GITHUB_TOKEN -u GH_ENTERPRISE_TOKEN -u GITHUB_ENTERPRISE_TOKEN';
  return `if _omc_gh=$(env ${unset} gh auth token --hostname ${host} --user ${login} 2>/dev/null) && [ -n "$_omc_gh" ]; then export ${variable}="$_omc_gh"; else export ${variable}=${UNAVAILABLE}; echo 'OMC: GitHub account ${login} is not available in gh. gh and git push stay blocked for this project. Run: gh auth login --hostname ${host}' >&2; fi; unset _omc_gh`;
}

// The lines and the warning for one account state. PowerShell reads only plain assignments, so there the line is the plain form.
function accountLines(account, env, platform) {
  if (account === null) return { wanted: [], warning: '' };
  if (account.invalid === true) {
    return {
      wanted: [`export GH_TOKEN=${UNAVAILABLE}`, `export GH_ENTERPRISE_TOKEN=${UNAVAILABLE}`],
      warning: 'OMC: the GitHub account of this project is not valid in git config (omc.githubAccount, omc.githubHost). gh is blocked for this project. Run: omc github-account clear, then omc github-account set <login> [--host <host>]',
    };
  }
  const variable = tokenVariable(account.host);
  if (powershellMayRun(env, platform)) {
    return {
      wanted: [`export ${variable}=${UNAVAILABLE}`],
      warning: `The PowerShell tool is on: OMC wrote a plain ${variable} line that sets a value gh does not accept, but a later line in the session env file can replace it. git push uses account ${account.login}. To use gh with this account, set CLAUDE_CODE_USE_POWERSHELL_TOOL=0 and restart Claude Code.`,
    };
  }
  return { wanted: [shellAccountLine(account, variable)], warning: '' };
}

// Writes the file through a temporary sibling and a rename, so a reader never sees a half-written file.
function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, text);
    renameSync(tmp, file);
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

// Replaces this module's earlier lines in the session env file with the lines for the project's account, and writes the file only
// when its content changes. Returns a warning for the session, or ''. The account is read first: a project without one gets no gh call
// and no write (unless the file holds older lines of this module, which are then removed). When the account cannot be read, the file
// is left as it is and the warning says so, except when git is not on PATH: then nothing is said. An account with no CLAUDE_ENV_FILE to write to gets a warning. Any other error is swallowed:
// the env file is advisory.
export function ensureGithubAccountEnv(envFile, cwd, env, platform) {
  try {
    const account = readGithubAccount(cwd);
    if (account?.unreadable) return account.gitMissing ? '' : UNREADABLE_WARNING;
    if (!envFile) return account === null ? '' : NO_ENV_FILE_WARNING;
    const current = existsSync(envFile) ? readFileSync(envFile, 'utf8') : '';
    const lines = current === '' ? [] : current.replace(/\n$/, '').split('\n');
    const kept = lines.filter((line) => !OWN_LINE.test(line));
    const { wanted, warning } = accountLines(account, env, platform);
    if (kept.length === lines.length && wanted.length === 0) return warning;
    const next = [...kept, ...wanted];
    const text = next.length > 0 ? `${next.join('\n')}\n` : '';
    if (text !== current) writeAtomic(envFile, text);
    return warning;
  } catch {
    return '';
  }
}
