#!/usr/bin/env node
'use strict';
// Session launcher for an account pool in login mode: the session uses the subscription login of Claude Code and reaches Anthropic through the
// local gateway of the profile (accountPool.enabled). Usage: OMC_PROVIDER_PROFILE=<profile> node provider-accounts-launch.cjs [claude arguments].
// --resume-on <account id> --session <session id> resumes a session on that account: the session is pinned to it and selected on it, and claude
// gets --resume <session id>. With the process transport the child gets the account token in its environment and no gateway starts; with the
// gateway transport the session goes through the gateway as usual.
//
// The launcher never reads an account key: the gateway holds the keys and the session gets only the gateway address and the client token as a
// header (ANTHROPIC_CUSTOM_HEADERS). The copy of the settings holds that token, so it is written 0600 under the accounts state directory, never next
// to the user's files and never printed. The gateway is started on demand (`provider-proxy.mjs start` is idempotent).
//
// Steps: profile (ProfileError ends the start), subscription-mode checks (the API key, auth token and OAuth variables leave the child environment;
// an apiKeyHelper in the user settings or in --settings ends the start, it turns the login off), gateway start, client token read (no gateway: exit 3),
// settings copy with the account keys added, `claude` with the copy, the child environment without the three credential variables.
//
// Exit codes: 2 bad configuration or usage, 3 no gateway or cannot prepare the copy, 127 `claude` cannot be started, otherwise the exit code of
// `claude` (128 + signal number after a signal).
const { chmodSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } = require('node:fs');
const { spawn, spawnSync } = require('node:child_process');
const { homedir } = require('node:os');
const { basename, join } = require('node:path');
const SIGNAL_NUMBERS = require('node:os').constants.signals;
const { ProfileError, accountsOf, loadProfile, statePath } = require('./lib/profile.cjs');
const accounts = require('./lib/accounts.cjs');
const { keySourcesOf, obtainKey } = require('./lib/key-source.cjs');
const { configDirOf } = require('./lib/env.cjs');
const { mask } = require('./lib/redact.cjs');
const settingsLib = require('./lib/settings.cjs');
const { proxyDir, readClient } = require('./lib/proxy-state.cjs');

// Variables that take precedence over the subscription login (an API key, an auth token, an OAuth token): removed from the child environment.
const CREDENTIAL_VARIABLES = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'];
const SESSION_COPY_MAX_AGE_MS = 86400_000;

const fail = (code, text) => { console.error(`provider-accounts-launch: ${mask(text)}`); process.exit(code); };
const resume = takeResume(process.argv.slice(2));
const argv = resume.rest;

// --resume-on <account id> and --session <session id>: both or neither. The two pairs leave the list; the rest is what claude gets.
function takeResume(list) {
  const on = list.indexOf('--resume-on');
  const at = list.indexOf('--session');
  if (on < 0 && at < 0) return { account: null, session: null, rest: list };
  const valueAt = (i) => (i >= 0 && i + 1 < list.length && !list[i + 1].startsWith('--') ? list[i + 1] : null);
  const account = valueAt(on);
  const session = valueAt(at);
  if (account === null || session === null) fail(2, '--resume-on and --session take an account id and a session id together; start aborted');
  return { account, session, rest: list.filter((_, i) => ![on, on + 1, at, at + 1].includes(i)) };
}

let loaded;
try {
  loaded = loadProfile(process.env);
} catch (e) {
  if (e instanceof ProfileError) fail(e.exit, `${e.message}; start aborted`);
  throw e;
}
const profile = loaded.profile;
if (!profile.accountPool.enabled) fail(2, `the account pool is off in profile ${profile.name} (accountPool.enabled); start aborted`);
if (resume.account !== null) {
  if (!accounts.sessionName(resume.session)) fail(2, '--session is not a valid session id; start aborted');
  if (!accountsOf(profile).some((entry) => entry.id === resume.account)) fail(2, `account ${resume.account} is not in profile ${profile.name}; start aborted`);
}

// Reads a settings file as an object; null when the file does not exist. The user settings (the config directory of the host) and the --settings
// file must not carry an apiKeyHelper: it turns the login off.
function readSettingsObject(file, label) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return null;
    fail(2, `${label} cannot be read; start aborted`);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    fail(2, `${label} is not a JSON object; start aborted`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) fail(2, `${label} is not a JSON object; start aborted`);
  return data;
}
const userSettings = readSettingsObject(join(configDirOf(process.env, homedir()), 'settings.json'), 'the user settings file');
if (userSettings && userSettings.apiKeyHelper) fail(2, 'the user settings file has an apiKeyHelper, which turns the subscription login off; start aborted');

const at = argv.indexOf('--settings');
if (at >= 0 && (at + 1 >= argv.length || argv[at + 1] === '')) fail(2, '--settings has no file; start aborted');
const source = at >= 0 ? argv[at + 1] : null;
let settings = {};
if (source) {
  settings = readSettingsObject(source, 'the --settings file');
  if (settings === null) fail(2, 'the --settings file does not exist; start aborted');
  if (settings.apiKeyHelper) fail(2, 'the --settings file has an apiKeyHelper, which turns the subscription login off; start aborted');
}

// The session goes on the account: a soft pin, then the selection that writes the account of the session. A benched account is refused before
// anything is written; the selection keeps the pinned account when it is free.
function resumeOn(profile, env, account, session) {
  try {
    const found = accounts.status(profile, env, { now: Date.now() }).accounts.find((item) => item.id === account);
    if (found && found.benched.length > 0) {
      fail(3, `account ${account} is benched until ${new Date(Math.max(...found.benched.map((bench) => bench.reset))).toISOString()}; start aborted`);
    }
    accounts.pin(profile, env, { session, account, source: 'resume' });
    const pick = accounts.select(profile, env, { session });
    if (!pick.ok || pick.account !== account) fail(3, `account ${account} is not free for the session; start aborted`);
  } catch (e) {
    if (e instanceof accounts.AccountsError) fail(3, `the account pool state cannot be used: ${mask(e.message)}; start aborted`);
    throw e;
  }
}

// Runs claude with the child environment; the starter ends with the exit code of the child. cleanup runs when the child ends or cannot start.
function runChild(claude, args, env, cleanup) {
  const child = spawn(claude, args, { stdio: 'inherit', env });
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, (name) => { try { child.kill(name); } catch { /* already ended */ } });
  child.on('error', (e) => { cleanup(); fail(127, `cannot start ${claude}: ${e.code || e.message}`); });
  child.on('exit', (code, signal) => {
    cleanup();
    process.exit(code ?? (signal ? 128 + (SIGNAL_NUMBERS[signal] ?? 0) : 0));
  });
}

// --resume-on with the process transport: the child gets the token of the account in its environment, and no gateway starts. The token is read
// into memory here and never printed. Refused: an API key or an auth token in the environment, which would take precedence over the account token.
function startProcessResume(profile) {
  for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) {
    if ((process.env[name] ?? '').trim() !== '') fail(2, `${name} is set and would take precedence over the account token; start aborted`);
  }
  const entry = accountsOf(profile).find((item) => item.id === resume.account);
  const read = obtainKey(keySourcesOf(entry.key), process.env);
  if (!read.key) fail(3, mask(read.error));
  resumeOn(profile, process.env, resume.account, resume.session);
  const claude = settingsLib.resolveClaudeBinary(profile, process.env, __filename);
  if (!claude) fail(127, 'no usable claude binary (set OMC_PROVIDER_CLAUDE_BIN or profile.claudeBinary)');
  const env = {
    ...process.env,
    CLAUDE_CODE_OAUTH_TOKEN: read.key,
    CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1',
    OMC_ACCOUNTS_STATE_DIR: statePath(profile, process.env, 'accounts'),
    OMC_ACCOUNTS_PROFILE: profile.name,
  };
  delete env.OMC_ACCOUNT_POOL;
  runChild(claude, ['--resume', resume.session, ...resume.rest], env, () => {});
}

if (resume.account !== null && profile.accountPool.transport === 'process') {
  startProcessResume(profile);
  // The child runs on its own and ends the starter with its exit code; the gateway code below must not run for it.
  return;
}

// The gateway: idempotent, a running one is reported and kept. Its output goes to this terminal.
const started = spawnSync(process.execPath, [join(__dirname, 'provider-proxy.mjs'), 'start', '--profile', profile.name], { env: process.env, stdio: ['ignore', 'inherit', 'inherit'] });
if (started.status !== 0) fail(3, 'the account gateway did not start (provider-proxy start); start aborted');

const client = readClient(proxyDir(profile, process.env));
if (!client) fail(3, 'the account gateway is not running; start aborted');

const accountsDir = statePath(profile, process.env, 'accounts');
const settingsDir = join(accountsDir, 'settings');
// Copies of sessions started without --settings are removed when the child ends; a copy left by a killed starter is removed after a day.
function sweepSessionCopies() {
  let names = [];
  try { names = readdirSync(settingsDir); } catch { return; }
  for (const name of names) {
    if (!/^session-\d+\.json$/.test(name)) continue;
    try {
      if (Date.now() - statSync(join(settingsDir, name)).mtimeMs > SESSION_COPY_MAX_AGE_MS) unlinkSync(join(settingsDir, name));
    } catch { /* raced with another start */ }
  }
}

const claude = settingsLib.resolveClaudeBinary(profile, process.env, __filename);
if (!claude) fail(127, 'no usable claude binary (set OMC_PROVIDER_CLAUDE_BIN or profile.claudeBinary)');

if (resume.account !== null) resumeOn(profile, process.env, resume.account, resume.session);
mkdirSync(settingsDir, { recursive: true, mode: 0o700 });
sweepSessionCopies();
// The copy: a fixed name for --settings (a repeated start overwrites it), a per-process name without --settings.
const copy = source ? join(settingsDir, `${basename(source).replace(/\.json$/, '')}-accounts.json`) : join(settingsDir, `session-${process.pid}.json`);
try {
  const full = settingsLib.addAccountsSession(settings, {
    profile,
    baseUrl: client.baseUrl,
    port: client.port,
    token: client.token,
    accountsDir,
    guardPath: join(__dirname, 'provider-bash-guard.cjs'),
  });
  writeFileSync(copy, `${JSON.stringify(full, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  chmodSync(copy, 0o600);
} catch (e) {
  fail(3, `cannot prepare the account settings (${e.message}); start aborted`);
}

const args = [...argv];
if (at >= 0) args[at + 1] = copy;
else args.push('--settings', copy);
if (resume.account !== null) args.unshift('--resume', resume.session);

const removeSessionCopy = () => { if (!source) { try { unlinkSync(copy); } catch { /* already gone */ } } };
const env = { ...process.env, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1' };
for (const name of CREDENTIAL_VARIABLES) delete env[name];
runChild(claude, args, env, removeSessionCopy);
