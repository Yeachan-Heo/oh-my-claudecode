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
const { loadUserSwitches } = require('./lib/user-switches.cjs');

// The switches of the user's settings.json go into the environment before the first read of process.env.
loadUserSwitches(process.env);

const { mkdirSync, readFileSync, readdirSync, realpathSync, statSync, unlinkSync } = require('node:fs');
const { spawn, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { homedir } = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const SIGNAL_NUMBERS = require('node:os').constants.signals;
const { ProfileError, accountsOf, loadProfile, statePath } = require('./lib/profile.cjs');
const accounts = require('./lib/accounts.cjs');
const { keySourcesOf, obtainKey } = require('./lib/key-source.cjs');
const { claudeConfigDirEnvOf, configDirOf, isAnthropicUrl, keysNaming, withoutGatewayEnv, withoutVariables } = require('./lib/env.cjs');
const { isInlineJson, subscriptionSettingsRefusal } = require('./lib/subscription-settings.cjs');
const { mask } = require('./lib/redact.cjs');
const settingsLib = require('./lib/settings.cjs');
const { proxyDir, readClient } = require('./lib/proxy-state.cjs');
const { withAccountsLock } = require('./lib/accounts.cjs');
const { hardenWindowsExeSearch } = require('../lib/windows-search.cjs');

hardenWindowsExeSearch();

// Variables that take precedence over the subscription login (an API key, an auth token, an OAuth token): removed from the child environment.
const CREDENTIAL_VARIABLES = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN'];
// A background copy (--bg, no --settings) has no launcher to remove it: it goes once it is older than this. A copy holds the gateway client token.
const BACKGROUND_COPY_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

const fail = (code, text) => { console.error(`provider-accounts-launch: ${mask(text)}`); process.exit(code); };
const resume = takeResume(process.argv.slice(2));
const argv = resume.rest;

// --resume-on <account id> and --session <session id>: both or neither, each given once. Only the options before a `--` terminator are read: the text after
// it is the prompt for claude and reaches claude unchanged. The two pairs leave the list; the rest is what claude gets.
function takeResume(list) {
  const end = list.indexOf('--');
  const options = end < 0 ? list : list.slice(0, end);
  const tail = end < 0 ? [] : list.slice(end);
  const on = options.indexOf('--resume-on');
  const at = options.indexOf('--session');
  if (on < 0 && at < 0) return { account: null, session: null, rest: list };
  if (options.filter((item) => item === '--resume-on').length > 1 || options.filter((item) => item === '--session').length > 1) {
    fail(2, '--resume-on and --session may be given once each; start aborted');
  }
  const valueAt = (i) => (i >= 0 && i + 1 < options.length && !options[i + 1].startsWith('--') ? options[i + 1] : null);
  const account = valueAt(on);
  const session = valueAt(at);
  if (account === null || session === null) fail(2, '--resume-on and --session take an account id and a session id together; start aborted');
  return { account, session, rest: [...options.filter((_, i) => ![on, on + 1, at, at + 1].includes(i)), ...tail] };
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
// The gateway forwards to profile.baseUrl: a session routed to a foreign provider would send Claude model names there, so the upstream must be Anthropic.
if (!isAnthropicUrl(profile.baseUrl)) fail(2, `the profile ${profile.name} has a baseUrl outside Anthropic (api.anthropic.com or a subdomain of anthropic.com); start aborted`);
if (resume.account !== null) {
  if (!accounts.sessionName(resume.session)) fail(2, '--session is not a valid session id; start aborted');
  if (!accountsOf(profile).some((entry) => entry.id === resume.account)) fail(2, `account ${resume.account} is not in profile ${profile.name}; start aborted`);
}

// The settings object of a JSON text; `label` names the source in the refusal.
// A byte order mark (Windows editors) is no part of the JSON, for the user settings file and for the --settings file alike.
function parseSettingsObject(text, label) {
  let data;
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    fail(2, `${label} is not valid JSON; start aborted`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) fail(2, `${label} is not a JSON object; start aborted`);
  return data;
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
  return parseSettingsObject(text, label);
}
const userSettings = readSettingsObject(join(configDirOf(process.env, homedir()), 'settings.json'), 'the user settings file');
if (userSettings && userSettings.apiKeyHelper) fail(2, 'the user settings file has an apiKeyHelper, which turns the subscription login off; start aborted');
// The env block of a settings file is applied by Claude Code over the process environment, which the scrub below does not reach: a credential variable there
// turns the subscription login off as well. The name is printed, the value never.
const credentialEnvName = (file) => (file && file.env && typeof file.env === 'object' ? keysNaming(file.env, CREDENTIAL_VARIABLES)[0] : undefined);
if (userSettings && credentialEnvName(userSettings)) fail(2, `the user settings file sets ${credentialEnvName(userSettings)} in its env block, which turns the subscription login off; start aborted`);

// The options are the arguments before a `--` terminator: the text after it is the prompt for claude and no option (see takeResume).
const terminator = argv.indexOf('--');
const optionArgs = terminator < 0 ? argv : argv.slice(0, terminator);
// Only the separate form `--settings <file>` is read; `--settings=<file>` would skip the apiKeyHelper check, so it is refused.
if (optionArgs.some((a) => a.startsWith('--settings='))) fail(2, 'use --settings <file> with a separate argument, not --settings=<file>; start aborted');
const at = optionArgs.indexOf('--settings');
if (at >= 0 && (at + 1 >= optionArgs.length || optionArgs[at + 1] === '')) fail(2, '--settings has no file; start aborted');
const source = at >= 0 ? optionArgs[at + 1] : null;
// A --settings value that is JSON text (after white space, as Claude Code reads it) is the settings itself, not a file: it gets no copy file name of its own.
const inlineJson = source !== null && isInlineJson(source);
const fileSource = source !== null && !inlineJson ? source : null;
// The process transport checks every --settings value once, in startProcessResume (subscriptionSettingsRefusal); the checks here are those of the
// gateway copy.
const processTransport = resume.account !== null && profile.accountPool.transport === 'process';
let settings = {};
if (source && !processTransport) {
  settings = inlineJson ? parseSettingsObject(source, 'the --settings JSON') : readSettingsObject(source, 'the --settings file');
  if (settings === null) fail(2, 'the --settings file does not exist; start aborted');
  if (settings.apiKeyHelper) fail(2, 'the --settings file has an apiKeyHelper, which turns the subscription login off; start aborted');
  if (credentialEnvName(settings)) fail(2, `the --settings file sets ${credentialEnvName(settings)} in its env block, which turns the subscription login off; start aborted`);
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

// Runs claude with the child environment; the starter ends with the exit code of the child. `cleanup` names what to remove: `unstarted` when the
// child cannot start, `ended` when it ends.
function runChild(claude, args, env, cleanup) {
  let child;
  try {
    const invocation = settingsLib.starterCommand(claude, args);
    child = spawn(invocation.file, invocation.args, { stdio: 'inherit', env });
  } catch (e) { cleanup.unstarted(); fail(127, `cannot start ${claude}: ${e.message}`); }
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, (name) => { try { child.kill(name); } catch { /* already ended */ } });
  child.on('error', (e) => { cleanup.unstarted(); fail(127, `cannot start ${claude}: ${e.code || e.message}`); });
  child.on('exit', (code, signal) => {
    cleanup.ended();
    process.exit(code ?? (signal ? 128 + (SIGNAL_NUMBERS[signal] ?? 0) : 0));
  });
}

// --resume-on with the process transport: the child gets the token of the account in its environment, and no gateway starts. The token is read
// into memory here and never printed. Refused: an API key or an auth token in the environment, which would take precedence over the account token.
// The gateway keys leave the child environment (withoutGatewayEnv), and no settings file the child reads (user, local, project, --settings) may set an
// apiKeyHelper, a credential variable or a foreign base URL in its env block: Claude Code applies that block over the environment.
function startProcessResume(profile) {
  // The names match as keysNaming matches them: on win32 a variable keeps the letter case it was set with.
  for (const name of keysNaming(process.env, ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'])) {
    if ((process.env[name] ?? '').trim() !== '') fail(2, `${name} is set and would take precedence over the account token; start aborted`);
  }
  const refusal = subscriptionSettingsRefusal({ configDir: configDirOf(process.env, homedir()), projectDir: process.cwd(), settingsArgs: argv });
  if (refusal) fail(2, `${refusal}; start aborted`);
  const entry = accountsOf(profile).find((item) => item.id === resume.account);
  const read = obtainKey(keySourcesOf(entry.key), process.env);
  if (!read.key) fail(3, mask(read.error));
  const claude = settingsLib.resolveClaudeBinary(profile, process.env, __filename);
  if (!claude) fail(127, 'no usable claude binary (set OMC_PROVIDER_CLAUDE_BIN or profile.claudeBinary)');
  resumeOn(profile, process.env, resume.account, resume.session);
  // The key variables of every account of the profile leave the child environment too: the token of the leased account is the only credential it gets.
  const keyVariables = accountsOf(profile).map((item) => item.key.env).filter(Boolean);
  const configDir = configDirOf(process.env, homedir());
  const env = {
    ...withoutVariables(withoutGatewayEnv(process.env), [...keyVariables, ...CREDENTIAL_VARIABLES]),
    CLAUDE_CODE_OAUTH_TOKEN: read.key,
    CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1',
    ...claudeConfigDirEnvOf(process.env, homedir()),
    OMC_CLAUDE_CONFIG_DIR: configDir,
    OMC_ACCOUNTS_STATE_DIR: statePath(profile, process.env, 'accounts'),
    OMC_ACCOUNTS_PROFILE: profile.name,
  };
  delete env.OMC_ACCOUNTS_GUARD;
  runChild(claude, ['--resume', resume.session, ...resume.rest], env, { unstarted: () => {}, ended: () => {} });
}

if (processTransport) {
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
// A path lies in the settings directory when its directory is the same by real path (a symlinked state directory or a link to the copy name the same place).
const inSettingsDir = (path) => { try { return realpathSync(dirname(path)) === realpathSync(settingsDir); } catch { return false; } };
// A session copy belongs to the start that wrote it and is removed when that start ends; a resume gets its own copy, so it is never given one.
if (fileSource && settingsLib.SESSION_COPY_NAME.test(basename(fileSource)) && inSettingsDir(resolve(fileSource))) fail(2, 'a session copy (session-<pid>.json) is not resumed through --settings; start the session with --resume <id> and no --settings; start aborted');
// Copies of sessions started without --settings are removed when the child ends, except for a background start (--bg): the starter returns at once and the
// session lives on, so its copy stays (background-<pid>.json) until the sweep below removes it by age. A copy left by a starter that was killed is removed by the
// next start, but only when its process (the number in the name) is gone: a session that runs for days keeps its copy.
const processAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
function sweepSessionCopies() {
  let names = [];
  try { names = readdirSync(settingsDir); } catch { return; }
  for (const name of names) {
    const file = join(settingsDir, name);
    if (/^background-\d+\.json$/.test(name)) {
      try { if (Date.now() - statSync(file).mtimeMs > BACKGROUND_COPY_MAX_AGE_MS) unlinkSync(file); } catch { /* raced with another start */ }
      continue;
    }
    const match = settingsLib.SESSION_COPY_NAME.exec(name);
    if (!match || processAlive(Number(match[1]))) continue;
    try { unlinkSync(file); } catch { /* raced with another start */ }
  }
}

const claude = settingsLib.resolveClaudeBinary(profile, process.env, __filename);
if (!claude) fail(127, 'no usable claude binary (set OMC_PROVIDER_CLAUDE_BIN or profile.claudeBinary)');

if (resume.account !== null) resumeOn(profile, process.env, resume.account, resume.session);
mkdirSync(settingsDir, { recursive: true, mode: 0o700 });
sweepSessionCopies();
// The copy: a named copy that already sits in the settings directory (the resume command of enable names it) is rewritten in place; a --settings file elsewhere gets a
// name from its file name and a hash of its full path (two files with one name in different directories get two copies); without --settings the copy is
// per process: session-<pid>.json, or background-<pid>.json for a background start.
const sourcePath = fileSource ? resolve(fileSource) : null;
const background = optionArgs.includes('--bg');
const copy = sourcePath !== null && inSettingsDir(sourcePath)
  ? sourcePath
  : fileSource
    ? join(settingsDir, `${basename(fileSource).replace(/\.json$/, '')}-${createHash('sha256').update(sourcePath).digest('hex').slice(0, 12)}-accounts.json`)
    : join(settingsDir, `${background ? 'background' : 'session'}-${process.pid}.json`);
const replacesBaseUrl = settingsLib.replacesUserBaseUrl(settings, client.baseUrl);
try {
  const full = settingsLib.addAccountsSession(settings, {
    profile,
    baseUrl: client.baseUrl,
    port: client.port,
    token: client.token,
    accountsDir,
    proxyDir: proxyDir(profile, process.env),
    guardPath: join(__dirname, 'provider-bash-guard.cjs'),
  });
  withAccountsLock(accountsDir, () => settingsLib.writeSettingsCopy(copy, full));
} catch (e) {
  fail(3, `cannot prepare the account settings (${e.message}); start aborted`);
}

// The user's ANTHROPIC_BASE_URL is replaced by the gateway address for this session; the copy keeps the value, and disable writes it back.
if (replacesBaseUrl) console.error('provider-accounts-launch: ANTHROPIC_BASE_URL of the --settings file is replaced by the account gateway; the value is kept in the copy and restored by disable');
// The name of the copy of a start without --settings: enable needs it to name the session (the copy is removed when the start ends).
if (!fileSource) console.error(`provider-accounts-launch: settings copy of this session: ${copy}`);

const args = [...argv];
// Without --settings the copy flag goes before a `--` terminator: after it, claude reads --settings as prompt text and the session loses the gateway.
if (at >= 0) args[at + 1] = copy;
else args.splice(terminator < 0 ? args.length : terminator, 0, '--settings', copy);
if (resume.account !== null) args.unshift('--resume', resume.session);

// The copy of a session without --settings goes when the child ends; a background start keeps it (the session may read it later). A child that never
// started leaves no session behind, so its copy goes in every case.
const removeSessionCopy = () => { if (!fileSource && !background) { try { unlinkSync(copy); } catch { /* already gone */ } } };
const removeUnstartedCopy = () => { if (!fileSource) { try { unlinkSync(copy); } catch { /* already gone */ } } };
const configDir = configDirOf(process.env, homedir());
const env = withoutVariables({ ...process.env, CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1', ...claudeConfigDirEnvOf(process.env, homedir()), OMC_CLAUDE_CONFIG_DIR: configDir }, CREDENTIAL_VARIABLES);
runChild(claude, args, env, { unstarted: removeUnstartedCopy, ended: removeSessionCopy });
