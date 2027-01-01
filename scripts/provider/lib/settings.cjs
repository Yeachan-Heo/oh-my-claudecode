'use strict';
// Settings for a provider session or worker: the --settings copy (env block, key helper,
// permissions, guard hook), the shim directory that puts a `claude` wrapper first on PATH,
// the key-helper command, worker argument rewriting and copy cleanup, and the project
// settings of the worker directory (what restricts only is carried into the copy), and the
// question whether any settings source holds a Read deny or ask rule (the instruction pre-read reads
// no import then).

const { spawnSync } = require('node:child_process');
const { accessSync, chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } = require('node:fs');
const { homedir, userInfo } = require('node:os');
const { basename, delimiter, dirname, isAbsolute, join, resolve, win32: win32Path } = require('node:path');
const { ProfileError, accountsOf, stateDirOf, WORKER_TOOLS, expandHome } = require('./profile.cjs');
const { executorEnv, providerEnv } = require('./env.cjs');
const { canonicalPath, canonicalPattern, escapeGlob, parentOf, pathWithin, physicalPath } = require('./pathform.cjs');

const DEFAULT_HELPER = join(__dirname, '..', 'provider-key-helper.cjs');
// Monitor and PowerShell run their `command` the way Bash does, so the guard judges them by the same command rules (provider-bash-guard.cjs COMMAND_TOOLS).
// mcp__ tools are matched as well; the guard checks their text arguments for credential files and protected paths (mcpArgumentReason in provider-bash-guard.cjs).
const GUARD_MATCHER = 'Bash|Monitor|PowerShell|Edit|Write|MultiEdit|NotebookEdit|Read|Grep|Glob|mcp__.*';
const EXECUTOR_TOOLS = WORKER_TOOLS.join(',');
const SHIM_NAME_RE = /^[A-Za-z0-9._-]+$/;

const COMMAND_NAMES = Object.freeze([
  'provider-launch',
  'provider-worker',
  'provider-team',
  'provider-task',
  'provider-slot-hold',
  'provider-local-service',
  'provider-accounts-launch',
  'provider-local-service',
  'provider-quota',
  'provider-quota-guard',
  'provider-proxy',
  'provider-advisor',
]);

// Copies of --settings files written per start: session copies end with "-provider.json",
// worker and doctor copies start with their role prefix. Other files in the directory are left alone.
// The system-prompt append files of the worker starts (mode 600, one per start) join the copies.
// The role-prefix and the append-file alternatives are anchored to the start of the name, so an
// unrelated file that merely carries a shape in its middle is left alone.
const COPY_PATTERN = /^(?:provider|worker|doctor|task)-.*\.json$|^worker-prompt-.*\.txt$|-provider\.json$/;

const GIT_RULE = 'Do not use `git config` with a write, or `git remote add|set-url|remove|rename|prune`: in a linked worktree they write the shared `.git/config` and change the commit author and the remotes of the repository in every worktree.';

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

// Command for apiKeyHelper: the helper reads the profile named in the command, so the profiles file
// path is passed through the environment of the helper itself (no dependence on the caller's env).
function keyHelperCommand(profile, env = process.env, helperPath = DEFAULT_HELPER) {
  const file = profile.file ?? env.OMC_PROVIDER_PROFILES_FILE;
  const prefix = file ? `env OMC_PROVIDER_PROFILES_FILE=${shellQuote(file)} ` : '';
  return `${prefix}${shellQuote(process.execPath)} ${shellQuote(helperPath)} --profile ${shellQuote(profile.name)}`;
}

// Key read through the helper, in memory only. The result never includes a path or the key in an error.
function readKey(profile, env = process.env, helperPath = DEFAULT_HELPER) {
  const childEnv = { ...env };
  if (profile.file) childEnv.OMC_PROVIDER_PROFILES_FILE = profile.file;
  const run = spawnSync(process.execPath, [helperPath, '--profile', profile.name], {
    stdio: ['ignore', 'pipe', 'ignore'],
    env: childEnv,
    encoding: 'utf8',
    timeout: 15000,
  });
  if (run.error) return { error: 'API key helper cannot be started; start aborted, claude was not launched' };
  if (run.status !== 0 || !run.stdout) {
    return { error: 'no usable provider API key (file missing, empty, or with whitespace inside); start aborted, claude was not launched' };
  }
  return { key: run.stdout };
}

// PreToolUse guard command. If the guard is missing or fails, the tool call is denied (fail-closed). `assignments` are environment assignments
// in front of the guard process only (the account marker of an account worker).
function guardCommand(guardPath, assignments = '') {
  const deny = JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: 'Provider Bash guard is unavailable or exited with an error; the command is blocked (fail-closed).',
    },
  });
  const inner = `P=${shellQuote(guardPath)}; if [ -f "$P" ]; then ${assignments}${shellQuote(process.execPath)} "$P" || printf '%s\\n' ${shellQuote(deny)}; else printf '%s\\n' ${shellQuote(deny)}; fi`;
  return `/bin/sh -c ${shellQuote(inner)}`;
}

function shimDir(profile, env = process.env, kind = 'session') {
  const override = typeof env.OMC_PROVIDER_SHIM_DIR === 'string' && env.OMC_PROVIDER_SHIM_DIR.trim() !== '' ? env.OMC_PROVIDER_SHIM_DIR : null;
  if (override) return resolve(expandHome(override));
  return join(stateDirOf(profile, env), kind === 'worker' ? 'shims-worker' : 'shims');
}

function shimBody(name, target) {
  return [
    '#!/bin/sh',
    `# Generated provider shim "${name}". Do not edit; rewritten on every start.`,
    `T=${shellQuote(target)}`,
    `[ -f "$T" ] || { echo "provider shim ${name}: target missing; start aborted" >&2; exit 3; }`,
    `exec ${shellQuote(process.execPath)} "$T" "$@"`,
    '',
  ].join('\n');
}

// The Windows counterpart of shimBody: cmd.exe runs it for `name` on the PATH, and it starts the same node with the same target and every argument.
// Paths are double-quoted; a % in a path is doubled, because cmd expands %name% inside a batch file. Lines end in CRLF, as cmd reads them.
// The file is written as UTF-8, so chcp 65001 comes before any non-ASCII text: cmd reads the file in the console code page otherwise.
// The marker line sits within the first 200 bytes, where resolveClaudeBinary looks for it.
function shimCmdBody(name, target) {
  const quoted = (value) => `"${String(value).replace(/%/g, '%%')}"`;
  return [
    '@echo off',
    'chcp 65001 >nul',
    `rem Generated provider shim "${name}". Do not edit; rewritten on every start.`,
    `if not exist ${quoted(target)} (echo provider shim ${name}: target missing; start aborted 1>&2 & exit /b 3)`,
    `${quoted(process.execPath)} ${quoted(target)} %*`,
    'exit /b %ERRORLEVEL%',
    '',
  ].join('\r\n');
}

// Writes one shim file unless it already holds `body`. It goes through a temporary file and a rename, so a shim is never read half-written.
function writeShimFile(file, body) {
  let current = null;
  try { current = readFileSync(file, 'utf8'); } catch { /* not written yet */ }
  if (current === body) return;
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, body, { mode: 0o755 });
  chmodSync(tmp, 0o755);
  renameSync(tmp, file);
}

// Writes the shims (claude, profile.shimNames, extra) and returns their directory.
// Each shim execs the target script with node after checking that the target exists (exit 3 otherwise).
// On Windows every shim also gets a <name>.cmd beside it: a bare name on the PATH resolves to the .cmd, which runs the same target.
function installShims(profile, env = process.env, { target, extra = {}, kind = 'session' } = {}) {
  const dir = shimDir(profile, env, kind);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const realTarget = realpathSync(target);
  const shims = new Map([['claude', realTarget]]);
  for (const name of profile.shimNames) shims.set(name, realTarget);
  for (const [name, source] of Object.entries(extra)) shims.set(name, realpathSync(source));
  const windows = process.platform === 'win32'; // read on each call: a test fakes the platform
  for (const [name, dest] of shims) {
    if (!SHIM_NAME_RE.test(name)) throw new ProfileError('bad_field', `shim name ${JSON.stringify(name)} must use letters, digits, dot, dash or underscore`);
    const file = join(dir, name);
    writeShimFile(file, shimBody(name, dest));
    if (windows) writeShimFile(`${file}.cmd`, shimCmdBody(name, dest));
  }
  return dir;
}

// Whether the subagent roles of the account pool are in use: the pool is on and some account lists roles. Only then the start hook
// writes the role files (OMC_PROVIDER_AGENT_ROLES, see scripts/subagent-tracker.mjs); the switch is read when the session starts.
const agentRolesOn = (profile) => profile.accountPool.enabled === true && accountsOf(profile).some((account) => Array.isArray(account.roles) && account.roles.length > 0);

// Adds everything the provider does to a session settings object: env block (provider env, markers,
// PATH with shims, optional token and prefixes), apiKeyHelper or the token itself, the executor
// permission allow-list, and the guard hook.
function addProvider(settings, opts) {
  const {
    profile,
    baseUrl = profile.baseUrl,
    helperPath = DEFAULT_HELPER,
    env = process.env,
    file,
    target,
    guardPath,
    key,
    keyInProcessEnv,
    extraShims = {},
    executor = false,
    proxyPort,
  } = opts;
  const shims = installShims(profile, env, { target, extra: extraShims });
  const next = settings && typeof settings === 'object' && !Array.isArray(settings) ? settings : {};
  const existingEnv = next.env && typeof next.env === 'object' && !Array.isArray(next.env) ? next.env : {};
  const childEnv = executorEnv(env, { profile, session: !executor }); // the child gets the filtered env, then the settings env block
  const effectiveEnv = { ...childEnv, ...existingEnv };
  const taskRoot = [effectiveEnv.OMC_PROVIDER_FILE_ROOT, effectiveEnv.OMC_TEAM_WORKTREE_PATH].find((p) => typeof p === 'string' && p);
  let pinnedTaskRoot = null;
  if (taskRoot) { try { pinnedTaskRoot = realpathSync(taskRoot); } catch { /* not resolvable: the guard keeps the configured root as written */ } }
  next.env = {
    ...existingEnv,
    ...providerEnv(profile, baseUrl),
    OMC_PROVIDER: profile.name,
    OMC_PROVIDER_SETTINGS_FILE: file,
    PATH: [shims, env.PATH || '/usr/local/bin:/usr/bin:/bin'].join(delimiter), // without a PATH in the environment: the standard POSIX search path
    ...(key ? { ANTHROPIC_AUTH_TOKEN: key } : {}),
    OMC_PROVIDER_GUARD: guardEnv(profile),
    OMC_PROVIDER_STATE_DIR: stateDirOf(profile, env),
    ...(agentRolesOn(profile) ? { OMC_PROVIDER_AGENT_ROLES: '1' } : {}),
    ...(profile.modelIdPrefixes.length ? { OMC_PROVIDER_MODEL_PREFIXES: profile.modelIdPrefixes.join(',') } : {}),
    ...(proxyPort ? { OMC_ALLOW_LOOPBACK_PROXY_PORT: String(proxyPort) } : {}),
  };
  if (pinnedTaskRoot) next.env.OMC_PROVIDER_FILE_ROOT_REAL = pinnedTaskRoot;
  else delete next.env.OMC_PROVIDER_FILE_ROOT_REAL;
  // A token in the env (file or process) makes apiKeyHelper redundant; Claude Code warns when both are set.
  if (key || keyInProcessEnv) delete next.apiKeyHelper;
  else next.apiKeyHelper = keyHelperCommand(profile, env, helperPath);
  if (executor) {
    const current = next.permissions && typeof next.permissions === 'object' && !Array.isArray(next.permissions) ? next.permissions : {};
    next.permissions = { ...current, allow: [...profile.worker.tools] };
  }
  const hooks = next.hooks && typeof next.hooks === 'object' ? next.hooks : {};
  const existing = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : [];
  hooks.PreToolUse = [...existing, { matcher: GUARD_MATCHER, hooks: [{ type: 'command', command: guardCommand(guardPath), timeout: 10 }] }];
  next.hooks = hooks;
  return next;
}

// The env keys of an account session: the launcher writes them, the disable of a settings copy removes them. ANTHROPIC_CUSTOM_HEADERS is handled
// by its own rule (the token header is one newline-separated line of the header block, the user's lines stay). OMC_ACCOUNTS_USER_BASE_URL is the user's
// ANTHROPIC_BASE_URL that the gateway address replaced: disable writes it back (see removeAccountsSession).
const ACCOUNT_ENV_KEYS = ['ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS', 'OMC_ACCOUNT_POOL', 'OMC_ALLOW_LOOPBACK_PROXY_PORT', 'OMC_ACCOUNTS_STATE_DIR', 'OMC_ACCOUNTS_PROFILE', 'OMC_ACCOUNTS_GUARD', 'OMC_ACCOUNTS_USER_BASE_URL'];
const TOKEN_HEADER = 'x-omc-accounts-token:';
// The header lines of an env value without the account token line.
const userHeaderLines = (value) => (typeof value === 'string' ? value.split('\n').filter((line) => line.trim() !== '' && !line.trim().startsWith(TOKEN_HEADER)) : []);
// The guard script of this package. A copy written from another install path names the same script, so the entries are matched by its name.
const GUARD_SCRIPT = 'provider-bash-guard.cjs';
// True when a PreToolUse entry runs the guard of this package.
const isGuardEntry = (entry) => Array.isArray(entry?.hooks) && entry.hooks.some((h) => h && typeof h.command === 'string' && h.command.includes(GUARD_SCRIPT));
// The name of a session copy: the launcher writes `session-<pid>.json` for a start without --settings and removes it when that process ends.
// A background start (--bg) without --settings writes `background-<pid>.json` instead: a named copy that is kept, so it is not a session copy here.
const SESSION_COPY_NAME = /^session-(\d+)\.json$/;

// The env block of a settings object, or an empty object when it has none.
const envOf = (settings) => (settings?.env && typeof settings.env === 'object' && !Array.isArray(settings.env) ? settings.env : {});

// True when the settings hold a user ANTHROPIC_BASE_URL that an account session replaces. The address of an account copy (its pool marker is set) is not
// a user value, and an address equal to the gateway address is not one either.
function replacesUserBaseUrl(settings, baseUrl) {
  const env = envOf(settings);
  return typeof env.ANTHROPIC_BASE_URL === 'string' && env.ANTHROPIC_BASE_URL !== '' && env.ANTHROPIC_BASE_URL !== baseUrl && env.OMC_ACCOUNT_POOL !== 'anthropic';
}

// The settings copy of a Claude worker of the account pool: the caller's own settings (its last --settings, when given; claude keeps only the
// last one) with the guard hook added, and nothing else of the pool. No address and no token. The hook command carries the account marker and
// the accounts directory and OMC_ACCOUNTS_GUARD (the guard configuration of an account session, as the lead's session carries it): the guard reads them
// from its own process, because the child environment of a process transport loses the marker.
function accountWorkerSettings(settings, { guardPath, profile, accountsDir, proxyDir }) {
  const next = settings && typeof settings === 'object' && !Array.isArray(settings) ? settings : {};
  const hooks = next.hooks && typeof next.hooks === 'object' ? next.hooks : {};
  const existing = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : [];
  const guard = guardEnv(profile, accountGuardPatterns(accountsDir, proxyDir), [proxyDir], { accountSession: true });
  const assignments = `OMC_ACCOUNT_POOL=anthropic OMC_ACCOUNTS_STATE_DIR=${shellQuote(accountsDir)} OMC_ACCOUNTS_GUARD=${shellQuote(guard)} `;
  hooks.PreToolUse = [...existing.filter((entry) => !isGuardEntry(entry)), { matcher: GUARD_MATCHER, hooks: [{ type: 'command', command: guardCommand(guardPath, assignments), timeout: 10 }] }];
  next.hooks = hooks;
  return next;
}

// Adds an account session to a settings object: the env block gets the seven keys (the gateway address, the client token as a header, the pool
// marker and its port, the accounts directory, the profile name that the notice hook restarts the gateway with, the guard configuration) and the guard hook,
// plus OMC_ACCOUNTS_USER_BASE_URL when the user had a different ANTHROPIC_BASE_URL (the value is kept for disable). No model mapping, provider marker, shim
// PATH or apiKeyHelper is set; the env keys that the file already holds stay. The account key never reaches this function. The guard hook is added once:
// an earlier guard entry of the same command is replaced, so a copy that is written again keeps one.
function addAccountsSession(settings, opts) {
  const { profile, baseUrl, port, token, accountsDir, proxyDir, guardPath } = opts;
  const next = settings && typeof settings === 'object' && !Array.isArray(settings) ? settings : {};
  const before = envOf(next);
  // The user's address: the one this start replaces, or else the one an earlier account session of this copy kept (its own gateway address is not a user value).
  const userBaseUrl = replacesUserBaseUrl(next, baseUrl) ? before.ANTHROPIC_BASE_URL : (before.OMC_ACCOUNT_POOL === 'anthropic' ? before.OMC_ACCOUNTS_USER_BASE_URL : undefined);
  next.env = {
    ...before,
    // The gateway address replaces the user's ANTHROPIC_BASE_URL (the session must reach the gateway); the user's header lines stay in front of the token line.
    ANTHROPIC_BASE_URL: baseUrl,
    ANTHROPIC_CUSTOM_HEADERS: [...userHeaderLines(before.ANTHROPIC_CUSTOM_HEADERS), `${TOKEN_HEADER} ${token}`].join('\n'),
    OMC_ACCOUNT_POOL: 'anthropic',
    OMC_ALLOW_LOOPBACK_PROXY_PORT: String(port),
    OMC_ACCOUNTS_STATE_DIR: accountsDir,
    OMC_ACCOUNTS_PROFILE: profile.name,
    OMC_ACCOUNTS_GUARD: guardEnv(profile, accountGuardPatterns(accountsDir, proxyDir), [proxyDir], { accountSession: true }),
  };
  if (typeof userBaseUrl === 'string' && userBaseUrl !== '') next.env.OMC_ACCOUNTS_USER_BASE_URL = userBaseUrl;
  else delete next.env.OMC_ACCOUNTS_USER_BASE_URL;
  const hooks = next.hooks && typeof next.hooks === 'object' ? next.hooks : {};
  const command = guardCommand(guardPath);
  const existing = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : [];
  hooks.PreToolUse = [...existing.filter((entry) => !isGuardEntry(entry)), { matcher: GUARD_MATCHER, hooks: [{ type: 'command', command, timeout: 10 }] }];
  next.hooks = hooks;
  return next;
}

// Writes a settings copy (0600) through a temporary file in the same directory and a rename: a session that reads the copy while it is written never sees half of
// it. The launcher and the account command (enable, disable) both write copies this way, under the accounts lock.
function writeSettingsCopy(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  try {
    renameSync(tmp, file);
  } catch (error) {
    try { unlinkSync(tmp); } catch { /* already gone */ }
    throw error;
  }
}

// The inverse of addAccountsSession: the account keys and the guard hook are removed; the rest of the object stays. The user's ANTHROPIC_BASE_URL goes back
// when the copy kept one, and no ANTHROPIC_BASE_URL is left when the user had none. A hook list left empty is dropped.
function removeAccountsSession(settings) {
  const next = settings && typeof settings === 'object' && !Array.isArray(settings) ? settings : {};
  if (next.env && typeof next.env === 'object' && !Array.isArray(next.env)) {
    const kept = userHeaderLines(next.env.ANTHROPIC_CUSTOM_HEADERS);
    const userBaseUrl = next.env.OMC_ACCOUNTS_USER_BASE_URL;
    for (const key of ACCOUNT_ENV_KEYS) delete next.env[key];
    if (typeof userBaseUrl === 'string' && userBaseUrl !== '') next.env.ANTHROPIC_BASE_URL = userBaseUrl;
    if (kept.length > 0) next.env.ANTHROPIC_CUSTOM_HEADERS = kept.join('\n');
  }
  const hooks = next.hooks && typeof next.hooks === 'object' ? next.hooks : null;
  if (hooks && Array.isArray(hooks.PreToolUse)) {
    hooks.PreToolUse = hooks.PreToolUse.filter((entry) => !isGuardEntry(entry));
    if (hooks.PreToolUse.length === 0) delete hooks.PreToolUse;
    if (Object.keys(hooks).length === 0) delete next.hooks;
  }
  return next;
}

// The real `claude` binary: OMC_PROVIDER_CLAUDE_BIN (override, also used by tests), then
// profile.claudeBinary, then the first `claude` on PATH outside the shim directories. Returns
// null when there is none, or when it resolves to `selfPath` (the wrapper must never start itself).
// Windows PATH entries: split by node:path delimiter (';' on Windows), surrounding double quotes removed; relative and empty entries are skipped (as findWindowsCommand in scripts/lib does).
function windowsPathDirs(env) {
  return String(env.PATH || '').split(delimiter).map((d) => d.trim().replace(/^"(.*)"$/, '$1')).filter((d) => d !== '' && isAbsolute(d));
}

function resolveClaudeBinary(profile, env = process.env, selfPath = null) {
  const set = (value) => (typeof value === 'string' && value.trim() !== '' ? value.trim() : null);
  let self = null;
  try { self = selfPath ? realpathSync(selfPath) : null; } catch { /* unresolvable wrapper path */ }
  const usable = (file) => {
    try {
      accessSync(file, constants.X_OK);
      return realpathSync(file) !== self;
    } catch { return false; }
  };
  // A generated shim is never the real binary, wherever its directory is on PATH.
  // Only the first 200 bytes are read: a native claude.exe can be far larger than the shim text it is checked for.
  const isShim = (file) => {
    let fd;
    try {
      fd = openSync(file, 'r');
      const head = Buffer.alloc(200);
      const n = readSync(fd, head, 0, 200, 0);
      return head.subarray(0, n).toString('utf8').includes('Generated provider shim');
    } catch { return false; } finally { if (fd !== undefined) closeSync(fd); }
  };
  const explicit = set(env.OMC_PROVIDER_CLAUDE_BIN) ?? set(profile.claudeBinary);
  if (explicit) return existsSync(explicit) && usable(explicit) ? explicit : null;
  // Windows: PATH is ';'-separated (node's delimiter), and the program carries .exe or .cmd; the extensionless file npm writes beside a shim is a script.
  const names = process.platform === 'win32' ? ['claude.exe', 'claude.cmd'] : ['claude'];
  // Every directory is searched for the .exe before any .cmd: a .cmd in an earlier directory does not hide a .exe in a later one.
  const dirs = process.platform === 'win32' ? windowsPathDirs(env) : String(env.PATH || '').split(delimiter).filter(Boolean);
  for (const name of names) {
    for (const dir of dirs) {
      const candidate = join(dir, name);
      if (existsSync(candidate) && usable(candidate) && !isShim(candidate)) return candidate;
    }
  }
  return null;
}

// Copies of the provider launcher in its state directory: <profile>-<pid>.json, or the staging name of one. A copy older than `days` days goes
// unless its launcher is still alive (EPERM counts as alive). Other names are left alone.
const STATE_COPY_NAME = /^[A-Za-z0-9._-]+-(\d+)\.json(?:\.\d+\.tmp)?$/;
function launcherAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return Boolean(e && e.code === 'EPERM'); }
}
function sweepStateCopies(dir, days = 2) {
  const limit = Date.now() - days * 86400_000;
  let names;
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    const match = STATE_COPY_NAME.exec(name);
    if (!match || launcherAlive(Number(match[1]))) continue;
    const file = join(dir, name);
    try {
      if (statSync(file).mtimeMs < limit) unlinkSync(file);
    } catch { /* raced with another start */ }
  }
}

// Removes stale copies (older than `days` days). Only names that match COPY_PATTERN are removed.
function sweepCopies(dir, days = 2) {
  const limit = Date.now() - days * 86400_000;
  try {
    for (const name of readdirSync(dir)) {
      if (!COPY_PATTERN.test(name)) continue;
      const file = join(dir, name);
      try {
        if (statSync(file).mtimeMs < limit) unlinkSync(file);
      } catch { /* raced with another start */ }
    }
  } catch { /* directory missing */ }
}

// Worker arguments: drops --dangerously-skip-permissions, adds the git rule to the system prompt,
// sets the tool list and the dontAsk permission mode. Arguments after `--` are kept as they are.
// The setting sources of a worker are fixed here: a list passed by the caller is replaced, not
// added to, and the value of a flag written with a space goes too, so that none of them stays as a
// positional argument. Flags that would widen the worker (--add-dir, --allowedTools) go with their
// value, in the spelling with a space and in the one with an equals sign.
const CALLER_WIDENING_FLAGS = new Set(['--add-dir', '--allowedTools', '--allowed-tools']);
function workerArgs(args, profile) {
  const tools = (profile?.worker?.tools ?? WORKER_TOOLS).join(',');
  const end = args.indexOf('--');
  const options = end < 0 ? [...args] : args.slice(0, end);
  const afterEnd = end < 0 ? [] : args.slice(end);
  const clean = [];
  let gitRuleAdded = false;
  for (let i = 0; i < options.length; i++) {
    const hasValue = () => typeof options[i + 1] === 'string' && !options[i + 1].startsWith('-');
    if (options[i] === '--dangerously-skip-permissions') continue;
    if (options[i] === '--setting-sources') { if (hasValue()) i += 1; while (['user', 'project', 'local'].includes(options[i + 1])) i += 1; continue; }
    if (options[i].startsWith('--setting-sources=')) continue;
    if (CALLER_WIDENING_FLAGS.has(options[i])) { if (hasValue()) i += 1; continue; }
    if ([...CALLER_WIDENING_FLAGS].some((flag) => options[i].startsWith(`${flag}=`))) continue;
    if (options[i] === '--append-system-prompt' && typeof options[i + 1] === 'string') {
      clean.push(options[i], `${options[i + 1]}\n${GIT_RULE}`);
      gitRuleAdded = true;
      i++;
      continue;
    }
    if (options[i].startsWith('--append-system-prompt=')) {
      clean.push(`${options[i]}\n${GIT_RULE}`);
      gitRuleAdded = true;
      continue;
    }
    clean.push(options[i]);
  }
  return [
    ...clean,
    ...(gitRuleAdded ? [] : ['--append-system-prompt', GIT_RULE]),
    '--tools', tools,
    '--permission-mode', 'dontAsk',
    '--setting-sources', PROJECT_SETTING_SOURCES,
    ...afterEnd,
  ];
}
// ---- project settings of the worker directory ----
// Without --setting-sources the host loads the project settings of the directory a worker runs in
// (.claude/settings.json and .claude/settings.local.json), and list keys such as permissions.allow
// merge across files: a checked-out file could allow tools, add directories, switch the permission
// mode or point the session at other models, another provider address or other keys. workerArgs
// passes `user`, so the host loads neither file; the wrapper reads the files itself
// (projectSettingSources, projectRestrictions) and carries over what restricts only
// (addProjectRestrictions); the settings copy never lies in the work tree of the worker
// (unignoredInWorkTree).
const PROJECT_SETTING_SOURCES = 'user';
const PROJECT_SETTING_FILES = ['settings.local.json', 'settings.json']; // highest precedence first, as the host ranks the two files

// The directory of the main checkout when `dir` is a linked work tree, else null. A main checkout
// has a .git directory of its own; a linked work tree has a .git file, and git names the shared
// directory as an absolute path ending in .git.
function mainCheckoutDir(dir) {
  let entry;
  try { entry = statSync(join(dir, '.git')); } catch { return null; }
  if (entry.isDirectory()) return null;
  const r = spawnSync('git', ['rev-parse', '--git-common-dir'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  const common = r && r.status === 0 ? String(r.stdout).trim() : '';
  return isAbsolute(common) && basename(common) === '.git' ? dirname(common) : null;
}

// The project settings files of a worker that runs in `dir`, the ones the host would have loaded
// without --setting-sources user: the local and the shared file of the directory, and between them
// the local file of the main checkout when the directory is a linked work tree. Every entry names
// the directories its relative path rules count from: the directory of the file, and for the file
// of the main checkout also the directory of the worker (the same paths in the tree the worker
// works in).
function projectSettingSources(dir) {
  const sources = PROJECT_SETTING_FILES.map((name) => ({ file: join(dir, '.claude', name), dirs: [dir] }));
  const main = mainCheckoutDir(dir);
  if (main && main !== dir) sources.splice(1, 0, { file: join(main, '.claude', 'settings.local.json'), dirs: [main, dir] });
  return sources;
}

// The directory of the work tree `start` belongs to: the directory itself or the nearest one above it with a .git entry (a
// directory in a main checkout, a file in a linked work tree). Null outside any work tree.
function workTreeRootOf(start) {
  for (let dir = start; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) return dir;
    if (dirname(dir) === dir) return null;
  }
}

// The output of `git rev-parse <flag>` in `root`, trimmed; '' when git fails or prints nothing; null when git is not on PATH.
function gitRevParse(root, flag) {
  const r = spawnSync('git', ['rev-parse', flag], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  if (r.error && r.error.code === 'ENOENT') return null;
  return r.status === 0 ? String(r.stdout).trim() : '';
}

// The main checkout of the linked work tree `root` when git is not on PATH, read from the files that git would report: the
// .git file names the linked git directory (gitdir:), and that directory's commondir names the shared directory, the .git of
// the main checkout. Same result as mainCheckoutOf with git. A missing commondir (the git directory of a submodule) throws:
// without git the superproject cannot be checked, so the settings are not decided.
function mainCheckoutFromFiles(root) {
  const pointer = /^gitdir:[ \t]*(.+?)\s*$/m.exec(readFileSync(join(root, '.git'), 'utf8'));
  if (!pointer) throw new Error(`work tree ${root} has a .git file with no gitdir line; its main checkout cannot be named`);
  const gitDir = resolve(root, pointer[1]);
  let commondir;
  try {
    commondir = readFileSync(join(gitDir, 'commondir'), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`work tree ${root} keeps its git directory in ${gitDir} with no commondir; git is not on PATH, so its superproject cannot be checked`);
    throw error;
  }
  const shared = resolve(gitDir, commondir.trim());
  if (basename(shared) !== '.git') throw new Error(`linked work tree ${root} does not name its main checkout: its shared git directory ${shared} does not end in .git (a linked work tree of a submodule is refused)`);
  return dirname(shared);
}

// The main checkout of the work tree `root` with a .git file, from git's shared directory: a linked work tree's shared
// directory is the .git of its main checkout. A submodule checkout is a main checkout of its own (its git directory is the
// shared one, under the .git/modules of its superproject), so it has no main checkout to read and gives null. A linked work
// tree of a submodule names no main checkout this way and throws, as does any other layout git cannot name. Unlike
// mainCheckoutDir, a failure is an error and not null: the caller must not decide on settings it could not see.
function mainCheckoutOf(root) {
  const common = gitRevParse(root, '--git-common-dir');
  if (common === null) return mainCheckoutFromFiles(root);
  const gitDir = gitRevParse(root, '--git-dir');
  if (!common || !gitDir) throw new Error(`work tree ${root} cannot be read by git (git rev-parse failed); make git able to read the work tree`);
  const shared = resolve(root, common);
  if (resolve(root, gitDir) === shared) {
    if (gitRevParse(root, '--show-superproject-working-tree')) return null;
    throw new Error(`work tree ${root} keeps its git directory in ${shared} and has no superproject; its main checkout cannot be named`);
  }
  if (basename(shared) !== '.git') throw new Error(`linked work tree ${root} does not name its main checkout: its shared git directory ${shared} does not end in .git (a linked work tree of a submodule is refused)`);
  return dirname(shared);
}

// The project settings files the Read gate of read-budget-preflight.mjs judges, for a session whose directories are `dirs`
// (the working directory and CLAUDE_PROJECT_DIR). Each directory counts its own files and those of the directories above it,
// up to the root of its work tree; outside a work tree only the directory itself counts. A linked work tree also brings the
// local file of its main checkout, whose relative rules count from the checkout and from the work tree. A file is listed once,
// under the directory it belongs to (the same file reached through two directories is one source). A directory counts by its
// real path (physicalPath), so a symbolic link into a work tree counts from the work tree it lies in. A submodule checkout adds
// no main checkout file. Unlike projectSettingSources, which the provider worker uses unchanged, a linked work tree whose main
// checkout cannot be named throws, and so does a linked work tree of a submodule.
function readGateSettingSources(dirs) {
  const sources = [];
  const seen = new Set();
  const add = (file, anchors) => {
    let key = resolve(file);
    try { key = realpathSync(file); } catch { /* a file that does not exist keeps its resolved path */ }
    if (seen.has(key)) return;
    seen.add(key);
    sources.push({ file, dirs: anchors });
  };
  for (const start of dirs.map((dir) => physicalPath(dir))) {
    const root = workTreeRootOf(start);
    const chain = [start];
    for (let dir = start; root && dir !== root;) {
      dir = dirname(dir);
      chain.push(dir);
    }
    for (const dir of chain) for (const name of PROJECT_SETTING_FILES) add(join(dir, '.claude', name), [dir]);
    if (root && statSync(join(root, '.git')).isFile()) {
      const main = mainCheckoutOf(root);
      if (main) add(join(main, '.claude', 'settings.local.json'), [main, root]);
    }
  }
  return sources;
}

// Rules of the file tools that take a path. A path that is neither absolute (//path) nor relative
// to the home directory (~/path) counts from the directory of the file that defines it: in a
// project file from the worker directory, in the settings copy from the directory of the copy. So
// every directory of `dirs` is written into the rule, as the //path form, and the carried rules
// keep matching the paths the rule matched in the file, whatever way the host counts relative
// forms. The anchor is the real directory (realpath, resolve when realpath fails): so a working
// directory given through a symlink anchors the rules where its files really lie. /path, ./path and path count from the directory
// itself, ../path from its parent; a pattern without a slash (*.env) matches at any depth, and so
// does a single directory segment with /** or /* behind it (the host judges such a deny or ask
// rule at any depth: Read(secrets/**) matches a directory named secrets at any depth), so both
// shapes also get the **/ form, while every other shape stays at its anchored location. A pattern
// that only names a directory (a trailing /) matches no file path at all and the semantics of the
// bare form on the host are not measured, so it is normalized to the same pattern with /** behind
// it, a form that covers the content of the directory under either reading; the normalization runs
// before every early return, so a ~/ or // rule of the same shape is normalized too. A specifier
// of * is the whole-tool rule to the host (Read(*) == Read) and comes back as written. A leading !
// is kept.
// Glob characters of a directory (braces included: the matcher judges a brace group like the host
// does at tool time) are escaped, so that the directory matches literally. A rule with
// nothing to write in comes back as it is, as the only element of the list.
const PROJECT_PATH_RULE = /^(Read|Edit|Write|MultiEdit)\(([\s\S]*)\)$/;
// The anchor and the pattern are written in the canonical spelling of pathform.cjs, so on Windows
// (the platform argument; the default is this process) a backslash directory and a backslash
// relative pattern come out as the same //C:/repo/... form for every directory.
function anchorProjectRules(rule, ...dirs) { return anchorProjectRulesFor(process.platform, rule, ...dirs); }
function anchorProjectRulesFor(platform, rule, ...dirs) {
  const m = PROJECT_PATH_RULE.exec(typeof rule === 'string' ? rule : '');
  const spec0 = m && m[2].trim();
  if (!m || !spec0) return [rule];
  // A trailing / names a directory only and matches no file path; normalized to /** before every
  // early return, so a ~/ or // rule of the same shape is normalized too (the comment above).
  const slashed = canonicalPattern(spec0, platform); // on Windows a backslash separator is a slash from here on
  const dirOnly = slashed.endsWith('/');
  const spec = dirOnly ? `${slashed.replace(/\/+$/, '')}/**` : slashed;
  const ruleOut = dirOnly ? `${m[1]}(${spec0.replace(platform === 'win32' ? /[\\/]+$/ : /\/+$/, '')}/**)` : rule;
  if (spec.startsWith('//') || spec.startsWith('~/') || !dirs.length) return [ruleOut];
  if (spec === '*') return [ruleOut]; // the host reads a * specifier like no specifier (Tool(*) == Tool): the whole-tool rule is carried as written
  const negation = spec.startsWith('!') ? '!' : '';
  const pattern = negation ? spec.slice(1) : spec;
  if (pattern.startsWith('//') || pattern.startsWith('~/')) return [ruleOut];
  const carried = new Set();
  for (const dir of dirs) {
    if (typeof dir !== 'string') continue;
    // The anchor is the real directory, so a working directory given through a symlink anchors
    // the rules where its files really lie. resolve when realpath fails (a directory that does not exist judges like before).
    let base = '';
    if (dir.length > 1) { let d; try { d = realpathSync(dir); } catch { d = platform === 'win32' ? win32Path.resolve(dir) : physicalPath(dir); } base = canonicalPath(d, platform).replace(/\/+$/, ''); }
    let rest = pattern;
    for (;;) {
      if (rest.startsWith('./')) rest = rest.slice(2);
      else if (rest.startsWith('../')) { base = parentOf(base, platform); rest = rest.slice(3); }
      else break;
    }
    if (rest.startsWith('/')) rest = rest.slice(1);
    const head = base ? `${escapeGlob(base)}/` : '/';
    // At any depth when the pattern itself has no separator but a trailing one (a start or middle
    // one pins it to the directory), or when a relative pattern is one directory segment with /**
    // or /* behind it: the host judges such a deny or ask rule at any depth (Read(secrets/**)
    // matches a directory named secrets at any depth), while a /path pattern stays at its
    // anchored location in every rule type. The host reads the pattern the way gitignore does after
    // it took off one leading ./ and a trailing /**: a name without a separator left (./x.md, x/**)
    // is at any depth.
    const hostForm = (pattern.startsWith('./') ? pattern.slice(2) : pattern).replace(/\/\*\*$/, '').replace(/\/+$/, '');
    const anyDepth = rest !== '' && (!hostForm.includes('/') || (!pattern.startsWith('/') && /^([^/]+)\/(\*\*|\*)$/.test(rest)));
    carried.add(`${m[1]}(${negation}/${head}${rest})`); // the //path form: one slash more than the absolute path
    if (anyDepth) carried.add(`${m[1]}(${negation}/${head}**/${rest})`);
  }
  return carried.size ? [...carried] : [ruleOut];
}

// A plain object (not null, not an array): the shape of a settings body and a permissions block.
// The size a settings file may have: a real settings file is a few kilobytes, so a bigger one is
// refused before it is held in memory.
const SETTINGS_FILE_LIMIT = 1024 * 1024;
// The text of one settings file for a read that must not hang or grow without bound: the file is
// opened without blocking (a FIFO without a writer would hold the open), must be a regular file
// (a FIFO, a device such as /dev/zero or a directory is refused; a link to a regular file is
// followed) and is read up to the limit. Returns null when the file does not exist; throws an
// Error that names the file and `label` otherwise.
function readSettingsText(file, label) {
  let fd;
  try { fd = openSync(file, constants.O_RDONLY | (constants.O_NONBLOCK || 0)); } catch (e) { if (e && e.code === 'ENOENT') return null; throw new Error(`${label} settings file ${file} cannot be read (${(e && e.code) || 'error'}); make it readable or remove it`); }
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`${label} settings file ${file} is not a regular file; use a plain file, not a directory, pipe or device`);
    const buffer = Buffer.alloc(SETTINGS_FILE_LIMIT + 1);
    let length = 0;
    while (length < buffer.length) {
      const n = readSync(fd, buffer, length, buffer.length - length, null);
      if (n === 0) break;
      length += n;
    }
    if (length > SETTINGS_FILE_LIMIT) throw new Error(`${label} settings file ${file} is larger than ${SETTINGS_FILE_LIMIT} bytes; shorten it`);
    return buffer.toString('utf8', 0, length);
  } catch (e) {
    if (e instanceof Error && e.message.startsWith(`${label} settings file `)) throw e;
    throw new Error(`${label} settings file ${file} cannot be read (${(e && e.code) || 'error'}); make it readable or remove it`);
  } finally { closeSync(fd); }
}
const plainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
// The deny or ask rules of one permissions block, as a list of texts. A block or a list of another
// shape, and a rule that is not text, cannot be judged: the file throws like a file that is not JSON,
// so the start is refused instead of running a worker on a Read boundary it could not judge (the
// host may read such a file another way, and a rule silently dropped could be the one that guards
// the file an import names).
function permissionsOf(data, label, file) {
  if (data.permissions === undefined) return {};
  if (!plainObject(data.permissions)) throw new Error(`${label} settings file ${file} holds a permissions block that is not an object; make permissions a JSON object or remove the block`);
  return data.permissions;
}
function ruleList(permissions, list, label, file) {
  const value = permissions[list];
  if (value === undefined) return [];
  const rules = typeof value === 'string' ? [value] : value;
  if (!Array.isArray(rules)) throw new Error(`${label} settings file ${file} holds a ${list} list that is neither a text nor a list; write it as a list of rule texts`);
  if (rules.some((rule) => typeof rule !== 'string')) throw new Error(`${label} settings file ${file} holds a ${list} rule that is not a text; write every rule as a text`);
  return rules;
}

// What restricts only, read from `sources` in their order for a worker that runs in `dir`: the deny
// rules and the ask rules (hooks are counted, never carried). A source is a file, or a { file, dirs } entry of
// projectSettingSources (the directories its relative path rules count from; a plain file counts
// from `dir`). A missing file is empty. A byte order mark is skipped and a file without content is
// no settings. A file with content that cannot be read, is not JSON or is not an object throws an
// Error whose message names the file: the caller refuses the start instead of running a worker on
// settings it could not read. Rules given as one text are one rule. The rules are carried in their
// order, duplicates included: a rule list is judged last match wins, and dropping a repeated rule
// would move the match of the rules behind it (a deny, an exemption, the same deny again would
// decide differently without the last deny). What is not carried (every element of the allow list,
// a rule that is blank, every hook group) is counted per file in `skipped`, so that it does not get lost without a
// trace: the caller prints one stderr line per file and the counts into the start row. `read` holds the
// Read rules as written, with their file, for the instruction pre-read (readRulesOf).
function projectRestrictions(sources, dir, platform = process.platform) {
  const restrictions = { deny: [], ask: [], read: [], skipped: [] };
  for (const source of Array.isArray(sources) ? sources : []) {
    const file = typeof source === 'string' ? source : source && source.file;
    if (typeof file !== 'string') continue;
    const dirs = typeof source !== 'string' && Array.isArray(source.dirs) && source.dirs.length ? source.dirs : [dir];
    let text = readSettingsText(file, 'project');
    if (text === null) continue;
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1); // the byte order mark an editor on Windows writes
    if (!text.trim()) continue; // no content: no settings
    let data;
    try { data = JSON.parse(text); } catch { throw new Error(`project settings file ${file} is not JSON; fix the JSON or remove the file`); }
    if (!plainObject(data)) throw new Error(`project settings file ${file} is not a JSON object; make the file one JSON object or remove it`);
    const dropped = { file, rules: 0, hooks: 0 };
    const permissions = permissionsOf(data, 'project', file);
    // Every element of the allow list widens the worker and is not carried: counted per file, so it
    // does not vanish without a trace.
    const allow = typeof permissions.allow === 'string' ? [permissions.allow] : Array.isArray(permissions.allow) ? permissions.allow : [];
    dropped.rules += allow.length;
    for (const list of ['deny', 'ask']) {
      for (const rule of ruleList(permissions, list, 'project', file)) {
        if (!rule.trim()) { dropped.rules += 1; continue; }
        for (const carried of anchorProjectRulesFor(platform, rule, ...dirs)) restrictions[list].push(carried);
        restrictions.read.push(...readRulesOf([rule], file));
      }
    }
    // Command hooks of a project file are never carried: the worker child holds the provider
    // credential, and a hook command of the checkout would run with it before any tool guard. Every
    // hook group (and an event whose value is not a list) is counted, so it leaves a trace.
    const hooks = plainObject(data.hooks) ? data.hooks : {};
    for (const groups of Object.values(hooks)) dropped.hooks += Array.isArray(groups) ? groups.length : 1;
    if (dropped.rules || dropped.hooks) restrictions.skipped.push(dropped);
  }
  return restrictions;
}

// The Read deny and ask rules of a rule list, kept as the text that was written with the file they
// come from. The instruction pre-read does not reproduce the matching of the host: it asks of the
// rules only what a conservative segment test can answer (see readRuleCovers in instructions.cjs),
// so every rule that might be a Read rule is kept, in any letter case, and a rule that is no text is
// kept as a rule of unreadable shape (text null): a miss would let a covered file through while a
// false hit only skips a file.
const READ_RULE = /^\s*read/i;
function readRulesOf(rules, source) {
  const list = Array.isArray(rules) ? rules : [null];
  return list.filter((rule) => typeof rule !== 'string' || READ_RULE.test(rule)).map((rule) => ({ text: typeof rule === 'string' ? rule : null, source }));
}
// The Read deny and ask rules of one settings file (label names the source in the error messages).
// The child runs with --setting-sources user, so the host judges the rules of the user settings
// file at tool time, and the host applies the managed settings file above every other level (the
// flag does not switch it off). A missing file holds none. A file that cannot be read, is not JSON or
// is not an object throws, like projectRestrictions: the start is refused instead of running a worker
// on a Read boundary it could not judge. A permissions block, a list or a rule of another shape
// throws too (see permissionsOf).
function settingsReadRules(file, label) {
  let text = readSettingsText(file, label);
  if (text === null) return [];
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1); // the byte order mark an editor on Windows writes
  if (!text.trim()) return []; // no content: no settings
  let data;
  try { data = JSON.parse(text); } catch { throw new Error(`${label} settings file ${file} is not JSON; fix the JSON or remove the file`); }
  if (!plainObject(data)) throw new Error(`${label} settings file ${file} is not a JSON object; make the file one JSON object or remove it`);
  const permissions = permissionsOf(data, label, file);
  return ['deny', 'ask'].flatMap((list) => readRulesOf(ruleList(permissions, list, label, file).filter((rule) => rule.trim()), file));
}
// The documented managed settings file of a platform: the path the host names per system (the file applies above every other level).
function systemManagedSettingsFile(env = process.env, platform = process.platform) {
  if (platform === 'darwin') return '/Library/Application Support/ClaudeCode/managed-settings.json';
  if (platform === 'win32') return join(env.ProgramW6432 || env.ProgramFiles || 'C:\\Program Files', 'ClaudeCode', 'managed-settings.json');
  return '/etc/claude-code/managed-settings.json';
}
// The managed settings file whose Read rules are read. A test or an installation passes its own path through OMC_PROVIDER_MANAGED_SETTINGS_FILE,
// which replaces the documented file here, so the Read rules of the documented path are never read by a test. The presence check (orgPolicyPaths)
// still lists the documented file and its drop-ins beside the override: it only looks for them, never at their contents, so an override never hides a system policy.
function managedSettingsFile(env = process.env) {
  const override = env.OMC_PROVIDER_MANAGED_SETTINGS_FILE;
  if (typeof override === 'string' && override.trim()) return resolve(override);
  return systemManagedSettingsFile(env);
}
// The managed settings files of the host: the file of managedSettingsFile, then every *.json file of the sibling managed-settings.d directory in name order,
// which the host merges above the base file. Hidden files (a name that starts with a dot) and names not ending in .json are ignored, as the host ignores
// them. A missing directory holds none; any other error reading it throws, so a start that cannot see every managed file is refused like one that cannot
// read the base file.
function managedSettingsFiles(env = process.env) {
  return managedFilesOf(managedSettingsFile(env));
}
// A managed settings file and the managed-settings.d drop-ins beside it (see managedSettingsFiles).
function managedFilesOf(base) {
  const dropIns = join(dirname(base), 'managed-settings.d');
  let names;
  try { names = readdirSync(dropIns); } catch (e) {
    if (e && e.code === 'ENOENT') return [base];
    throw new Error(`managed settings directory ${dropIns} cannot be read (${(e && e.code) || 'error'}); make it readable or remove it`);
  }
  return [base, ...names.filter((name) => name.endsWith('.json') && !name.startsWith('.')).sort().map((name) => join(dropIns, name))];
}
// Every path whose presence makes an organization policy source of the host exist: the documented managed settings file of the platform and the file
// of OMC_PROVIDER_MANAGED_SETTINGS_FILE when it is set (a source beside the documented one), each with its managed-settings.d drop-ins; the server-managed
// cache and the hybrid settings state of the config directory; on macOS the managed preferences plists of the domain com.anthropic.claudecode, the device
// plist then the plist of the user in a directory named after the user. Null when the macOS user name cannot form that path (empty, `.`, `..`, or with a
// slash or a NUL): the caller then cannot tell which plist applies.
function orgPolicyPaths(configDir, env = process.env, platform = process.platform, username) {
  let plists = [];
  if (platform === 'darwin') {
    if (typeof username !== 'string' || username === '' || username === '.' || username === '..' || /[/\\\0]/.test(username)) return null;
    const name = 'com.anthropic.claudecode.plist';
    plists = [`/Library/Managed Preferences/${name}`, `/Library/Managed Preferences/${username}/${name}`];
  }
  const bases = [systemManagedSettingsFile(env, platform)];
  const override = env.OMC_PROVIDER_MANAGED_SETTINGS_FILE;
  if (typeof override === 'string' && override.trim()) bases.push(resolve(override));
  return [...new Set(bases)].flatMap((base) => managedFilesOf(base)).concat(join(configDir, 'remote-settings.json'), ...hybridSettingsFiles(configDir), ...plists);
}
// Whether an organization policy source of the host exists (the paths of orgPolicyPaths, and on Windows the registry values of registryPolicyPresent). This
// module reads none of them, so the presence of one, whatever it holds, makes the caller give up its judgment of the Read rules. A check that fails counts
// as present (no permission, an unreadable directory, a name the system refuses).
const absentEntry = (e) => Boolean(e) && (e.code === 'ENOENT' || e.code === 'ENOTDIR');
function entryPresent(file) {
  try { lstatSync(file); return true; } catch (e) { return !absentEntry(e); }
}
function hybridSettingsFiles(configDir) {
  const state = join(configDir, 'state');
  let names;
  try { names = readdirSync(state); } catch (e) { if (absentEntry(e)) return []; throw e; }
  return names.filter((name) => name.startsWith('hybrid-settings') && name.endsWith('.json')).map((name) => join(state, name));
}
// The WSL rule of src/platform (isWSL): WSLENV is set, or the kernel release in /proc/version names Microsoft.
function wslHost(env, procVersion) {
  return env.WSLENV !== undefined || procVersion.toLowerCase().includes('microsoft');
}
function readProcVersion() {
  try { return readFileSync('/proc/version', 'utf8'); } catch { return ''; }
}
// The Windows policy is the JSON text of the `Settings` value under HKLM\SOFTWARE\Policies\ClaudeCode, then under the same key in HKCU (managed-settings:
// "Windows HKLM registry" and "Windows HKCU registry"). A reg.exe read gives an exit code and a listing. Microsoft documents only 0 (success) and 1 (failure,
// access denied included), so the exit code alone proves nothing: a subkey or a value counts as absent only when a read with exit code 0 lists its parent
// without it. Every other result is 'unknown', and unknown counts as present. Names of keys and values and the REG_ type names are not translated, so the
// listing is read by name, never by its messages. Each read has the time limit REG_TIMEOUT_MS; a check makes at most five reads (HKLM 2, HKCU 3).
const REG_TIMEOUT_MS = 1000;
// reg.exe names a key by its full hive name in its listing (`HKEY_LOCAL_MACHINE\SOFTWARE\Policies\Google`), so the full name is built from the key asked for.
const REG_FULL_HIVE = { HKLM: 'HKEY_LOCAL_MACHINE', HKCU: 'HKEY_CURRENT_USER' };
// One reg.exe `query` of a key without /v, which lists its values and subkeys: { path, lines }, where path is the full name of the key in lower case and lines
// the listing, or null when the read did not succeed (a spawn error, the time limit, a signal, an exit code other than 0, a hive other than HKLM or HKCU, or a
// non-empty listing that names neither the key nor one of its subkeys). reg.exe prints the key's own line only when the key holds values: a key without values
// lists a blank line and its subkeys, and a key without values or subkeys lists nothing, which with exit code 0 is an empty key. `runner` takes the arguments of
// spawnSync; the default is spawnSync, the tests pass their own.
function regListing(key, env, runner) {
  const cut = key.indexOf('\\');
  const full = cut < 0 ? undefined : REG_FULL_HIVE[key.slice(0, cut)];
  if (!full) return null;
  // The full path under the system root: a bare name would also be searched for in the working directory on Windows. No shell, no window.
  const exe = win32Path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe');
  let result;
  try {
    result = runner(exe, ['query', key], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: REG_TIMEOUT_MS, windowsHide: true });
  } catch {
    return null;
  }
  if (!result || result.error || result.signal || result.status !== 0 || typeof result.stdout !== 'string') return null;
  const lines = result.stdout.split(/\r?\n/).map((line) => line.trimEnd()).filter((line) => line !== '');
  const keyPath = (full + key.slice(cut)).toLowerCase();
  // A non-empty listing must name the key itself (its own line, before its values) or one of its subkeys (`<key path>\<name>`); anything else is another shape.
  if (lines.length && !lines.some((line) => { const low = line.toLowerCase(); return low === keyPath || low.startsWith(`${keyPath}\\`); })) return null;
  return { path: keyPath, lines };
}
// Whether `key` lists a subkey `name`: 'present' or 'absent' when the key reads, else 'unknown'. Subkeys are listed unindented, with their full path.
function registrySubkeyState(key, name, env = process.env, runner = spawnSync) {
  const listing = regListing(key, env, runner);
  if (!listing) return 'unknown';
  const child = `${listing.path}\\${name.toLowerCase()}`;
  return listing.lines.some((line) => line.toLowerCase() === child) ? 'present' : 'absent';
}
// Whether `key` holds a value `valueName`: 'present' or 'absent' when the key reads, else 'unknown'. Values are listed indented: `    name    REG_TYPE    data`.
function registryValueState(key, valueName, env = process.env, runner = spawnSync) {
  const listing = regListing(key, env, runner);
  if (!listing) return 'unknown';
  const wanted = valueName.toLowerCase();
  const found = listing.lines.some((line) => {
    const match = /^\s+(.+?)\s+REG_[A-Z0-9_]+(\s|$)/.exec(line);
    return match !== null && match[1].toLowerCase() === wanted;
  });
  return found ? 'present' : 'absent';
}
// The state of the policy under one hive. HKLM\SOFTWARE\Policies must read and list no ClaudeCode key. HKCU\SOFTWARE\Policies may not exist, so its name
// is read from HKCU\SOFTWARE one level up, which must read too. A listed ClaudeCode key is read for its Settings value.
function hivePolicyState(hive, env, runner) {
  if (hive === 'HKCU') {
    const policies = registrySubkeyState(`${hive}\\SOFTWARE`, 'Policies', env, runner);
    if (policies !== 'present') return policies;
  }
  const parent = `${hive}\\SOFTWARE\\Policies`;
  const claude = registrySubkeyState(parent, 'ClaudeCode', env, runner);
  if (claude !== 'present') return claude;
  return registryValueState(`${parent}\\ClaudeCode`, 'Settings', env, runner);
}
// Whether the Windows registry holds a policy: HKLM, then HKCU; only 'absent' from both says no. Any other state counts as present and stops the reads.
function registryPolicyPresent(env, runner) {
  return ['HKLM', 'HKCU'].some((hive) => hivePolicyState(hive, env, runner) !== 'absent');
}
// A WSL host counts as present whatever its files hold: the Windows policy chain applies there when wslInheritsWindowsSettings is set, and the docs do not
// say how WSL reaches the Windows side, so that side is not checked from here. A host that names its policy folder through CLAUDE_CODE_MANAGED_SETTINGS_PATH
// counts too (the folder is not read here). A Windows host is checked in its registry and then in its files like every other host. Nothing is kept between
// calls: a policy added during a session is seen by the next call.
function orgPolicyPresent(configDir, env = process.env, platform = process.platform, procVersion = readProcVersion(), runner = spawnSync) {
  // A Windows host is judged by its registry, not by WSLENV: Windows Terminal sets WSLENV in native Windows processes too.
  if (platform !== 'win32' && wslHost(env, procVersion)) return true;
  const policyFolder = env.CLAUDE_CODE_MANAGED_SETTINGS_PATH;
  if (typeof policyFolder === 'string' && policyFolder.trim()) return true;
  if (platform === 'win32' && registryPolicyPresent(env, runner)) return true;
  try {
    let username;
    if (platform === 'darwin') { try { username = userInfo().username; } catch { username = undefined; } }
    const paths = orgPolicyPaths(configDir, env, platform, username);
    return paths === null || paths.some(entryPresent);
  } catch {
    return true;
  }
}

// Adds the restrictions to the settings copy of the worker: the rules after the ones already there,
// in their order and duplicates included (a rule list is judged last match wins, see
// projectRestrictions). Hooks of the project files are not carried. A copy without any
// restriction in the project files stays as it was.
function addProjectRestrictions(settings, restrictions) {
  if (!restrictions.deny.length && !restrictions.ask.length) return settings;
  const permissions = settings.permissions && typeof settings.permissions === 'object' && !Array.isArray(settings.permissions) ? settings.permissions : {};
  for (const list of ['deny', 'ask']) if (restrictions[list].length) permissions[list] = [...(Array.isArray(permissions[list]) ? permissions[list] : []), ...restrictions[list]];
  settings.permissions = permissions;
  return settings;
}

// The root of the work tree that holds one of the `files` when git does not ignore that file there,
// else null (no work tree, files outside it, or ignored). Paths are compared with links resolved,
// the containment judged by pathWithin of pathform.cjs: on native Windows realpath and resolve
// return backslash paths with a drive letter, so a slash-only prefix test would call a directory
// inside the work tree outside it and skip the ignore check. The files need not exist: git judges
// a path that does not exist. `platform` (the default is this process) and `runGit` (the default
// runs git in `cwd`; it returns { status, stdout } or null) are for the tests.
function unignoredInWorkTree(files, cwd, { platform = process.platform, runGit } = {}) {
  const git = runGit ? (...args) => runGit(args, cwd) : (...args) => { try { return spawnSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; } };
  const windows = platform === 'win32';
  const resolvePath = windows ? win32Path.resolve : resolve;
  const joinPaths = windows ? win32Path.join : join;
  const dirnameOf = windows ? win32Path.dirname : dirname;
  const basenameOf = windows ? win32Path.basename : basename;
  const real = (p) => { // the path with the links of its existing part resolved
    let current = resolvePath(p);
    const tail = [];
    for (;;) {
      try { return joinPaths(realpathSync(current), ...tail); } catch (e) { if ((e && e.code !== 'ENOENT' && e.code !== 'ENOTDIR') || dirnameOf(current) === current) return joinPaths(current, ...tail); tail.unshift(basenameOf(current)); current = dirnameOf(current); }
    }
  };
  const top = git('rev-parse', '--show-toplevel');
  if (!top || top.status !== 0) return null;
  const root = real(top.stdout.trim());
  for (const file of files.filter((f) => typeof f === 'string')) {
    const target = real(file);
    if (!pathWithin(target, root, platform)) continue;
    const check = git('check-ignore', '-q', '--', file);
    if (!check || check.status !== 0) return root;
  }
  return null;
}

// Regular expression source that matches `text` literally.
const escapeRegExp = (text) => String(text).replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

// The patterns of a directory as the guard reads it: the absolute path, and the `~`, `$HOME` and `${HOME}` forms when it lies under the home directory.
function dirPatterns(dir) {
  const forms = [escapeRegExp(dir)];
  const home = (process.env.HOME || homedir()).replace(/\/+$/, '');
  if (home && dir.startsWith(`${home}/`)) {
    const rest = dir.slice(home.length);
    forms.push(escapeRegExp(`~${rest}`), escapeRegExp(`$HOME${rest}`), escapeRegExp(`\${HOME}${rest}`));
  }
  return forms;
}

// The extra patterns of an account session's guard. The gateway client token and the settings copies (which carry the same token) are named by their
// directories, in the absolute and home forms (the copies are under the accounts directory, which the guard also covers by path). A relative name is
// matched only after a `cd` to the state directory or to the accounts directory, so a project file such as src/app/accounts/settings/page.tsx or a word
// like x-client-token is ordinary work.
function accountGuardPatterns(accountsDir, proxyDir) {
  const cdTo = (dir) => `cd\\s+(?:${dirPatterns(dir).join('|')})\\s*(?:&&|;)\\s*[^;&|\\n]*?`;
  const name = '(?<![A-Za-z0-9_./-])';
  return [
    ...dirPatterns(proxyDir),
    `${cdTo(dirname(accountsDir))}${name}(?:accounts/settings/|proxy/client-token)`,
    `${cdTo(accountsDir)}${name}settings/`,
  ];
}

// The patterns of a key file in an account session: its key directory (absolute and home forms, and the relative name keys/<profile>/<id>, so a command
// that cd's there or names it is refused). The name is not matched by a basename: a key file called `token` must not refuse `grep token src`. A key file
// directly under a keys directory names no directory below it, so its relative name would be the bare word `keys`: it gets its absolute forms only.
const keyFilePatterns = (file) => {
  const at = file.lastIndexOf('/keys/');
  if (at < 0) return dirPatterns(file);
  const below = file.slice(at + '/keys/'.length, file.lastIndexOf('/'));
  if (below === '') return dirPatterns(file);
  const dir = file.slice(0, file.lastIndexOf('/'));
  return [...dirPatterns(dir), `(^|[^A-Za-z0-9_./-])${escapeRegExp(file.slice(at + 1, file.lastIndexOf('/')))}(?![A-Za-z0-9_-])`];
};

// JSON for OMC_PROVIDER_GUARD or OMC_ACCOUNTS_GUARD: the guard reads its lists from here. The patterns that protect the files of the profile are built here:
// the key file and the profiles file. A worker's guard (the executor) matches them by basename, so `~/...`, `$HOME/...` and a relative name after `cd` are
// covered too (a key file with a very generic name also blocks commands that merely contain that name). An account session is the user's own session: it
// matches the absolute and home forms of the files and the relative name of the key directory, and the file tools reach the files through protectedFiles.
// The settings copies directory is matched by name in both. Then `extra` (the account session's proxy patterns), then the configured patterns.
function guardEnv(profile, extra = [], dirs = [], { accountSession = false } = {}) {
  const derived = [];
  const files = [];
  const keyFiles = accountsOf(profile).map((entry) => entry.key.file);
  for (const file of [...keyFiles, profile.file]) {
    if (typeof file === 'string' && file) {
      if (accountSession) derived.push(...(keyFiles.includes(file) ? keyFilePatterns(file) : dirPatterns(file)));
      else derived.push(`(^|[^A-Za-z0-9_])${escapeRegExp(basename(file))}`);
      files.push(file);
    }
  }
  if (!accountSession) derived.push('worker-settings', 'git-baseline'); // the copies of the session settings and the git baselines of the workers (the integrity check reads them)
  return JSON.stringify({
    blockedCommands: profile.guard.blockedCommands,
    allowedCommands: profile.guard.allowedCommands,
    extraProtectedPatterns: [...derived, ...extra, ...profile.guard.extraProtectedPatterns],
    extraProtectedPaths: profile.guard.extraProtectedPaths,
    protectedFiles: files, // an account session: the file tools must not reach these through a parent directory
    protectedDirs: dirs, // and not through a parent or a child of these directories
  });
}

// The program and arguments that spawn starts for a claude or omc command, without a shell (so nothing is quoted). On Windows a bare name is
// looked up on the PATH of `env` (.exe first, then .cmd, as resolveClaudeBinary does). An npm .cmd shim names its package script in its text
// ("%~dp0\..\pkg\bin\x.js"): node starts that script with the arguments. A .cmd written by installShims starts the node and target it names the same way. An .exe and every program off Windows start as they are. A .cmd shim whose line passes only %* to an existing .exe other than node.exe starts that .exe with the arguments. A .cmd that
// names neither a script nor such an .exe would need cmd.exe, so it is refused, and so is a shim that cannot be read; both errors name the file.
const SHIM_SCRIPT = /"%(?:~dp0|dp0%)\\([^"]+)"/gi;
// What may follow a native .exe on its shim line: only %*. Fixed arguments before it would be lost when the .exe runs directly.
const ARGUMENTS_ONLY = /^\s*%\*\s*$/;
// The line of a .cmd written by installShims (shimCmdBody): the node and the target, both quoted, then the arguments; a % is doubled in the file.
const OWN_SHIM_LINE = /^"([^"]+)" "([^"]+)" %\*\r?$/m;
const JAVASCRIPT_SCRIPT = /\.(?:c|m)?js$/i;
const NATIVE_PROGRAM = /\.exe$/i;
const NODE_EXE = /(^|[\\/])node\.exe$/i;
function starterCommand(program, args, { platform = process.platform, env = process.env } = {}) {
  if (platform !== 'win32') return { file: program, args };
  let file = program;
  if (!/[\\/]/.test(program)) {
    // Every PATH directory is tried for .exe before any .cmd, as resolveClaudeBinary does: a .cmd in an earlier directory does not hide a .exe in a later one.
    const dirs = windowsPathDirs(env);
    file = ['.exe', '.cmd'].flatMap((ext) => dirs.map((dir) => join(dir, program + ext))).find((candidate) => existsSync(candidate)) || program;
  }
  if (!/\.cmd$/i.test(file)) return { file, args };
  let text;
  try { text = readFileSync(file, 'utf8'); } catch (e) { throw new Error(`cannot read the command shim ${file}: ${e.code || e.message}`); }
  const own = text.match(OWN_SHIM_LINE);
  if (own) {
    const target = own[2].replace(/%%/g, '%');
    if (JAVASCRIPT_SCRIPT.test(target) && existsSync(target)) return { file: own[1].replace(/%%/g, '%'), args: [target, ...args] };
  }
  for (const line of text.split(/\r?\n/)) {
    for (const match of line.matchAll(SHIM_SCRIPT)) {
      const target = resolve(dirname(file), ...match[1].split('\\'));
      if (JAVASCRIPT_SCRIPT.test(target) && existsSync(target)) return { file: process.execPath, args: [target, ...args] };
      // the native bin of a package, not the node.exe that the shim itself names; its line must pass only %*
      const rest = line.slice(match.index + match[0].length);
      if (NATIVE_PROGRAM.test(target) && !NODE_EXE.test(target) && ARGUMENTS_ONLY.test(rest) && existsSync(target)) return { file: target, args };
    }
  }
  throw new Error(`${file} names no JavaScript script or executable; it cannot start without cmd.exe`);
}

module.exports = {
  DEFAULT_HELPER,
  starterCommand,
  COMMAND_NAMES,
  COPY_PATTERN,
  EXECUTOR_TOOLS,
  GIT_RULE,
  PROJECT_SETTING_SOURCES,
  shellQuote,
  keyHelperCommand,
  readKey,
  guardCommand,
  addProvider,
  addAccountsSession,
  accountWorkerSettings,
  replacesUserBaseUrl,
  writeSettingsCopy,
  SESSION_COPY_NAME,
  removeAccountsSession,
  ACCOUNT_ENV_KEYS,
  sweepCopies,
  sweepStateCopies,
  shimDir,
  shimBody,
  installShims,
  resolveClaudeBinary,
  windowsPathDirs,
  workerArgs,
  guardEnv,
  mainCheckoutDir,
  projectSettingSources,
  readGateSettingSources,
  projectRestrictions,
  settingsReadRules,
  managedSettingsFile,
  managedSettingsFiles,
  orgPolicyPaths,
  orgPolicyPresent,
  registrySubkeyState,
  registryValueState,
  addProjectRestrictions,
  anchorProjectRules,
  anchorProjectRulesFor,
  unignoredInWorkTree,
};
