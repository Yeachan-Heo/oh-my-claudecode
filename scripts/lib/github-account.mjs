import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

// The GitHub account a project is assigned to, kept in its clone's git config as omc.githubAccount and omc.githubHost.
// Set and cleared by `omc github-account`; read here at session start. The token itself is never written to a file.
const LOGIN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,38}$/;
const HOST = /^[A-Za-z0-9.-]+$/;
const TOKEN_VARIABLES = ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'];
const UNAVAILABLE = 'omc-account-unavailable';
// The session-start lines this module owns. Found by their start, so a line written for another login is still ours.
const OWN_LINE = /^(?:export (?:GH_TOKEN|GH_ENTERPRISE_TOKEN)=omc-account-unavailable$|if _omc_gh=\$\(env -u GH_TOKEN -u GITHUB_TOKEN -u GH_ENTERPRISE_TOKEN -u GITHUB_ENTERPRISE_TOKEN gh auth token )/;

// Reads one value from the clone's local git config. Any failure (no repository, key not set) gives null.
function gitConfigValue(cwd, name) {
  const probe = spawnSync('git', ['config', '--local', '--get', name], { cwd, encoding: 'utf8', timeout: 5_000 });
  if (probe.error || probe.status !== 0) return null;
  return probe.stdout.replace(/\r?\n$/, '');
}

// null when the project has no account. { invalid: true } when a value is missing or malformed: the caller treats it as unavailable.
export function readGithubAccount(cwd) {
  const login = gitConfigValue(cwd, 'omc.githubAccount');
  const host = gitConfigValue(cwd, 'omc.githubHost');
  if (login === null && host === null) return null;
  if (login === null || host === null || !LOGIN.test(login) || !HOST.test(host)) return { invalid: true };
  return { login, host };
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

// True when the PowerShell tool may run in this session: off with CLAUDE_CODE_USE_POWERSHELL_TOOL=0, on with 1 or by default on Windows.
export function powershellMayRun(env, platform) {
  if (env.CLAUDE_CODE_USE_POWERSHELL_TOOL === '0') return false;
  return platform === 'win32' || env.CLAUDE_CODE_USE_POWERSHELL_TOOL === '1';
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
      warning: `The PowerShell tool is on, so gh is blocked in this project and git push uses account ${account.login}. To use gh, set CLAUDE_CODE_USE_POWERSHELL_TOOL=0 and restart Claude Code.`,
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
// when its content changes. Returns a warning for the session, or ''. A project without an account gets no gh call and no write
// (unless the file holds older lines of this module, which are then removed). Any error is swallowed: the env file is advisory.
export function ensureGithubAccountEnv(envFile, cwd, env, platform) {
  if (!envFile) return '';
  try {
    const current = existsSync(envFile) ? readFileSync(envFile, 'utf8') : '';
    const lines = current === '' ? [] : current.replace(/\n$/, '').split('\n');
    const kept = lines.filter((line) => !OWN_LINE.test(line));
    const { wanted, warning } = accountLines(readGithubAccount(cwd), env, platform);
    if (kept.length === lines.length && wanted.length === 0) return '';
    const next = [...kept, ...wanted];
    const text = next.length > 0 ? `${next.join('\n')}\n` : '';
    if (text !== current) writeAtomic(envFile, text);
    return warning;
  } catch {
    return '';
  }
}
