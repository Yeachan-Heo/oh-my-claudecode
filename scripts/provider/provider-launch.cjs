#!/usr/bin/env node
'use strict';
// Session launcher for a provider profile. It is used as the starter of a launcher that passes
// `--settings <file>` to `claude` (or run directly with the same arguments): it writes a copy of
// that settings file into the state directory of the profile, adds the provider environment, the key helper, a PATH
// that starts with the shims (`claude` and the Bash guard hook), and starts the real `claude` with
// the copy. The shared Claude configuration stays; only the model provider changes.
//
// A profile with a subscription account (oauth-token) is refused (exit 3): it starts through provider-accounts-launch.cjs and the gateway.
// Without a key the start is aborted (exit 3) before `claude` is called: the launcher runs the key
// helper itself (the same validation as apiKeyHelper) and keeps the key in memory only. The key goes
// into the settings copy (0600) as ANTHROPIC_AUTH_TOKEN in the env block, so a child process that
// inherits the session environment (absolute-path `claude`, `sudo -E`, a script) sends the provider
// key to the provider address and never a stored subscription login. While a local proxy of the
// profile runs, the copy carries the proxy client token instead of the key. The process environment
// drops ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN and CLAUDE_CODE_OAUTH_TOKEN.
//
// Test-only variables: OMC_PROVIDER_API_KEY_FILE, OMC_PROVIDER_BASE_URL (loopback only, only together
// with the key file), OMC_PROVIDER_MODEL_CATALOG_URL (loopback only, read by the catalog refresh) and OMC_PROVIDER_CLAUDE_BIN.
//
// Exit codes: 2 bad configuration or usage, 3 no key or no slot, 4 quota gate refusal, 6 the local model service of the profile is not
// ready (its last stderr lines follow the message), 127 `claude`
// cannot be started, otherwise the exit code of `claude` (128 + signal number after a signal).
const { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } = require('node:fs');
const { spawn } = require('node:child_process');
const SIGNAL_NUMBERS = require('node:os').constants.signals;
const { join } = require('node:path');
const { ProfileError, loadProfile, stateDirOf, subscriptionNeedsGateway, translatesModels } = require('./lib/profile.cjs');
const { startCatalogRefresh } = require('./lib/model-catalog.cjs');
const { executorEnv } = require('./lib/env.cjs');
const { mask } = require('./lib/redact.cjs');
const settingsLib = require('./lib/settings.cjs');
const { acquireSlot, releaseSlot } = require('./lib/slots.cjs');
const { gate } = require('./lib/quota.cjs');
const { resolveEndpoint } = require('./lib/proxy-state.cjs');
const localService = require('./lib/local-service.cjs');
const { hardenWindowsExeSearch } = require('../lib/windows-search.cjs');

hardenWindowsExeSearch();

const fail = (code, text) => { console.error(`provider-launch: ${mask(text)}`); process.exit(code); };
const argv = process.argv.slice(2);
const printMode = argv.includes('-p') || argv.includes('--print');
const at = argv.indexOf('--settings');
if (at < 0 || !argv[at + 1]) fail(2, 'no --settings in the launcher arguments; start aborted');

let loaded;
let endpoint;
try {
  loaded = loadProfile(process.env);
  endpoint = resolveEndpoint(loaded.profile, process.env);
} catch (e) {
  if (e instanceof ProfileError) fail(e.exit, `${e.message}; start aborted`);
  throw e;
}
const profile = loaded.profile;
// A background session (--bg) outlives this launcher, and the lease of the local service ends with the launcher. An idle stop would
// then stop the server under a running session, so --bg needs idleStopMs 0 (the service runs until `provider-local-service stop`).
if (profile.localService && argv.includes('--bg') && profile.localService.idleStopMs > 0) {
  fail(2, '--bg with localService.idleStopMs above 0 is refused: the background session outlives the launcher and its lease; set idleStopMs to 0 for --bg');
}
// A main session refuses a translated wire format by default (exit 2): the tool-use probe for a local model (docs/PROVIDER-WORKERS.md,
// "Local OpenAI-compatible endpoints") sets OMC_PROVIDER_TRANSLATED_MAIN=1 for its own session, and this launcher reads that variable here.
// Nothing records a probe result; the owner sets the variable to allow a translated main session. Background tasks and workers keep the
// translation. The variable is removed from the session by the variable allow-list.
// The fallback profile of the account pool takes over the session when the main one runs out (provider-proxy.mjs toFallback).
// Only the main profile decides whether the start needs the gateway. A broken fallback is reported with the fix that clears it. Without a running gateway
// the session starts without it; with one, the gateway may still use the copy it read at its start, and the warning says so. A translated fallback is reported too, and it counts for the translated-main rule only
// where the running gateway can switch to it.
let fallbackProfile = null;
if (profile.accountPool?.fallbackProfile) {
  const fallbackName = profile.accountPool.fallbackProfile;
  try {
    fallbackProfile = loadProfile(process.env, { name: fallbackName, file: profile.file }).profile;
  } catch (e) {
    if (!(e instanceof ProfileError)) throw e;
    const text = `fallback profile "${fallbackName}" (fallback of "${profile.name}") is unusable: ${e.message}`;
    const fix = `fix profile "${fallbackName}" or remove accountPool.fallbackProfile`;
    const note = endpoint.viaProxy
      ? `the session goes on, but the running gateway may still use the copy of "${fallbackName}" it read at its start; ${fix}, then stop and start the gateway`
      : `the session starts without it; ${fix}`;
    console.error(`provider-launch: ${mask(`${text}; ${note}.`)}`);
  }
}
if (fallbackProfile && !endpoint.viaProxy && translatesModels(fallbackProfile)) console.error(`provider-launch: fallback profile "${fallbackProfile.name}" (fallback of "${profile.name}") translates its models (wireApi): it is used only through the account gateway, which is not running; the session starts without it`);
const sessionModels = [profile, endpoint.viaProxy ? fallbackProfile : null].filter(Boolean).flatMap((p) => Object.values(p.models));
if (process.env.OMC_PROVIDER_TRANSLATED_MAIN !== '1' && sessionModels.some((entry) => entry && typeof entry === 'object' && entry.wireApi && entry.wireApi !== 'anthropic')) {
  fail(2, 'a model with wireApi other than anthropic is not allowed in the main session without OMC_PROVIDER_TRANSLATED_MAIN=1 (set by the tool-use probe for its own session); start aborted');
}
// With the account pool on, a subscription account is never written into a settings copy: without its gateway the start ends before any key is read.
if (!endpoint.viaProxy && subscriptionNeedsGateway(profile)) fail(3, 'the profile has a subscription account (oauth-token): it starts only through the account gateway; start aborted');
// A profile that translates its models is answered only through the gateway too: without a running gateway the start ends here.
if (!endpoint.viaProxy && translatesModels(profile)) fail(3, 'the profile translates its models (wireApi): it starts only through the account gateway, which is not running; start aborted');
// A background session (--bg) outlives this launcher, and the lease of the local service ends with the launcher. An idle stop would
// then stop the server under a running session, so --bg needs idleStopMs 0 (the service runs until `provider-local-service stop`).
if (profile.localService && argv.includes('--bg') && profile.localService.idleStopMs > 0) {
  fail(2, '--bg with localService.idleStopMs above 0 is refused: the background session outlives the launcher and its lease; set idleStopMs to 0 for --bg');
}
const helperPath = join(__dirname, 'provider-key-helper.cjs');
const read = settingsLib.readKey(profile, process.env, helperPath);
if (read.error) fail(3, read.error);

(async () => {
  // Quota gate after the key check and before the settings file is read: a refusal ends the start (exit 4).
  const verdict = await gate(profile, process.env, read.key);
  if (verdict.refuse) { console.error(`provider-launch: ${verdict.message}`); process.exit(verdict.code); }
  // At a running proxy the session gets the client token; the real key stays with the proxy.
  const token = endpoint.viaProxy ? endpoint.clientToken : read.key;
  const source = argv[at + 1];
  let settings;
  try {
    settings = JSON.parse(readFileSync(source, 'utf8'));
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('not an object');
  } catch (e) { fail(2, `the --settings file is not a JSON object (${e.message}); start aborted`); }
  // The copy lives in the state directory of the profile, named for the profile and this launcher's pid: parallel starts never share a file,
  // and no copy with the key is left next to the --settings file in the project.
  const copiesDir = join(stateDirOf(profile, process.env), 'copies');
  mkdirSync(copiesDir, { recursive: true, mode: 0o700 });
  const copy = join(copiesDir, `${profile.name.replace(/[^A-Za-z0-9._-]/g, '_')}-${process.pid}.json`);
  const background = argv.includes('--bg');
  // The copy holds the provider key: it is removed when the start is refused or fails, and when a session without --bg ends. A background
  // session outlives the launcher and keeps its copy after a normal end until the sweep removes it (older than two days, its launcher gone).
  const removeCopy = () => { try { unlinkSync(copy); } catch { /* not there */ } };
  const refuse = (code, text) => { removeCopy(); fail(code, text); };
  try {
    settingsLib.addProvider(settings, {
      profile,
      baseUrl: endpoint.baseUrl,
      helperPath,
      env: process.env,
      file: copy,
      target: join(__dirname, 'provider-worker.cjs'),
      guardPath: join(__dirname, 'provider-bash-guard.cjs'),
      key: token,
      proxyPort: endpoint.viaProxy ? new URL(endpoint.baseUrl).port : undefined,
    });
  } catch (e) { fail(2, `cannot prepare the provider settings (${e.message}); start aborted`); }
  // Optional Jev switches of the profile (both off by default): in print mode compaction cannot run,
  // so OMC_JEV=off; otherwise an inherited OMC_JEV keeps everything except the compaction point.
  // The value reaches the session twice: in the child process environment (explicit) and in the env block of the copy.
  const printOff = printMode && profile.launch.disableJevInPrintMode;
  const fromProcess = process.env.OMC_JEV;
  const fromFile = typeof settings.env.OMC_JEV === 'string' ? settings.env.OMC_JEV : '';
  const inherited = fromProcess === undefined || fromProcess === '' ? fromFile : fromProcess;
  // OMC_JEV_SESSION_STRICT is read the way OMC_JEV is: the process environment first, else the env block of the copy.
  const strictFromProcess = process.env.OMC_JEV_SESSION_STRICT;
  const strictFromFile = typeof settings.env.OMC_JEV_SESSION_STRICT === 'string' ? settings.env.OMC_JEV_SESSION_STRICT : '';
  const strict = String(strictFromProcess === undefined || strictFromProcess === '' ? strictFromFile : strictFromProcess).trim() === '1';
  if (printOff) settings.env.OMC_JEV = 'off';
  else if (profile.launch.jevWithoutCompaction && inherited) settings.env.OMC_JEV = settingsLib.jevWithoutCompaction(inherited, strict);
  settingsLib.sweepStateCopies(copiesDir);
  // Written under a staging name and renamed, so the copy appears whole or not at all.
  const staging = `${copy}.${process.pid}.tmp`;
  writeFileSync(staging, `${JSON.stringify(settings, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(staging, copy);
  argv[at + 1] = copy;
  const starter = settingsLib.resolveClaudeBinary(profile, process.env, __filename);
  if (!starter) refuse(127, 'no usable claude binary (set OMC_PROVIDER_CLAUDE_BIN or profile.claudeBinary)');
  // Session slot: a session started through this launcher counts toward the profile limit. Taken before the start,
  // released when the child ends, also on a start error. A bad limit value is a configuration error (2), no slot is exit 3.
  // For a background session the starter returns right after the start, so the slot is released after a few seconds:
  // the limit counts the moments of starting a background session, not their duration.
  let slot;
  try { slot = acquireSlot(profile, process.env); } catch (e) {
    if (e instanceof ProfileError) refuse(e.exit, `${e.message}; start aborted`);
    throw e;
  }
  if (!slot.ok) refuse(3, slot.reason);
  // spawn, not spawnSync: SIGTERM/SIGINT/SIGHUP sent to the launcher go to the child, and the launcher ends only after the child
  // (with its exit code or 128 + the signal number); the slot is released when the child ends. A launcher killed with SIGKILL
  // passes nothing on and leaves the child orphaned: the quota guard ends the tree at STOP.
  // A managed local model service of the profile (localService) must answer before the child starts: the start takes a lease for it,
  // and the release below (child end or start error) gives the lease back together with the slot.
  const release = () => {
    if (!background) removeCopy();
    try { releaseSlot(slot.file); } catch { /* a failed release does not change the exit code */ }
    if (profile.localService) localService.release(profile, process.env);
  };
  if (profile.localService) {
    const service = await localService.acquire(profile, process.env);
    if (!service.ok) {
      removeCopy();
      release();
      fail(6, `${service.reason}; start aborted${service.tail ? `\n${service.tail}` : ''}`);
    }
  }
  // The model catalog refresh runs detached and is bounded by its own timeout, so it never delays the start. It starts only for a start that is
  // allowed to go on: a refusal (keys, gate, slot, binary, local service) downloads nothing.
  startCatalogRefresh(process.env, stateDirOf(profile, process.env));
  let child;
  const pendingSignals = [];
  // Install the forwarding handlers before the spawn so a signal that arrives while the child is still starting cannot kill the launcher before it forwards the signal and releases the slot.
  const forwardSignal = (name) => {
    if (child) { try { child.kill(name); } catch { /* already ended */ } }
    else pendingSignals.push(name);
  };
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, forwardSignal);
  const startError = (e) => { removeCopy(); release(); fail(127, `cannot start ${starter}: ${e.code || e.message}`); };
  try {
    child = spawn(starter, argv, {
      stdio: 'inherit',
      env: executorEnv(process.env, { explicit: printOff ? { OMC_JEV: 'off' } : undefined, session: true, profile }),
    });
  } catch (e) { startError(e); }
  child.on('error', startError);
  child.on('exit', (code, signal) => {
    // A background session that did not start (a non-zero exit, or a signal: code is null) leaves no key copy behind.
    if (background && code !== 0) removeCopy();
    release();
    process.exit(code ?? (signal ? 128 + (SIGNAL_NUMBERS[signal] ?? 0) : 0));
  });
  for (const name of pendingSignals.splice(0)) forwardSignal(name);
})();
