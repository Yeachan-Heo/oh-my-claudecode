#!/usr/bin/env node
// Owner probe: can a main session with a translated model (wireApi chat-completions or responses) run tools?
// It needs a local OpenAI-compatible server with a model that supports tool calls (for example Ollama with qwen3), a
// Claude Code install, and the profile file. The agent does not run it; the owner runs it by hand:
//
//   OMC_PROVIDER_PROFILES_FILE=<file> OMC_PROVIDER_PROFILE=<name> node scripts/provider/probe-main-session-tools.cjs
//
// The probe starts the loopback proxy and the session launcher in a temporary HOME and a temporary state directory (the profile's stateDir
// is not used, so the owner's gateway is never touched), in a temporary project whose README.md has a known first line. A key file given as
// `~/...`, or a key from an environment variable, does not reach that sandbox: use an absolute key file path in the profile. Opening result: the answer holds that line. Closing result: proxy.log has at least two POST /v1/messages lines,
// the request with the tool call and the request with the tool result. Prints one JSON line with `ran` and the observations.
// Exit 0 when both results hold, 1 otherwise, 2 when the environment is not set.
'use strict';

const { spawnSync } = require('node:child_process');
const { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { ProfileError, loadProfile, stateDirOf } = require('./lib/profile.cjs');
const { usesTranslation } = require('./lib/wire.cjs');
const { hardenWindowsExeSearch } = require('../lib/windows-search.cjs');

hardenWindowsExeSearch();

const PROXY = join(__dirname, 'provider-proxy.mjs');
const LAUNCH = join(__dirname, 'provider-launch.cjs');
const MARKER = `PROBE-LINE-${Math.random().toString(16).slice(2, 10)}`;
const PROMPT = 'Read the file README.md and reply with its first line';

function main(env) {
  // Resolved here: the launcher and the proxy run in the project and the sandbox, so a relative path would not reach the file from there.
  const file = env.OMC_PROVIDER_PROFILES_FILE ? resolve(env.OMC_PROVIDER_PROFILES_FILE) : '';
  const name = env.OMC_PROVIDER_PROFILE;
  if (!file || !name) {
    process.stderr.write('probe: set OMC_PROVIDER_PROFILES_FILE and OMC_PROVIDER_PROFILE (a profile with a translated wireApi)\n');
    return 2;
  }
  const root = mkdtempSync(join(tmpdir(), 'omc-probe-main-'));
  const home = join(root, 'home');
  const project = join(root, 'project');
  mkdirSync(home, { recursive: true, mode: 0o700 });
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, 'README.md'), `${MARKER}\nsecond line\n`);
  const settings = join(root, 'settings.json');
  writeFileSync(settings, '{}\n', { mode: 0o600 });
  // Only the variables the probe needs; the key stays in the helper, read by the proxy and the launcher. The state directory is the
  // sandbox's own (a fresh one, so the proxy log starts empty and every line in it is from this run).
  const sandbox = { PATH: env.PATH, HOME: home, OMC_PROVIDER_PROFILES_FILE: file, OMC_PROVIDER_PROFILE: name, OMC_PROVIDER_STATE_DIR: join(root, 'state') };
  if (env.OMC_PROVIDER_CLAUDE_BIN) sandbox.OMC_PROVIDER_CLAUDE_BIN = env.OMC_PROVIDER_CLAUDE_BIN;
  let profile;
  try {
    profile = loadProfile(sandbox).profile;
  } catch (error) {
    if (!(error instanceof ProfileError)) throw error;
    process.stderr.write(`probe: ${error.message}\n`);
    rmSync(root, { recursive: true, force: true });
    return 2;
  }
  if (!usesTranslation(profile.models)) {
    process.stderr.write('probe: the profile has no translated wireApi (chat-completions or responses); the probe needs one\n');
    rmSync(root, { recursive: true, force: true });
    return 2;
  }
  const proxyLog = join(stateDirOf(profile, sandbox), 'proxy', 'proxy.log');
  const result = { ran: 'fail', marker: MARKER, opening: false, closing: false, requests: 0 };
  // The proxy is a detached daemon that holds the provider key: a signal stops it and removes the sandbox as well. Node runs a signal handler
  // between synchronous calls, so a signal that arrives during the session is handled when the session has ended.
  let proxyUp = false;
  const stopProxy = () => {
    if (!proxyUp) return;
    proxyUp = false;
    spawnSync(process.execPath, [PROXY, 'stop', '--profile', name], { env: sandbox, encoding: 'utf8', timeout: 60000 });
  };
  const onSignal = (signal) => {
    stopProxy();
    rmSync(root, { recursive: true, force: true });
    process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  const started = spawnSync(process.execPath, [PROXY, 'start', '--profile', name, '--port', '0'], { env: sandbox, encoding: 'utf8', timeout: 60000 });
  proxyUp = started.status === 0;
  if (started.status !== 0) {
    result.error = `proxy start exit ${started.status}`;
    process.stdout.write(`${JSON.stringify(result)}\n`);
    rmSync(root, { recursive: true, force: true });
    return 1;
  }
  try {
    const session = spawnSync(process.execPath, [LAUNCH, '--settings', settings, '-p', PROMPT], {
      cwd: project, env: { ...sandbox, OMC_PROVIDER_TRANSLATED_MAIN: '1' }, encoding: 'utf8', timeout: 300000,
    });
    result.session_exit = session.status;
    result.opening = String(session.stdout ?? '').includes(MARKER);
    if (existsSync(proxyLog)) {
      result.requests = readFileSync(proxyLog, 'utf8').split('\n').filter((line) => /\bPOST\b.*\s\/v1\/messages(\s|$)/.test(line)).length;
    }
    result.closing = result.requests >= 2;
  } finally {
    stopProxy();
  }
  result.ran = result.opening && result.closing ? 'pass' : 'fail';
  process.stdout.write(`${JSON.stringify(result)}\n`);
  rmSync(root, { recursive: true, force: true });
  return result.ran === 'pass' ? 0 : 1;
}

if (require.main === module) {
  process.exitCode = main(process.env);
}

module.exports = { main };
