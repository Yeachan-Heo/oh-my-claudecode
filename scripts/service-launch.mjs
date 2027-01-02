/**
 * Program start of an OMC service. `omc service install` copies this file to <home>/.omc/services/launch.mjs and the service
 * manager runs `node launch.mjs <name>`. It uses Node built-ins only, so it still starts when the OMC install is broken.
 *
 * Each start picks the newest usable code (chooseRoot), runs its bridge/cli.cjs in the foreground with the service variables
 * set, forwards SIGTERM to it, and keeps its state in <home>/.omc/services/<name>.json. The exit status of the child decides
 * what follows: 75 starts the newer code at once, and the same version again counts as a failure and waits 10 s, unless the
 * OMC_* values in settings.json changed since the last start, when it starts at once; 76 waits 30 s; 0 ends the service;
 * any other exit, or no usable code, is a failure. The sixth failure within 15 minutes gives up:
 * the service then exits with 0, so the manager does not start it again.
 *
 * The env block of settings.json is read at every start and wins over the values the unit or --env-file carry; those win over
 * the service manager's environment. Only the names that a service takes (takes) are read from it. A settings.json that cannot
 * be read keeps the last good values, and the launcher says so once on stderr.
 *
 * Options after the name: --which prints {"version","root"} of the code that would run and changes nothing; --restart-self
 * keeps this process alive after a failure (it waits 10 s and runs the child again) on hosts whose manager does not restart
 * it; --env-file <path> merges the string values of that JSON file over the environment before anything else is decided, so
 * the Windows task can carry its variables. On Windows the child's output goes to <home>/.omc/services/<name>.log (moved to
 * <name>.log.1 at 1 MiB), because the task runs in a window-less console. Any other argument is passed to the child, and only
 * event-watch takes one.
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVICE_RESTART_EXIT = 75;
const SERVICE_BUSY_EXIT = 76;
const RESTART_DELAY_MS = 10_000;
const BUSY_DELAY_MS = 30_000;
const FAILURE_WINDOW_MS = 15 * 60_000;
const FAILURE_LIMIT = 6;
const PROBE_TIMEOUT_MS = 3000;
const NOTIFY_TIMEOUT_MS = 60_000;
const SWITCH_POLL_MS = 30_000;

/** The variable that switches a service on. Only settings.json decides it: without it there the launcher does not run the child (recover exits 0, event-watch waits). */
const SWITCH = { recover: 'OMC_RECOVER', 'event-watch': 'OMC_EVENT_WATCH' };

const PROXY_NAMES = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'];
const CA_NAMES = ['NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR'];
const PATH_NAMES = ['HERDR_BIN_PATH', 'TMUX_TMPDIR'];

/** The arguments of bridge/cli.cjs that each service runs, in front of the arguments given after the name. */
const SERVICES = {
  wait: ['wait', 'daemon', 'start', '-f'],
  recover: ['recover', 'auto'],
  'event-watch': ['event-watch', '--foreground'],
  'reply-listener': ['service', 'run-reply-listener'],
};

const EMPTY_STATE = {
  pid: null,
  start_identity: null,
  started_at: null,
  version: null,
  failures: [],
  last_exit: null,
  last_exit_at: null,
  stopped_at: null,
  gave_up_at: null,
  reason: null,
};

function nowIso() {
  return new Date().toISOString();
}

function userHomeDir(env) {
  if (process.platform === 'win32') return env.USERPROFILE || env.HOME || homedir();
  return env.HOME || homedir();
}

/** Service files always live in <home>/.omc/services, whatever OMC_STATE_DIR says: the unit, status and hooks find them there. */
function servicesDirOf(env) {
  return join(userHomeDir(env), '.omc', 'services');
}

/** The file where the daemons announce the code to run; it lives in the OMC state root of the config (src/lib/daemon-code.ts). */
function daemonCodeFileOf(env) {
  const explicit = env.OMC_HOME?.trim();
  if (explicit) return join(explicit, 'state', 'daemon-code.json');
  if (process.platform === 'win32' || process.platform === 'darwin') {
    return join(userHomeDir(env), '.omc', 'state', 'daemon-code.json');
  }
  return join(env.XDG_STATE_HOME || join(userHomeDir(env), '.local', 'state'), 'omc', 'daemon-code.json');
}

function configDirOf(env) {
  return env.CLAUDE_CONFIG_DIR?.trim() || env.OMC_CLAUDE_CONFIG_DIR?.trim() || join(userHomeDir(env), '.claude');
}

function pluginBaseOf(env) {
  return join(configDirOf(env), 'plugins', 'cache', 'omc', 'oh-my-claudecode');
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function writeJsonAtomic(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(temp, path);
}

function readState(path) {
  const parsed = readJson(path);
  const source = isRecord(parsed) ? parsed : {};
  return {
    ...EMPTY_STATE,
    ...source,
    failures: Array.isArray(source.failures) ? source.failures.filter((stamp) => typeof stamp === 'string') : [],
  };
}

/** String values of the environment file given with --env-file; the Windows task has no environment of its own, so its variables are kept there. */
function readEnvFile(path) {
  const parsed = readJson(path);
  if (!isRecord(parsed)) return {};
  return Object.fromEntries(Object.entries(parsed).filter(([, value]) => typeof value === 'string'));
}

/** Whether the service `name` takes the variable `key` from settings.json; the rest of the settings is not its environment. */
function takes(name, key) {
  if (key.startsWith('OMC_') || /^XDG_(CONFIG|STATE|DATA)_HOME$/.test(key)) return true;
  // recover takes the tmux and herdr paths from settings.json, but no proxy or CA value.
  if (name === 'recover') return PATH_NAMES.includes(key);
  if (PATH_NAMES.includes(key) || PROXY_NAMES.includes(key) || CA_NAMES.includes(key)) return true;
  if (name === 'event-watch') return key.startsWith('GH_') || key === 'GITHUB_TOKEN';
  if (name === 'reply-listener') {
    return (
      key.startsWith('ANTHROPIC_') ||
      key.startsWith('AWS_') ||
      key === 'CLAUDE_CODE_OAUTH_TOKEN' ||
      key.startsWith('CLAUDE_CODE_USE_') ||
      key === 'CLOUD_ML_REGION' ||
      key === 'GOOGLE_APPLICATION_CREDENTIALS'
    );
  }
  return false;
}

/**
 * The string values that service `name` takes from the env block of settings.json in the config directory of `env`, sorted by
 * name. No file gives {}; a file that is not a regular file, is not a JSON object or cannot be read gives null.
 */
function settingsEnvOf(env, name) {
  const path = join(configDirOf(env), 'settings.json');
  if (!existsSync(path)) return {};
  try {
    if (!statSync(path).isFile()) return null;
    const parsed = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
    if (!isRecord(parsed)) return null;
    const block = isRecord(parsed.env) ? parsed.env : {};
    return Object.fromEntries(
      Object.entries(block)
        .filter(([key, value]) => typeof value === 'string' && takes(name, key))
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
  } catch {
    return null;
  }
}

/** The OMC_* part of settings as text, so that two readings can be compared. */
function omcTextOf(settings) {
  return JSON.stringify(Object.entries(settings).filter(([key]) => key.startsWith('OMC_')));
}

function childEnvOf(env, name, launcher) {
  return { ...env, OMC_SERVICE: '1', OMC_SERVICE_NAME: name, OMC_SERVICE_LAUNCHER: launcher };
}

/** Resolves after `ms`, or at once when `signal` aborts; the timer and the listener are released then, so a stop leaves nothing running. */
function sleepUnlessAborted(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish);
  });
}

const LOG_LIMIT_BYTES = 1024 * 1024;
const DRAIN_TIMEOUT_MS = 1000;

/** Appends child output to `path`; at the limit the file moves to `<path>.1`, so the two files stay bounded. */
function childLogOf(path) {
  return (chunk) => {
    try {
      if (existsSync(path) && statSync(path).size + chunk.length > LOG_LIMIT_BYTES) renameSync(path, `${path}.1`);
      appendFileSync(path, chunk);
    } catch {
      // A log that cannot be written must not stop the service.
    }
  };
}

/** Waits until the child's output pipes have closed, so its last lines reach the log; a grandchild that holds a pipe ends the wait after DRAIN_TIMEOUT_MS. */
async function drainOutput(child) {
  const closed = Promise.all(
    [child.stdout, child.stderr].map(
      (stream) =>
        new Promise((resolve) => {
          if (stream.destroyed) resolve();
          else stream.once('close', resolve);
        }),
    ),
  );
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, DRAIN_TIMEOUT_MS);
  });
  await Promise.race([closed, timeout]);
  clearTimeout(timer);
}

const digitsOf = (text) => (text.match(/^\d+/)?.[0] ?? '0').replace(/^0+(?=\d)/, '');

function compareDigits(a, b) {
  if (a.length !== b.length) return a.length < b.length ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

function comparePrereleaseIdentifier(a, b) {
  const aNumeric = /^\d+$/.test(a);
  const bNumeric = /^\d+$/.test(b);
  if (aNumeric && bNumeric) return compareDigits(digitsOf(a), digitsOf(b));
  if (aNumeric) return -1;
  if (bNumeric) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Semver precedence: the numeric core, then a release above its prereleases; build metadata is ignored. */
function compareVersions(a, b) {
  const parse = (text) => {
    const bare = text.replace(/^v/, '').split('+', 1)[0];
    const hyphen = bare.indexOf('-');
    return {
      core: (hyphen === -1 ? bare : bare.slice(0, hyphen)).split('.'),
      pre: hyphen === -1 ? [] : bare.slice(hyphen + 1).split('.'),
    };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < 3; i += 1) {
    const delta = compareDigits(digitsOf(x.core[i] ?? '0'), digitsOf(y.core[i] ?? '0'));
    if (delta !== 0) return delta;
  }
  if (x.pre.length === 0 || y.pre.length === 0) {
    if (x.pre.length === y.pre.length) return 0;
    return x.pre.length === 0 ? 1 : -1;
  }
  for (let i = 0; i < Math.min(x.pre.length, y.pre.length); i += 1) {
    const delta = comparePrereleaseIdentifier(x.pre[i], y.pre[i]);
    if (delta !== 0) return delta;
  }
  if (x.pre.length === y.pre.length) return 0;
  return x.pre.length < y.pre.length ? -1 : 1;
}

/** The version of the code at `root` when it is usable (bridge/cli.cjs and a package.json with a version), else null. */
function usableVersion(root) {
  if (!existsSync(join(root, 'bridge', 'cli.cjs'))) return null;
  const pkg = readJson(join(root, 'package.json'));
  return typeof pkg?.version === 'string' && pkg.version !== '' ? pkg.version : null;
}

function listEntries(dir) {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/**
 * The code the service runs now, as {version, root}, or null when there is no usable code. In order: the root announced in
 * daemon-code.json when its package.json still has the announced version; the npm package recorded at install; the newest
 * version in the plugin cache.
 */
function chooseRoot(name, env) {
  const announced = readJson(daemonCodeFileOf(env));
  if (
    isRecord(announced) &&
    typeof announced.root === 'string' &&
    typeof announced.version === 'string' &&
    isAbsolute(announced.root) &&
    usableVersion(announced.root) === announced.version
  ) {
    return { version: announced.version, root: announced.root };
  }
  const install = readJson(join(servicesDirOf(env), `${name}.install.json`));
  if (isRecord(install) && typeof install.npmRoot === 'string' && isAbsolute(install.npmRoot)) {
    const version = usableVersion(install.npmRoot);
    if (version !== null) return { version, root: install.npmRoot };
  }
  const base = pluginBaseOf(env);
  let best = null;
  for (const entry of listEntries(base)) {
    const root = join(base, entry);
    const version = usableVersion(root);
    if (version !== null && (best === null || compareVersions(version, best.version) > 0)) best = { version, root };
  }
  return best;
}

/** Birth of a Darwin process from kern.proc.pid, the same token the team owner records; null when it cannot be read. */
function darwinBirth(pid) {
  try {
    const raw = execFileSync('/usr/sbin/sysctl', ['-b', `kern.proc.pid.${pid}`], {
      maxBuffer: 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: PROBE_TIMEOUT_MS,
    });
    if (raw.length < 16) return null;
    const seconds = raw.readBigUInt64LE(0);
    const micros = raw.readBigUInt64LE(8);
    if (seconds < 946684800n || seconds > BigInt(Math.floor(Date.now() / 1000) + 86400) || micros >= 1000000n) return null;
    return `${seconds}:${micros}`;
  } catch {
    return null;
  }
}

/**
 * The start identity of a process, in the form that `omc service status` compares with the record: the same token as
 * processStartIdentityForPlatform in src/team/team-owner-epoch.ts. Null when it cannot be read.
 */
function processStartIdentity(pid) {
  try {
    if (process.platform === 'linux') {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const ticks = stat.slice(stat.lastIndexOf(')') + 2).trim().split(/\s+/)[19];
      return ticks ? `linux:${ticks}` : null;
    }
    if (process.platform === 'win32') {
      const command = `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`;
      const ticks = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: PROBE_TIMEOUT_MS,
      }).trim();
      return /^[1-9]\d*$/.test(ticks) ? `win32:${ticks}` : null;
    }
    if (process.platform === 'darwin') {
      const birth = darwinBirth(pid);
      if (birth !== null) return `darwin:${birth}`;
    }
    const started = execFileSync('ps', ['-o', 'lstart=', '-p', String(pid)], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: PROBE_TIMEOUT_MS,
    }).trim();
    if (!started) return null;
    if (process.platform !== 'darwin') return `${process.platform}:${started}`;
    const startedAtMs = Date.parse(started);
    return Number.isFinite(startedAtMs) ? `darwin:${Math.floor(startedAtMs / 1000)}:0` : null;
  } catch {
    return null;
  }
}

/** Adds a failure and reports whether it is the sixth within the window. */
function recordFailure(state, reason, at) {
  const kept = state.failures.filter((stamp) => at - Date.parse(stamp) < FAILURE_WINDOW_MS);
  state.failures = [...kept, new Date(at).toISOString()];
  state.reason = reason;
  return state.failures.length >= FAILURE_LIMIT;
}

/**
 * Runs the service in the foreground and returns the exit status. `deps` carries env, sleep(ms, signal) → Promise that ends
 * early when `signal` aborts, out and err, and platform (default process.platform), which decides where the child's output goes.
 * With --which it prints the code that would run and returns 0, or returns 1 when there is none; nothing is started or written.
 */
export async function runLaunch(argv, deps) {
  const { env: processEnv, sleep, out, err } = deps;
  const [name, ...given] = argv;
  if (!Object.hasOwn(SERVICES, name)) {
    err(`usage: launch.mjs <${Object.keys(SERVICES).join('|')}> [--which] [--restart-self] [--env-file <path>] [child arguments]\n`);
    return 2;
  }
  const envFileAt = given.indexOf('--env-file');
  if (envFileAt !== -1 && given[envFileAt + 1] === undefined) {
    err('--env-file takes a path\n');
    return 2;
  }
  // The unit's environment with the environment file merged over it. settings.json is read over it at every start.
  const recorded = envFileAt === -1 ? processEnv : { ...processEnv, ...readEnvFile(given[envFileAt + 1]) };
  const rest = envFileAt === -1 ? given : given.filter((_, index) => index !== envFileAt && index !== envFileAt + 1);
  const which = rest.includes('--which');
  const restartSelf = rest.includes('--restart-self');
  const childArgs = rest.filter((arg) => arg !== '--which' && arg !== '--restart-self');
  if (which) {
    const found = chooseRoot(name, { ...recorded, ...(settingsEnvOf(recorded, name) ?? {}) });
    if (found === null) return 1;
    out(`${JSON.stringify({ version: found.version, root: found.root })}\n`);
    return 0;
  }
  if (childArgs.length > 0 && name !== 'event-watch') {
    err(`${name} takes no arguments after its name\n`);
    return 2;
  }

  const launcher = fileURLToPath(import.meta.url);
  const logToFile = (deps.platform ?? process.platform) === 'win32';
  const statePath = join(servicesDirOf(recorded), `${name}.json`);
  const state = readState(statePath);
  Object.assign(state, {
    pid: process.pid,
    start_identity: processStartIdentity(process.pid),
    started_at: nowIso(),
    stopped_at: null,
    gave_up_at: null,
  });
  writeJsonAtomic(statePath, state);

  const fail = (reason) => {
    const gaveUp = recordFailure(state, reason, Date.now());
    writeJsonAtomic(statePath, state);
    return gaveUp;
  };
  const giveUp = (env) => {
    state.gave_up_at = nowIso();
    writeJsonAtomic(statePath, state);
    const notifier = chooseRoot(name, env);
    if (notifier !== null) {
      spawnSync(process.execPath, [join(notifier.root, 'bridge', 'cli.cjs'), 'service', 'notify-gave-up', name], {
        env: childEnvOf(env, name, launcher),
        stdio: 'ignore',
        timeout: NOTIFY_TIMEOUT_MS,
        windowsHide: true,
      });
    }
    return 0;
  };

  let current = null;
  let stopping = false;
  const stopRequest = new AbortController();
  const onTerm = () => {
    if (stopping) return;
    stopping = true;
    state.stopped_at = nowIso();
    writeJsonAtomic(statePath, state);
    if (current !== null) current.kill('SIGTERM');
    stopRequest.abort();
  };
  // Resolves true when the pause ends, false when the service is asked to stop during it; a stop also ends the timer.
  const pause = async (ms) => {
    await sleep(ms, stopRequest.signal);
    return !stopping;
  };

  process.on('SIGTERM', onTerm);
  try {
    let last = null;
    let settings = {};
    let unreadable = false;
    for (;;) {
      if (stopping) return 0;
      // settings.json is read at every start and its values win. Only its OMC_* part decides whether the child restarts.
      const before = omcTextOf(settings);
      const read = settingsEnvOf(recorded, name);
      if (read === null) {
        if (!unreadable) err('settings.json could not be read; the last values stay\n');
        unreadable = true;
      } else {
        settings = read;
        unreadable = false;
      }
      const changed = omcTextOf(settings) !== before;
      const env = { ...recorded, ...settings };

      const sw = SWITCH[name];
      if (sw !== undefined && settings[sw] !== '1') {
        // recover runs once per start, so a switch that is off ends it with 0. event-watch is checked again every 30 s.
        if (name === 'recover') {
          Object.assign(state, { last_exit: 0, last_exit_at: nowIso() });
          writeJsonAtomic(statePath, state);
          return 0;
        }
        if (!(await pause(SWITCH_POLL_MS))) return 0;
        continue;
      }

      const found = chooseRoot(name, env);
      if (found === null) {
        if (fail('no usable code')) return giveUp(env);
        if (!restartSelf) return 1;
        if (!(await pause(RESTART_DELAY_MS))) return 0;
        continue;
      }
      // The same version after 75 is a failure, unless settings.json changed: then the child asked for the new values.
      if (last !== null && last.code === SERVICE_RESTART_EXIT && found.version === last.version && !changed) {
        if (fail(`version ${found.version} is still the newest code after a request for newer code`)) return giveUp(env);
        if (!(await pause(RESTART_DELAY_MS))) return 0;
      }

      state.version = found.version;
      writeJsonAtomic(statePath, state);
      const child = spawn(process.execPath, [join(found.root, 'bridge', 'cli.cjs'), ...SERVICES[name], ...childArgs], {
        env: childEnvOf(env, name, launcher),
        stdio: logToFile ? ['ignore', 'pipe', 'pipe'] : 'inherit',
        windowsHide: true,
      });
      if (logToFile) {
        const log = childLogOf(join(servicesDirOf(recorded), `${name}.log`));
        child.stdout.on('data', log);
        child.stderr.on('data', log);
      }
      current = child;
      const exit = await new Promise((resolve) => {
        child.once('error', () => resolve({ code: null, signal: null }));
        child.once('exit', (code, signal) => resolve({ code, signal }));
      });
      current = null;
      if (logToFile) await drainOutput(child);
      state.last_exit = exit.code;
      state.last_exit_at = nowIso();
      writeJsonAtomic(statePath, state);
      if (stopping) return 0;

      last = { code: exit.code, version: found.version };
      if (exit.code === 0) return 0;
      if (exit.code === SERVICE_RESTART_EXIT) continue;
      if (exit.code === SERVICE_BUSY_EXIT) {
        if (!(await pause(BUSY_DELAY_MS))) return 0;
        continue;
      }
      const reason = exit.code === null ? `stopped by ${exit.signal ?? 'a start error'}` : `exited with code ${exit.code}`;
      if (fail(reason)) return giveUp(env);
      if (!restartSelf) return exit.code ?? 1;
      if (!(await pause(RESTART_DELAY_MS))) return 0;
    }
  } finally {
    process.off('SIGTERM', onTerm);
  }
}

// import.meta.url is the real path of this file, so argv[1] is compared through realpath: a symlinked services or script
// directory on the path is still the entry.
function isEntry() {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (isEntry()) {
  process.exitCode = await runLaunch(process.argv.slice(2), {
    env: process.env,
    sleep: sleepUnlessAborted,
    out: (text) => process.stdout.write(text),
    err: (text) => process.stderr.write(text),
  });
}
