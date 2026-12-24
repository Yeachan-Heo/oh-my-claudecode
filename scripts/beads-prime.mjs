/* global console, process */
/**
 * SessionStart hook of the beads task tracker. It runs beside scripts/session-start.mjs and prints its own
 * additionalContext, so the beads text does not compete for the shared SessionStart budget.
 *
 * - taskTool beads: the output of `bd prime --hook-json`. Without bd: the static instructions and the reason.
 *   Nothing is printed when the user's settings already run `bd prime` at SessionStart.
 *   With OMC_BEADS_WEB_INSTALL=1 in a remote session (CLAUDE_CODE_REMOTE=true) and no bd on PATH, bd is installed by a
 *   detached child: npm first, then go install, then `bd init --quiet` when the project has no .beads/ directory.
 * - taskTool beads-rust: the static instructions.
 * - any other value, builtin included: the .beads/ hint when OMC_BEADS_DETECT=1.
 *
 * The output is capped at 9500 characters. Every failure exits 0 without output.
 */
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getClaudeConfigDir } from './lib/config-dir.mjs';
import { beadsDetectMessage } from './lib/beads-detect.mjs';
import { readStdin } from './lib/stdin.mjs';
import { resolveOmcStateRoot } from './lib/state-root.mjs';

const SELF = fileURLToPath(import.meta.url);
const PLUGIN_ROOT = process.env.CLAUDE_PLUGIN_ROOT || join(dirname(SELF), '..');
const CONTEXT_LIMIT = 9500;
const BD_PRIME_TIMEOUT_MS = 7000;
const INSTALL_TIMEOUT_MS = 600_000;
const INSTALL_FLAG = '--install-beads';
// Above the sum of the three step limits (npm, go, bd init), so a live install keeps its lock.
const INSTALL_LOCK_STALE_MS = 4 * INSTALL_TIMEOUT_MS;

function parseObject(text) {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

function readJsonFile(path) {
  try {
    return parseObject(readFileSync(path, 'utf8'));
  } catch {
    return {};
  }
}

// A user SessionStart hook that runs `bd prime` makes this hook silent, so the prime is never printed twice.
// The command may sit in `command` alone or be split between `command` and `args`; both are read.
function userRunsBdPrime(settingsPaths) {
  return settingsPaths.some((path) => {
    const groups = readJsonFile(path)?.hooks?.SessionStart;
    return Array.isArray(groups) && groups.some((group) =>
      (Array.isArray(group?.hooks) ? group.hooks : []).some((hook) => {
        const words = [hook?.command, ...(Array.isArray(hook?.args) ? hook.args : [])];
        return /\bbd prime\b/.test(words.filter((word) => typeof word === 'string').join(' '));
      }));
  });
}

// npm installs bd and npm itself on Windows as an extensionless shim and a .cmd launcher, and go is go.exe. On Windows the tool is
// searched in the absolute PATH entries, in order; in each entry .exe comes before .cmd, as in the default PATHEXT. A .cmd launcher
// runs through the shell; the arguments of every call are constants. When no entry holds the tool, the result is null and nothing is
// launched, so a bare name never runs a file of the project directory.
export function toolLaunch(name, { platform = process.platform, env = process.env } = {}) {
  if (platform !== 'win32') return { file: name, shell: false };
  for (const dir of (env.PATH ?? '').split(';')) {
    if (!dir || !isAbsolute(dir)) continue;
    for (const extension of ['.exe', '.cmd']) {
      const candidate = join(dir, `${name}${extension}`);
      if (!existsSync(candidate)) continue;
      return extension === '.cmd' ? { file: `"${candidate}"`, shell: true } : { file: candidate, shell: false };
    }
  }
  return null;
}

// The one spawn of npm, go and bd: each is launched as toolLaunch resolves it. A tool that toolLaunch does not find fails with
// ENOENT, as a spawn of a missing command does.
function spawnTool(name, args, options) {
  const launch = toolLaunch(name);
  if (!launch) return { status: null, error: Object.assign(new Error(`${name} is not on PATH`), { code: 'ENOENT' }) };
  return spawnSync(launch.file, args, { ...options, shell: launch.shell, windowsHide: true });
}

function bdAvailable(cwd) {
  return spawnTool('bd', ['--version'], { cwd, stdio: 'ignore', timeout: 5000 }).status === 0;
}

function runBdPrime(cwd) {
  const result = spawnTool('bd', ['prime', '--hook-json'], {
    cwd,
    encoding: 'utf8',
    timeout: BD_PRIME_TIMEOUT_MS,
  });
  if (result.error) {
    return { ok: false, reason: result.error.code === 'ENOENT' ? 'bd is not on PATH' : result.error.message };
  }
  if (result.status !== 0) {
    return { ok: false, reason: `bd prime ended with ${result.signal ?? `exit code ${result.status}`}` };
  }
  const context = parseObject(result.stdout).hookSpecificOutput?.additionalContext;
  if (typeof context === 'string') return { ok: true, context };
  return { ok: false, reason: 'bd prime printed no additionalContext' };
}

// Remote sessions start with a fresh PATH. The Go bin directory of goBinDir is added through CLAUDE_ENV_FILE, once per line.
// The directory sits in double quotes in the sourced file, so $, `, " and \ are escaped.
export function ensureGoBinOnPath(envFile, dir) {
  if (!envFile || !dir) return;
  const line = `export PATH="$PATH:${dir.replace(/[\\"$`]/g, '\\$&')}"`;
  try {
    const current = existsSync(envFile) ? readFileSync(envFile, 'utf8') : '';
    if (!current.split('\n').includes(line)) appendFileSync(envFile, `${line}\n`);
  } catch {
    // The hook and its install child put the Go bin directory on their own PATH (addToPath).
  }
}

// `go install` writes bd to GOBIN, or else to the bin directory of the first GOPATH entry. Empty when go does not answer.
// go runs in the temporary directory, so the go.mod of the project is not read.
function goBinDir() {
  const result = spawnTool('go', ['env', 'GOBIN', 'GOPATH'], { cwd: tmpdir(), encoding: 'utf8', timeout: 5000 });
  if (result.status !== 0) return '';
  const [gobin = '', gopath = ''] = result.stdout.split(/\r?\n/).map((line) => line.trim());
  return gobin || (gopath ? join(gopath.split(delimiter)[0], 'bin') : '');
}

// The Go bin directory joins this process's PATH, which the install child inherits, so bdAvailable and runBdPrime find the new bd.
function addToPath(dir) {
  if (!dir) return;
  const entries = (process.env.PATH ?? '').split(delimiter);
  if (!entries.includes(dir)) process.env.PATH = [...entries, dir].join(delimiter);
}

// One install at a time: the lock is created exclusively, and a lock older than the stale limit is replaced.
// npm and go run in an empty scratch directory: npm reads the .npmrc of its working directory, and the project's is not trusted.
function acquireInstallLock(lock) {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      closeSync(openSync(lock, 'wx'));
      return true;
    } catch (error) {
      if (error?.code !== 'EEXIST') return false;
      try {
        if (Date.now() - statSync(lock).mtimeMs < INSTALL_LOCK_STALE_MS) return false;
        unlinkSync(lock);
      } catch {
        return false;
      }
    }
  }
  return false;
}

function startBeadsInstall(cwd, omcRoot) {
  try {
    const child = spawn(process.execPath, [SELF, INSTALL_FLAG, cwd, omcRoot], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: process.env,
    });
    child.on('error', () => {});
    child.unref();
  } catch {
    // Installing is best-effort; the session continues with the static instructions.
  }
}

// Runs in the detached child. The log records outcomes and exit codes only, never the environment.
function installBeads(cwd, omcRoot) {
  const stateDir = join(omcRoot, 'state');
  const lock = join(stateDir, 'beads-install.lock');
  const log = join(stateDir, 'beads-install.log');
  try {
    mkdirSync(stateDir, { recursive: true });
  } catch {
    return;
  }
  const note = (line) => {
    try {
      appendFileSync(log, `${new Date().toISOString()} ${line}\n`);
    } catch {
      // A missing log does not change the install.
    }
  };
  if (!acquireInstallLock(lock)) {
    note('another install holds the lock');
    return;
  }
  let scratch = null;
  try {
    scratch = mkdtempSync(join(tmpdir(), 'omc-beads-install-'));
    if (bdAvailable(cwd)) return;
    const npm = spawnTool('npm', ['install', '-g', '@beads/bd'], { cwd: scratch, stdio: 'ignore', timeout: INSTALL_TIMEOUT_MS });
    note(`npm install -g @beads/bd: exit ${npm.status}`);
    if (npm.status !== 0 && spawnTool('go', ['version'], { cwd: scratch, stdio: 'ignore' }).status === 0) {
      const go = spawnTool('go', ['install', 'github.com/steveyegge/beads/cmd/bd@latest'], {
        cwd: scratch,
        stdio: 'ignore',
        timeout: INSTALL_TIMEOUT_MS,
        env: { ...process.env, CGO_ENABLED: '1', GOFLAGS: '-tags=gms_pure_go' },
      });
      note(`go install github.com/steveyegge/beads/cmd/bd@latest: exit ${go.status}`);
      addToPath(goBinDir());
    }
    if (bdAvailable(cwd) && !existsSync(join(cwd, '.beads'))) {
      const init = spawnTool('bd', ['init', '--quiet'], { cwd, stdio: 'ignore', timeout: INSTALL_TIMEOUT_MS });
      note(`bd init --quiet: exit ${init.status}`);
    }
  } catch {
    note('install stopped by an error');
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true });
    try {
      unlinkSync(lock);
    } catch {
      // The lock is already gone.
    }
    note('finished');
  }
}

async function maybeInstallBeads(cwd) {
  if (process.env.OMC_BEADS_WEB_INSTALL !== '1' || process.env.CLAUDE_CODE_REMOTE !== 'true') return;
  const goBin = goBinDir();
  addToPath(goBin);
  if (bdAvailable(cwd)) return;
  ensureGoBinOnPath(process.env.CLAUDE_ENV_FILE, goBin);
  startBeadsInstall(cwd, await resolveOmcStateRoot(cwd));
}

// core.js holds the beads context without the installer graph that index.js loads for its default config.
async function loadBeadsContext() {
  try {
    return await import(pathToFileURL(join(PLUGIN_ROOT, 'dist', 'hooks', 'beads-context', 'core.js')).href);
  } catch {
    return null;
  }
}

async function main() {
  const data = parseObject(await readStdin());
  const cwd = typeof data.cwd === 'string' && data.cwd ? data.cwd : process.cwd();
  const configDir = getClaudeConfigDir();
  const omcConfig = readJsonFile(join(configDir, '.omc-config.json'));
  const taskTool = omcConfig.taskTool ?? 'builtin';

  let context = null;
  if (taskTool === 'beads' || taskTool === 'beads-rust') {
    if (taskTool === 'beads') await maybeInstallBeads(cwd);
    const beads = await loadBeadsContext();
    if (!beads) return;
    const userPrime = taskTool === 'beads' && userRunsBdPrime([
      join(cwd, '.claude', 'settings.json'),
      join(cwd, '.claude', 'settings.local.json'),
      join(configDir, 'settings.json'),
    ]);
    if (!userPrime) {
      context = beads.buildBeadsContext(beads.getBeadsContextConfig(omcConfig), () => runBdPrime(cwd));
    }
  } else {
    context = await beadsDetectMessage({ cwd, env: process.env });
  }

  if (!context) return;
  console.log(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: String(context).slice(0, CONTEXT_LIMIT) },
  }));
}

// The tests import toolLaunch, so the hook runs only as the entry point of its own file (scripts/wiki-session-start.mjs does the same).
function isEntryPoint() {
  try {
    return realpathSync(process.argv[1]) === SELF;
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  if (process.argv[2] === INSTALL_FLAG) {
    installBeads(process.argv[3], process.argv[4]);
  } else {
    main().catch(() => {});
  }
}
