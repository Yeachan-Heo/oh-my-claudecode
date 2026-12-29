/* global process, setTimeout, URL */
// Session launcher: key checks, settings copy, environment of the child, Jev switches, quota gate, signals and slots.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTmp, writeProfile, stubProxyProcess, waitProcessGone, PLACEHOLDER_KEY } from './_helpers.mjs';

const LAUNCH = fileURLToPath(new URL('../../../scripts/provider/provider-launch.cjs', import.meta.url));
const ACCOUNTS_LAUNCH = fileURLToPath(new URL('../../../scripts/provider/provider-accounts-launch.cjs', import.meta.url));
const PROXY = fileURLToPath(new URL('../../../scripts/provider/provider-proxy.mjs', import.meta.url));
const USER_SWITCHES = fileURLToPath(new URL('../../../scripts/provider/lib/user-switches.cjs', import.meta.url));
const requireCjs = createRequire(import.meta.url);
const PROBE = fileURLToPath(new URL('../../../scripts/provider/probe-model-window.sh', import.meta.url));
const QUOTA_URL = 'https://quota.acme.example/api/monitor/usage/quota/limit';
const limit5h = (percentage) => ({ type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage, nextResetTime: Date.now() + 3600_000 });
const limitWeek = (percentage) => ({ type: 'TOKENS_LIMIT', unit: 6, number: 1, percentage, nextResetTime: Date.now() + 3 * 86400_000 });
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const json = JSON.stringify;

// Quota endpoint on loopback: `reply` gives { status, body } per request; hits counts the requests.
function serveQuota(reply) {
  const state = { hits: 0, reply };
  const server = createServer((req, res) => {
    state.hits += 1;
    const { status = 200, body = {} } = state.reply();
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(json(body));
  });
  return new Promise((done) => server.listen(0, '127.0.0.1', () => done({
    state,
    origin: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((closed) => server.close(() => closed())),
  })));
}

// A models.dev payload with one agent model of a first-party provider.
const REGISTRY = { zai: { models: { 'glm-5': { id: 'glm-5', tool_call: true, modalities: { output: ['text'] }, limit: { context: 1000000, output: 131072 } } } } };

// Model registry on loopback. `answer` gives the body of each request, or null to stay silent until the server closes
// the connections. hits counts the requests.
function serveRegistry(answer) {
  const state = { hits: 0 };
  const server = createServer((req, res) => {
    state.hits += 1;
    const body = answer();
    if (body === null) return;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(json(body));
  });
  return new Promise((done) => server.listen(0, '127.0.0.1', () => done({
    state,
    url: `http://127.0.0.1:${server.address().port}/api.json`,
    close: () => new Promise((closed) => { server.closeAllConnections(); server.close(() => closed()); }),
  })));
}

// Command lines of the detached refresh child of one state directory (the child names the directory on its command line).
const refreshChildLines = (stateDir) => spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' }).stdout
  .split('\n').filter((line) => line.includes('model-catalog.cjs') && line.includes(stateDir));

// Polls a condition until it holds; throws after timeoutMs.
async function waitUntil(check, timeoutMs = 15000) {
  const until = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > until) throw new Error('the condition did not hold in time');
    await wait(50);
  }
}

const waitRefreshChildGone = (stateDir) => waitUntil(() => refreshChildLines(stateDir).length === 0);

describe.skipIf(process.platform === 'win32')('provider session launcher', () => {
  let tmp;
  let starter;
  let signalStarter;
  let selfSignalStarter;
  let counter = 0;
  beforeAll(() => {
    tmp = makeTmp('provider-launch-');
    // Fake `claude`: argv as JSON, env names, the value of OMC_JEV; the exit code comes from $HOME/fake.exit (an environment
    // allow-list removes test variables from the child env, so files in $HOME carry the data).
    starter = join(tmp.dir, 'fake-starter');
    writeFileSync(starter, [
      `#!${process.execPath}`,
      "const fs = require('node:fs');",
      'const home = process.env.HOME;',
      'fs.writeFileSync(home + "/fake.argv", JSON.stringify(process.argv.slice(2)));',
      'fs.writeFileSync(home + "/fake.env", JSON.stringify(Object.keys(process.env).sort()));',
      'fs.writeFileSync(home + "/fake.omcjev", process.env.OMC_JEV ?? "");',
      'let code = 0; try { code = Number(fs.readFileSync(home + "/fake.exit", "utf8")); } catch { /* none */ }',
      'process.exit(code);',
      '',
    ].join('\n'), { mode: 0o755 });
    signalStarter = join(tmp.dir, 'fake-signal-starter');
    writeFileSync(signalStarter, `#!/bin/bash\nprintf '%s' $$ > "$HOME/signal.pid"\nexec sleep 30\n`, { mode: 0o755 });
    chmodSync(signalStarter, 0o755);
    selfSignalStarter = join(tmp.dir, 'fake-self-signal-starter');
    writeFileSync(selfSignalStarter, `#!/bin/bash\nprintf '%s' $$ > "$HOME/selfsignal.pid"\nkill -TERM "$PPID"\nexec sleep 30\n`, { mode: 0o755 });
    chmodSync(selfSignalStarter, 0o755);
  });
  afterAll(() => tmp.cleanup());

  // A fresh fixture: profile, home, an original --settings file; run() starts the launcher and returns what the fake starter saw.
  const fixture = (overrides = {}, { settingsBody = { env: { SESSION_ROLE: 'lane', SESSION_NAME: 'Lane A', SESSION_LEAD: 'd7ec31aa' } } } = {}) => {
    const dir = join(tmp.dir, `f${++counter}`);
    mkdirSync(join(dir, 'home'), { recursive: true });
    const p = writeProfile(dir, overrides);
    const settingsDir = join(dir, 'session-settings');
    mkdirSync(settingsDir, { recursive: true, mode: 0o700 });
    const original = join(settingsDir, 'lane.json');
    writeFileSync(original, `${json(settingsBody, null, 2)}\n`, { mode: 0o600 });
    const read = (name) => { try { return readFileSync(join(p.env.HOME, name), 'utf8'); } catch { return null; } };
    const run = (args, env = {}, { binary = starter } = {}) => new Promise((done) => {
      for (const name of ['fake.argv', 'fake.env', 'fake.exit', 'fake.omcjev']) { try { unlinkSync(join(p.env.HOME, name)); } catch { /* absent */ } }
      const { FAKE_EXIT: exit, ...rest } = env;
      if (exit !== undefined) writeFileSync(join(p.env.HOME, 'fake.exit'), String(exit));
      const merged = { ...p.env, OMC_PROVIDER_CLAUDE_BIN: binary, ...rest };
      for (const key of Object.keys(merged)) if (merged[key] === undefined) delete merged[key];
      const child = spawn(process.execPath, [LAUNCH, ...args], { env: merged, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = ''; let stderr = '';
      child.stdout.on('data', (d) => { stdout += d; });
      child.stderr.on('data', (d) => { stderr += d; });
      child.on('close', (status) => {
        const argv = read('fake.argv') && JSON.parse(read('fake.argv'));
        done({ status, stdout, stderr, called: argv !== null, argv, env: read('fake.env') && JSON.parse(read('fake.env')), omcjev: read('fake.omcjev') });
      });
    });
    const copyOf = (r) => JSON.parse(readFileSync(r.argv[r.argv.indexOf('--settings') + 1], 'utf8'));
    return { dir, ...p, original, settingsDir, run, copyOf };
  };
  const bg = (f, ...rest) => ['--bg', '--name', 'x', '--settings', f.original, ...rest];

  it('(1) missing key file: exit 3, claude not called, message without the key and the path', async () => {
    const f = fixture({ apiKey: { file: '/nonexistent/provider.key' } });
    const r = await f.run(bg(f, 'prompt'));
    expect(r.status).toBe(3);
    expect(r.called).toBe(false);
    expect(r.stderr).toMatch(/no usable provider API key/);
    expect(r.stderr).not.toContain('/nonexistent');
  });

  it('(2) empty key file: exit 3, claude not called', async () => {
    const f = fixture();
    writeFileSync(f.profile.apiKey.file, '');
    const r = await f.run(bg(f, 'prompt'));
    expect(r.status).toBe(3);
    expect(r.called).toBe(false);
  });

  it('(2b) key file with whitespace only: exit 3, claude not called, message without the file content (the same validation as the helper)', async () => {
    const f = fixture();
    writeFileSync(f.profile.apiKey.file, ' \n\t \r\n');
    const r = await f.run(bg(f, 'prompt'));
    expect(r.status).toBe(3);
    expect(r.called).toBe(false);
    expect(r.stderr).toMatch(/no usable provider API key/);
  });

  it('(3) no --settings in the arguments: exit 2, claude not called', async () => {
    const f = fixture();
    const r = await f.run(['--bg', '--name', 'x', 'prompt']);
    expect(r.status).toBe(2);
    expect(r.called).toBe(false);
  });

  it('(4) start: copy of --settings next to the original (0600) with the provider env, the role kept, the original unchanged, other arguments unchanged, child exit code passed on', async () => {
    const f = fixture();
    const before = readFileSync(f.original, 'utf8');
    const r = await f.run(['--bg', '--name', 'Lane A', '--settings', f.original, 'Read the brief and execute.'], { FAKE_EXIT: '0' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.argv).not.toBeNull();
    const at = r.argv.indexOf('--settings');
    const copy = r.argv[at + 1];
    expect(copy).not.toBe(f.original);
    expect(dirname(copy)).toBe(join(f.dir, 'state', 'copies'));
    expect(statSync(copy).mode & 0o777).toBe(0o600);
    expect(readFileSync(f.original, 'utf8')).toBe(before);
    expect(r.argv.slice(0, at)).toEqual(['--bg', '--name', 'Lane A']);
    expect(r.argv.at(-1)).toBe('Read the brief and execute.');
    const u = f.copyOf(r);
    expect(u.env.SESSION_ROLE).toBe('lane');
    expect(u.env.SESSION_LEAD).toBe('d7ec31aa');
    expect(u.env.SESSION_NAME).toBe('Lane A');
    expect(u.env.ANTHROPIC_BASE_URL).toBe('https://llm.acme.example/anthropic');
    expect(u.env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('acme-large[1m]');
    expect(u.env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('acme-large[1m]');
    expect(u.env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('acme-small[1m]');
    expect(u.env.API_TIMEOUT_MS).toBe('3000000');
    for (const name of ['CLAUDE_CODE_SUBAGENT_MODEL', 'CLAUDE_CONFIG_DIR', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN']) expect(name in u.env, name).toBe(false);
    // The key in the env block excludes apiKeyHelper (a warning about two credential sources); the key is nowhere else.
    expect('apiKeyHelper' in u).toBe(false);
    expect(u.env.ANTHROPIC_AUTH_TOKEN).toBe(PLACEHOLDER_KEY);
    const withoutToken = { ...u, env: { ...u.env, ANTHROPIC_AUTH_TOKEN: undefined } };
    expect(JSON.stringify(withoutToken)).not.toContain(PLACEHOLDER_KEY);
    expect(r.stdout + r.stderr + r.argv.join(' ')).not.toContain(PLACEHOLDER_KEY);
  });

  it('(4c) the copy has the provider marker, a PATH with the shims and the Bash guard (PreToolUse); the session has no permissions.allow (only executors get it)', async () => {
    const f = fixture();
    const shims = join(f.dir, 'shim');
    const r = await f.run(bg(f, 'p'), { OMC_PROVIDER_SHIM_DIR: shims });
    const u = f.copyOf(r);
    const file = r.argv[r.argv.indexOf('--settings') + 1];
    expect(u.env.OMC_PROVIDER).toBe('acme');
    expect(u.env.OMC_PROVIDER_SETTINGS_FILE).toBe(file);
    expect(u.env.PATH.startsWith(`${shims}:`)).toBe(true);
    expect(u.hooks.PreToolUse.some((h) => h.matcher === 'Bash|Monitor|PowerShell|Edit|Write|MultiEdit|NotebookEdit|Read|Grep|Glob|mcp__.*' && h.hooks[0].command.includes('provider-bash-guard'))).toBe(true);
    expect('permissions' in u).toBe(false);
  });

  it('(4d) a test base URL of a foreign host: exit 2, claude not called (a forgotten test variable does not send the key to a foreign address)', async () => {
    const f = fixture();
    const r = await f.run(bg(f, 'p'), { OMC_PROVIDER_BASE_URL: 'https://foreign.example/api' });
    expect(r.status).toBe(2);
    expect(r.called).toBe(false);
  });

  it('(4f) a test base URL without a test key file: exit 2 (the test address only together with the key file)', async () => {
    const f = fixture();
    const r = await f.run(bg(f, 'p'), { OMC_PROVIDER_BASE_URL: 'http://127.0.0.1:1', OMC_PROVIDER_API_KEY_FILE: undefined });
    expect(r.status, r.stderr).toBe(2);
    expect(r.called).toBe(false);
  });

  it('(5) the env of the child comes from the allow-list: no ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, CLAUDE_CODE_OAUTH_TOKEN and no test variables; PATH and LANG stay, a random OTHER_VARIABLE does not pass', async () => {
    const f = fixture();
    const r = await f.run(bg(f, 'p'), { ANTHROPIC_API_KEY: 'a', ANTHROPIC_AUTH_TOKEN: 'b', CLAUDE_CODE_OAUTH_TOKEN: 'c', OTHER_VARIABLE: 'd', LANG: 'C.UTF-8' });
    expect(r.status, r.stderr).toBe(0);
    for (const name of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'OMC_PROVIDER_CLAUDE_BIN', 'OMC_PROVIDER_PROFILES_FILE', 'OTHER_VARIABLE']) expect(r.env, name).not.toContain(name);
    for (const name of ['PATH', 'HOME', 'LANG']) expect(r.env, name).toContain(name);
  });

  it('(6) a repeated start on the same file gets its own copy, named for its launcher pid: two starts keep two copies, none is overwritten', async () => {
    const f = fixture();
    const a = await f.run(bg(f, 'p'));
    const b = await f.run(bg(f, 'p'));
    const copyA = a.argv[a.argv.indexOf('--settings') + 1];
    const copyB = b.argv[b.argv.indexOf('--settings') + 1];
    expect(copyA).not.toBe(copyB);
    expect(existsSync(copyA)).toBe(true);
    expect(existsSync(copyB)).toBe(true);
  });

  it('(7) the exit code of the child passes on (3 and 0); a missing binary gives 127', async () => {
    const f = fixture();
    const r3 = await f.run(bg(f, 'p'), { FAKE_EXIT: '3' });
    const r127 = await f.run(bg(f, 'p'), {}, { binary: join(f.dir, 'no-such-binary') });
    expect(r3.status).toBe(3);
    expect(r127.status).toBe(127);
    expect(r127.stderr).not.toContain(PLACEHOLDER_KEY);
  });

  it('(8) --settings is not a JSON object: exit 2, claude not called', async () => {
    const f = fixture();
    const bad = join(f.settingsDir, 'bad.json');
    writeFileSync(bad, '[1,2]');
    const r = await f.run(['--bg', '--name', 'x', '--settings', bad, 'p']);
    expect(r.status).toBe(2);
    expect(r.called).toBe(false);
  });

  it('(4g) a stale copy of a dead launcher in the state directory is removed at the start; the user files next to --settings stay (task-definition.json, worker-config.json, foreign.json)', async () => {
    const f = fixture();
    const copies = join(f.dir, 'state', 'copies');
    mkdirSync(copies, { recursive: true });
    const stale = join(copies, 'acme-2147483646.json');
    const long = new Date(Date.now() - 3 * 86400_000);
    writeFileSync(stale, '{}');
    utimesSync(stale, long, long);
    const userFiles = ['task-definition.json', 'worker-config.json', 'foreign.json'].map((name) => join(f.settingsDir, name));
    for (const file of userFiles) { writeFileSync(file, '{}'); utimesSync(file, long, long); }
    const r = await f.run(bg(f, 'p'));
    expect(r.status).toBe(0);
    expect(existsSync(stale)).toBe(false);
    for (const file of userFiles) expect(existsSync(file)).toBe(true);
  });

  it('(N2) a main session refuses a profile with a model whose wireApi is not anthropic: exit 2, starter not called, the reason names wireApi', async () => {
    const f = fixture({ models: { opus: { id: 'acme-large[1m]', wireApi: 'chat-completions' }, sonnet: { id: 'acme-large[1m]', wireApi: 'chat-completions' }, haiku: { id: 'acme-small[1m]', wireApi: 'chat-completions' } } });
    const r = await f.run(bg(f, 'prompt'));
    expect(r.status).toBe(2);
    expect(r.called).toBe(false);
    expect(r.stderr).toContain('wireApi');
    expect(r.stderr).toContain('OMC_PROVIDER_TRANSLATED_MAIN');
  });

  // Runs body with a running gateway of the fixture: the pid, port and client token files that a started proxy leaves.
  async function withGateway(f, body) {
    const proxyDir = join(f.dir, 'state', 'proxy');
    mkdirSync(proxyDir, { recursive: true });
    const stub = stubProxyProcess(proxyDir);
    try {
      writeFileSync(join(proxyDir, 'proxy.pid'), String(stub.pid));
      writeFileSync(join(proxyDir, 'proxy.port'), '33177');
      writeFileSync(join(proxyDir, 'client-token'), `${'ab'.repeat(32)}\n`, { mode: 0o600 });
      return await body();
    } finally { await stub.stop(); }
  }
  const TRANSLATED_MODELS = { opus: { id: 'acme-large[1m]', wireApi: 'chat-completions' }, sonnet: { id: 'acme-large[1m]', wireApi: 'chat-completions' }, haiku: { id: 'acme-small[1m]', wireApi: 'chat-completions' } };

  it('(N3) the probe switch lets a main session start with a translated wire format through a running gateway: the starter is called', async () => {
    const f = fixture({ models: TRANSLATED_MODELS });
    const r = await withGateway(f, () => f.run(bg(f, 'prompt'), { OMC_PROVIDER_TRANSLATED_MAIN: '1' }));
    expect(r.status, r.stderr).toBe(0);
    expect(r.called).toBe(true);
  });

  it('(N3b) a translated profile without a running gateway is refused even with the probe switch: exit 3, starter not called, the reason names the gateway', async () => {
    const f = fixture({ models: TRANSLATED_MODELS });
    const r = await f.run(bg(f, 'prompt'), { OMC_PROVIDER_TRANSLATED_MAIN: '1' });
    expect(r.status).toBe(3);
    expect(r.called).toBe(false);
    expect(r.stderr).toContain('account gateway');
  });

  it('(N3c) a translated fallback profile of the account pool without a running gateway: a warning names it, the main session starts without it (exit 0, starter called)', async () => {
    const f = fixture({ accountPool: { enabled: true, fallbackProfile: 'backup' } });
    const doc = JSON.parse(readFileSync(f.file, 'utf8'));
    doc.profiles.backup = { ...doc.profiles.acme, accountPool: { enabled: true }, models: TRANSLATED_MODELS, stateDir: join(f.dir, 'state-backup') };
    writeFileSync(f.file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    const started = await f.run(bg(f, 'prompt'));
    expect(started.status, started.stderr).toBe(0);
    expect(started.called).toBe(true);
    expect(started.stderr).toContain('fallback profile "backup"');
    expect(started.stderr).toContain('account gateway');
  });

  it('(N3d) a translated fallback profile through a running gateway needs the probe switch: without it exit 2 and starter not called; with it the start goes on', async () => {
    const f = fixture({ accountPool: { enabled: true, fallbackProfile: 'backup' } });
    const doc = JSON.parse(readFileSync(f.file, 'utf8'));
    doc.profiles.backup = { ...doc.profiles.acme, accountPool: { enabled: true }, models: TRANSLATED_MODELS, stateDir: join(f.dir, 'state-backup') };
    writeFileSync(f.file, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
    const refused = await withGateway(f, () => f.run(bg(f, 'prompt')));
    expect(refused.status).toBe(2);
    expect(refused.called).toBe(false);
    expect(refused.stderr).toContain('wireApi');
    expect(refused.stderr).toContain('OMC_PROVIDER_TRANSLATED_MAIN');
    const started = await withGateway(f, () => f.run(bg(f, 'prompt'), { OMC_PROVIDER_TRANSLATED_MAIN: '1' }));
    expect(started.status, started.stderr).toBe(0);
    expect(started.called).toBe(true);
  });

  it('(11) the env allow-list of the session starter: sensitive variables do not pass; TERM, COLORTERM, SSH_AUTH_SOCK, CLAUDE_CONFIG_DIR, XDG_RUNTIME_DIR and the OMC_JEV prefix do; OTHER_VARIABLE does not', async () => {
    const f = fixture();
    const bad = { AWS_ACCESS_KEY_ID: 'a', AWS_REGION: 'b', CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_USE_VERTEX: '1', CLAUDE_CODE_SUBAGENT_MODEL: 'x', ANTHROPIC_API_KEY: 'a', GH_TOKEN: 'g', MCP_TOOL_TIMEOUT: '1' };
    const session = { TERM: 'xterm-256color', COLORTERM: 'truecolor', SSH_AUTH_SOCK: '/tmp/agent', CLAUDE_CONFIG_DIR: join(f.dir, 'cc-dir'), XDG_RUNTIME_DIR: '/run/user/0', OMC_JEV_URL: 'http://127.0.0.1:9', OMC_JEV_LOG_DIR: join(f.dir, 'jev-log'), OMC_JEV: 'all:active' };
    const r = await f.run(bg(f, 'p'), { ...bad, ...session, LANG: 'C.UTF-8', OTHER_VARIABLE: 'd' });
    expect(r.status, r.stderr).toBe(0);
    expect(Object.keys(bad).filter((name) => r.env.includes(name))).toEqual([]);
    expect(Object.keys(session).every((name) => r.env.includes(name))).toBe(true);
    expect(r.env).not.toContain('OTHER_VARIABLE');
  });

  it('(12) the quiet variables DISABLE_AUTOUPDATER and DISABLE_ERROR_REPORTING from the parent reach the child env and are in the copy of --settings', async () => {
    const f = fixture();
    const r = await f.run(bg(f, 'p'), { DISABLE_AUTOUPDATER: '1', DISABLE_ERROR_REPORTING: '1' });
    const u = f.copyOf(r);
    expect(r.status).toBe(0);
    for (const name of ['DISABLE_AUTOUPDATER', 'DISABLE_ERROR_REPORTING']) {
      expect(r.env).toContain(name);
      expect(u.env[name]).toBe('1');
    }
  });

  // Jev switch of the profile (launch.disableJevInPrintMode): off by default.
  describe('Jev switches', () => {
    const switches = { launch: { disableJevInPrintMode: true } };
    const current = 'all:active,compaction:active,tool-gate:off,intent:off,panel:off,simplifier-trigger:off,content-rule-judge:shadow,session-routing:active';

    it('(14b) -p without an inherited value: OMC_JEV=off in the env block of the copy and in the child env; the arguments with -p untouched', async () => {
      const f = fixture(switches);
      const r = await f.run(bg(f, '-p', 'prompt'));
      expect(r.status, r.stderr).toBe(0);
      expect(f.copyOf(r).env.OMC_JEV).toBe('off');
      expect(r.argv).toContain('-p');
      expect(r.argv.at(-1)).toBe('prompt');
      expect(r.omcjev).toBe('off');
    });

    it('(14c) --print without an inherited value: the same as -p', async () => {
      const f = fixture(switches);
      const r = await f.run(bg(f, '--print', 'prompt'));
      expect(f.copyOf(r).env.OMC_JEV).toBe('off');
      expect(r.omcjev).toBe('off');
    });

    it('(14d) -p with an inherited OMC_JEV=session-routing:active (the process env wins over the file): the copy and the child env are off', async () => {
      const f = fixture(switches);
      const r = await f.run(bg(f, '-p', 'prompt'), { OMC_JEV: 'session-routing:active' });
      expect(f.copyOf(r).env.OMC_JEV).toBe('off');
      expect(r.omcjev).toBe('off');
    });

    it('(14e) without -p: an inherited all:active reaches the child env unchanged and the copy gets no OMC_JEV (the switch acts only with -p)', async () => {
      const f = fixture(switches);
      const r = await f.run(bg(f, 'prompt'), { OMC_JEV: 'all:active' });
      expect(r.status, r.stderr).toBe(0);
      expect('OMC_JEV' in f.copyOf(r).env).toBe(false);
      expect(r.omcjev).toBe('all:active');
    });

    it('(14f) without -p and without an inherited value: no OMC_JEV in the copy and none in the child env', async () => {
      const f = fixture(switches);
      const r = await f.run(bg(f, 'prompt'));
      expect('OMC_JEV' in f.copyOf(r).env).toBe(false);
      expect(r.omcjev).toBe('');
    });

    it('(N1) both switches off (the default): -p and an inherited value change nothing in the copy and in the child env', async () => {
      const f = fixture();
      const r = await f.run(bg(f, '-p', 'prompt'), { OMC_JEV: current });
      expect(r.status, r.stderr).toBe(0);
      expect('OMC_JEV' in f.copyOf(r).env).toBe(false);
      expect(r.omcjev).toBe(current);
    });

    it('(N2) both switches off: an OMC_JEV value in the --settings file stays as it is', async () => {
      const f = fixture({}, { settingsBody: { env: { OMC_JEV: 'all:shadow,compaction:active' } } });
      const r = await f.run(bg(f, 'prompt'), { OMC_JEV: 'all:active,compaction:active' });
      expect(f.copyOf(r).env.OMC_JEV).toBe('all:shadow,compaction:active');
      expect(r.omcjev).toBe('all:active,compaction:active');
    });
  });

  // Quota gate: a loopback quota endpoint, the profile with the monitor-limits adapter.
  describe('quota gate', () => {
    const gated = () => fixture({ quota: { adapter: 'monitor-limits', url: QUOTA_URL } });
    const stateDirOf = (f) => join(f.dir, 'state');

    it('(15a) week at 100 %: exit 4 with level STOP, starter not called, message with the limit, breaker written (class quota, level)', async () => {
      const server = await serveQuota(() => ({ body: { success: true, data: { limits: [limit5h(12), limitWeek(100)] } } }));
      try {
        const f = gated();
        const r = await f.run(bg(f, 'p'), { OMC_PROVIDER_QUOTA_URL: server.origin });
        expect(r.status).toBe(4);
        expect(r.called).toBe(false);
        expect(r.stderr).toMatch(/level STOP/);
        expect(r.stderr).toMatch(/weekly window used at 100% \(threshold 99%\)/);
        expect(r.stderr).not.toContain(PLACEHOLDER_KEY);
        const breaker = JSON.parse(readFileSync(join(stateDirOf(f), 'breaker.json'), 'utf8'));
        expect(breaker.class).toBe('quota');
        expect(breaker.limit).toBe('week');
        expect(breaker.percent).toBe(100);
        expect(breaker.level).toBe('STOP');
        expect(breaker.until).toBeGreaterThan(Date.now());
      } finally { await server.close(); }
    });

    it('(15b) a second start with an active breaker: exit 4, the endpoint is not called again (counter 1 for 2 starts)', async () => {
      const server = await serveQuota(() => ({ body: { success: true, data: { limits: [limit5h(12), limitWeek(100)] } } }));
      try {
        const f = gated();
        const env = { OMC_PROVIDER_QUOTA_URL: server.origin };
        await f.run(bg(f, 'p'), env);
        const r = await f.run(bg(f, 'p'), env);
        expect(r.status).toBe(4);
        expect(r.called).toBe(false);
        expect(server.state.hits).toBe(1);
      } finally { await server.close(); }
    });

    it('(15c) below the thresholds (window 12 %, week 95 %): the start is allowed (below the pause threshold 96)', async () => {
      const server = await serveQuota(() => ({ body: { success: true, data: { limits: [limit5h(12), limitWeek(95)] } } }));
      try {
        const f = gated();
        const r = await f.run(bg(f, 'p'), { OMC_PROVIDER_QUOTA_URL: server.origin });
        expect(r.status, r.stderr).toBe(0);
        expect(r.called).toBe(true);
        expect(server.state.hits).toBe(1);
      } finally { await server.close(); }
    });

    it('(15d) HTTP 401: exit 4, a message about the key, starter not called', async () => {
      const server = await serveQuota(() => ({ status: 401, body: { success: false, msg: 'token expired' } }));
      try {
        const f = gated();
        const r = await f.run(bg(f, 'p'), { OMC_PROVIDER_QUOTA_URL: server.origin });
        expect(r.status).toBe(4);
        expect(r.called).toBe(false);
        expect(r.stderr).toMatch(/rejects the API key.*401/);
        expect(r.stderr).not.toContain(PLACEHOLDER_KEY);
      } finally { await server.close(); }
    });
  });

  // A signal sent to the launcher goes to the child (the fake `claude`); the launcher ends after it with 128 + the signal number, the slot is released.
  describe.each([['SIGTERM', 143, '16'], ['SIGINT', 130, '16b'], ['SIGHUP', 129, '16c']])('%s to the launcher', (signal, code, label) => {
    it(`(${label}) goes to the starter, the launcher exits with ${code}, the slot is released`, async () => {
      const f = fixture({ limits: { maxSessions: 2, slotWaitMs: 15000 } });
      const slots = join(f.dir, 'state', 'slots');
      const slotFiles = () => (existsSync(slots) ? readdirSync(slots).filter((n) => /^slot-/.test(n)) : []);
      const child = spawn(process.execPath, [LAUNCH, ...bg(f, 'p')], { env: { ...f.env, OMC_PROVIDER_CLAUDE_BIN: signalStarter }, stdio: 'ignore' });
      const closed = new Promise((done) => child.on('close', (c) => done(c)));
      try {
        for (let i = 0; i < 100 && !existsSync(join(f.env.HOME, 'signal.pid')); i += 1) await wait(50);
        expect(existsSync(join(f.env.HOME, 'signal.pid'))).toBe(true);
        expect(slotFiles().length).toBe(1);
        process.kill(child.pid, signal);
        expect(await closed).toBe(code);
        const starterPid = Number(readFileSync(join(f.env.HOME, 'signal.pid'), 'utf8'));
        expect(await waitProcessGone(starterPid), 'the starter is still alive').toBe(true);
        expect(slotFiles().length).toBe(0);
      } finally {
        try { child.kill('SIGKILL'); } catch { /* gone */ }
        try { process.kill(Number(readFileSync(join(f.env.HOME, 'signal.pid'), 'utf8')), 'SIGKILL'); } catch { /* gone */ }
      }
    });
  });

  it('(16d) a signal sent by the starter while the launcher is still starting is forwarded and the slot is released', async () => {
    const f = fixture({ limits: { maxSessions: 2, slotWaitMs: 15000 } });
    const slots = join(f.dir, 'state', 'slots');
    const slotFiles = () => (existsSync(slots) ? readdirSync(slots).filter((n) => /^slot-/.test(n)) : []);
    const child = spawn(process.execPath, [LAUNCH, ...bg(f, 'p')], { env: { ...f.env, OMC_PROVIDER_CLAUDE_BIN: selfSignalStarter }, stdio: 'ignore' });
    const closed = new Promise((done) => child.on('close', (c) => done(c)));
    try {
      expect(await closed).toBe(143);
      expect(slotFiles().length).toBe(0);
      const starterPid = Number(readFileSync(join(f.env.HOME, 'selfsignal.pid'), 'utf8'));
      expect(await waitProcessGone(starterPid), 'the starter is still alive').toBe(true);
    } finally {
      try { child.kill('SIGKILL'); } catch { /* gone */ }
      try { process.kill(Number(readFileSync(join(f.env.HOME, 'selfsignal.pid'), 'utf8')), 'SIGKILL'); } catch { /* gone */ }
    }
  });

  it('(23) the launcher holds a slot during the session and releases it when the starter ends; a busy slot (limit 1, a live foreign owner, no wait): exit 3, starter not called; a bad limit value: exit 2, starter not called', async () => {
    const f = fixture({ limits: { maxSessions: 2, slotWaitMs: 15000 } });
    const slots = join(f.dir, 'state', 'slots');
    const count = () => (existsSync(slots) ? readdirSync(slots).filter((n) => /^slot-/.test(n)).length : 0);
    const waiting = join(f.dir, 'starter-waits');
    writeFileSync(waiting, `#!/bin/bash\nprintf '%s\\n' "$@" > "$HOME/w23.argv"\nwhile [ ! -f "$HOME/pstop" ]; do sleep 0.05; done\n`, { mode: 0o755 });
    const child = spawn(process.execPath, [LAUNCH, ...bg(f, 'prompt')], { env: { ...f.env, OMC_PROVIDER_CLAUDE_BIN: waiting }, stdio: 'ignore' });
    const closed = new Promise((done) => child.on('close', (c) => done(c)));
    for (let i = 0; i < 100 && count() === 0; i += 1) await wait(50);
    expect(count()).toBe(1);
    writeFileSync(join(f.env.HOME, 'pstop'), '');
    expect(await closed).toBe(0);
    expect(existsSync(join(f.env.HOME, 'w23.argv'))).toBe(true);
    expect(count()).toBe(0);
    unlinkSync(join(f.env.HOME, 'w23.argv'));
    const busy = fixture({ limits: { maxSessions: 1, slotWaitMs: 0 } });
    const busySlots = join(busy.dir, 'state', 'slots');
    mkdirSync(busySlots, { recursive: true, mode: 0o700 });
    const holder = spawn('sleep', ['30'], { stdio: 'ignore' });
    try {
      writeFileSync(join(busySlots, 'slot-foreign.json'), json({ pid: holder.pid, ts: Date.now() }));
      const refused = await busy.run(bg(busy, 'prompt'));
      expect(refused.status, refused.stderr).toBe(3);
      expect(refused.called).toBe(false);
      unlinkSync(join(busySlots, 'slot-foreign.json'));
      const bad = await busy.run(bg(busy, 'prompt'), { OMC_PROVIDER_MAX_SESSIONS: 'abc' });
      expect(bad.status, bad.stderr).toBe(2);
      expect(bad.called).toBe(false);
    } finally { holder.kill('SIGKILL'); }
  });

  it('(18c) the key and the token appear neither in the argv of the child nor in the process list while the session is alive', async () => {
    const f = fixture();
    const sleeper = join(f.dir, 'starter-ps');
    writeFileSync(sleeper, `#!/bin/bash\nprintf '%s' $$ > "$HOME/ps.pid"\nexec sleep 30\n`, { mode: 0o755 });
    const child = spawn(process.execPath, [LAUNCH, ...bg(f, 'p')], { env: { ...f.env, OMC_PROVIDER_CLAUDE_BIN: sleeper }, stdio: 'ignore' });
    try {
      for (let i = 0; i < 100 && !existsSync(join(f.env.HOME, 'ps.pid')); i += 1) await wait(50);
      expect(existsSync(join(f.env.HOME, 'ps.pid'))).toBe(true);
      const ps = spawnSync('ps', ['-eo', 'args'], { encoding: 'utf8' });
      expect(ps.stdout).not.toContain(PLACEHOLDER_KEY);
    } finally {
      try { child.kill('SIGKILL'); } catch { /* gone */ }
      try { process.kill(Number(readFileSync(join(f.env.HOME, 'ps.pid'), 'utf8')), 'SIGKILL'); } catch { /* gone */ }
    }
  });

  it('(17) a start error of the binary (it does not exist): exit 127, the slot is released, no slots after the start', async () => {
    const f = fixture({ limits: { maxSessions: 2, slotWaitMs: 15000 } });
    const r = await f.run(bg(f, 'p'), {}, { binary: join(f.dir, 'no-such-binary') });
    const slots = join(f.dir, 'state', 'slots');
    expect(r.status).toBe(127);
    expect(r.stderr).toMatch(/no usable claude binary|cannot start/);
    expect(existsSync(slots) ? readdirSync(slots).filter((n) => /^slot-/.test(n)) : []).toEqual([]);
  });

  it('a start through a running proxy gives the copy the client token and the proxy address, never the key', async () => {
    const f = fixture();
    const proxyDir = join(f.dir, 'state', 'proxy');
    mkdirSync(proxyDir, { recursive: true });
    const stub = stubProxyProcess(proxyDir);
    try {
      writeFileSync(join(proxyDir, 'proxy.pid'), String(stub.pid));
      writeFileSync(join(proxyDir, 'proxy.port'), '33177');
      writeFileSync(join(proxyDir, 'client-token'), `${'ab'.repeat(32)}\n`, { mode: 0o600 });
      const r = await f.run(bg(f, 'p'));
      expect(r.status, r.stderr).toBe(0);
      const u = f.copyOf(r);
      expect(u.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:33177');
      expect(u.env.ANTHROPIC_AUTH_TOKEN).toBe('ab'.repeat(32));
      expect(u.env.OMC_ALLOW_LOOPBACK_PROXY_PORT).toBe('33177');
      expect(JSON.stringify(u)).not.toContain(PLACEHOLDER_KEY);
    } finally { await stub.stop(); }
  });

  it('the window probe: both levels get CLAUDE_CODE_MAX_CONTEXT_TOKENS=128000 in the env block of the settings the session reads, and the m-big window', () => {
    const f = fixture();
    const stub = join(f.dir, 'probe-claude');
    writeFileSync(stub, `#!/bin/sh\necho "$CLAUDE_CONFIG_DIR|$OMC_PROVIDER_STATE_DIR|$OMC_STATE_DIR" >> "${f.dir}/env-seen.txt"\nwhile [ $# -gt 0 ]; do if [ "$1" = "--settings" ]; then cp "$2" "${f.dir}/seen-$$.json"; fi; shift; done\n`, { mode: 0o755 });
    const r = spawnSync('bash', [PROBE], { encoding: 'utf8', env: { PATH: process.env.PATH, OMC_PROVIDER_PROFILES_FILE: f.file, OMC_PROVIDER_CLAUDE_BIN: stub, CLAUDE_CONFIG_DIR: join(f.dir, 'real-config'), OMC_PROVIDER_STATE_DIR: join(f.dir, 'real-state'), OMC_STATE_DIR: join(f.dir, 'real-omc') } });
    expect(r.status, r.stderr).toBe(0);
    const seen = readdirSync(f.dir).filter((n) => /^seen-\d+\.json$/.test(n)).map((n) => JSON.parse(readFileSync(join(f.dir, n), 'utf8')));
    expect(seen).toHaveLength(2);
    expect(readFileSync(join(f.dir, 'env-seen.txt'), 'utf8').trim().split('\n')).toEqual(['||', '||']);
    for (const copy of seen) {
      expect(copy.env.CLAUDE_CODE_MAX_CONTEXT_TOKENS).toBe('128000');
      expect(copy.modelSettings['m-big'].autoCompactWindow).toBe(150000);
    }
  });

  it('the copy of a start lives in the state directory, named for the profile and the launcher pid: a session removes it when it ends, a --bg session keeps it', async () => {
    const f = fixture();
    const r = await f.run(['--settings', f.original, 'p']);
    const copy = r.argv[r.argv.indexOf('--settings') + 1];
    expect(r.status, r.stderr).toBe(0);
    expect(copy.startsWith(`${join(f.dir, 'state', 'copies')}/`)).toBe(true);
    expect(copy).toMatch(/\/acme-\d+\.json$/);
    expect(existsSync(copy)).toBe(false);
    expect(existsSync(join(f.dir, 'state', 'copies')) ? readdirSync(join(f.dir, 'state', 'copies')) : []).toEqual([]);
    const b = await f.run(bg(f, 'p'));
    const kept = b.argv[b.argv.indexOf('--settings') + 1];
    expect(b.status, b.stderr).toBe(0);
    expect(existsSync(kept)).toBe(true);
  });

  it('a start refused after its copy was written leaves no key copy, also with --bg', async () => {
    const f = fixture();
    const r = await f.run(bg(f, 'p'), { OMC_PROVIDER_CLAUDE_BIN: join(f.dir, 'no-such-claude') });
    expect(r.status).toBe(127);
    expect(r.called).toBe(false);
    expect(existsSync(join(f.dir, 'state', 'copies')) ? readdirSync(join(f.dir, 'state', 'copies')) : []).toEqual([]);
  });

  it('the session environment carries OMC_STATE_DIR, so the hooks of a provider session write the state of a plain session', async () => {
    const f = fixture();
    const r = await f.run(bg(f, 'p'), { OMC_STATE_DIR: join(f.dir, 'omc-state') });
    expect(r.status, r.stderr).toBe(0);
    expect(r.env).toContain('OMC_STATE_DIR');
  });

  it('a translated fallback profile without a running gateway: a warning names it with its role and wireApi, the healthy main profile starts (exit 0, claude called)', async () => {
    const f = fixture();
    const translated = { default: 'sonnet', opus: { id: 'acme-large', wireApi: 'chat-completions' }, sonnet: { id: 'acme-large', wireApi: 'chat-completions' }, haiku: { id: 'acme-small', wireApi: 'chat-completions' } };
    const doc = { defaultProfile: 'acme', profiles: { acme: { ...f.profile, accountPool: { enabled: true, fallbackProfile: 'zapas' } }, zapas: { ...f.profile, models: translated, accountPool: { enabled: true }, stateDir: join(f.dir, 'state-zapas') } } };
    writeFileSync(f.file, `${json(doc, null, 2)}\n`, { mode: 0o600 });
    const r = await f.run(bg(f, 'p'));
    expect(r.status, r.stderr).toBe(0);
    expect(r.called).toBe(true);
    expect(r.stderr).toContain('fallback profile "zapas"');
    expect(r.stderr).toContain('wireApi');
  });

  // The account pool of the fixture falls back to a profile without baseUrl: its load fails, the main profile itself is sound.
  const brokenFallback = (f) => {
    const doc = { defaultProfile: 'acme', profiles: { acme: { ...f.profile, accountPool: { enabled: true, fallbackProfile: 'zapas' } }, zapas: { ...f.profile, baseUrl: undefined, accountPool: { enabled: true }, stateDir: join(f.dir, 'state-zapas') } } };
    writeFileSync(f.file, `${json(doc, null, 2)}\n`, { mode: 0o600 });
  };

  it('a broken fallback profile without a running gateway: a warning names it with its role, the session starts without it (exit 0, starter called)', async () => {
    const f = fixture();
    brokenFallback(f);
    const r = await f.run(bg(f, 'p'));
    expect(r.status, r.stderr).toBe(0);
    expect(r.called).toBe(true);
    expect(r.stderr).toContain('fallback profile "zapas" (fallback of "acme") is unusable');
    expect(r.stderr).toContain('the session starts without it');
  });

  it('a broken fallback profile through a running gateway: a warning names it and the fix, the start goes on (exit 0, starter called)', async () => {
    const f = fixture();
    brokenFallback(f);
    const r = await withGateway(f, () => f.run(bg(f, 'p')));
    expect(r.status, r.stderr).toBe(0);
    expect(r.called).toBe(true);
    expect(r.stderr).toContain('fallback profile "zapas" (fallback of "acme") is unusable');
    expect(r.stderr).toContain('the running gateway may still use the copy of "zapas" it read at its start');
    expect(r.stderr).toContain('then stop and start the gateway');
    expect(r.stderr).not.toContain('starts without it');
  });

  it('a --bg start whose starter exits non-zero leaves no key copy: the session did not start', async () => {
    const f = fixture();
    const r = await f.run(bg(f, 'p'), { FAKE_EXIT: '3' });
    expect(r.status).toBe(3);
    expect(r.called).toBe(true);
    expect(existsSync(r.argv[r.argv.indexOf('--settings') + 1])).toBe(false);
  });

  it('a translated main profile without a running gateway: exit 3, claude not called', async () => {
    const f = fixture();
    const translated = { default: 'sonnet', opus: { id: 'acme-large', wireApi: 'chat-completions' }, sonnet: { id: 'acme-large', wireApi: 'chat-completions' }, haiku: { id: 'acme-small', wireApi: 'chat-completions' } };
    const doc = { defaultProfile: 'acme', profiles: { acme: { ...f.profile, models: translated } } };
    writeFileSync(f.file, `${json(doc, null, 2)}\n`, { mode: 0o600 });
    const r = await f.run(bg(f, 'p'), { OMC_PROVIDER_TRANSLATED_MAIN: '1' });
    expect(r.status).toBe(3);
    expect(r.called).toBe(false);
  });

  it('(N4) with both model catalog switches on, a refused start (no key) exits 3, does not call claude and sends the registry no request; a start goes on (exit 0, claude called) and the silent registry does not hold it', async () => {
    const registry = await serveRegistry(() => null);
    const switches = (url) => ({ OMC_PROVIDER_MODEL_CATALOG: '1', OMC_PROVIDER_MODEL_CATALOG_REFRESH: '1', OMC_PROVIDER_MODEL_CATALOG_URL: url });
    try {
      const refused = fixture({ apiKey: { file: '/nonexistent/provider.key' } });
      const r = await refused.run(bg(refused, 'p'), switches(registry.url));
      expect(r.status).toBe(3);
      expect(r.called).toBe(false);
      expect(registry.state.hits).toBe(0);

      const f = fixture();
      const began = Date.now();
      const started = await f.run(bg(f, 'p'), switches(registry.url));
      expect(started.status, started.stderr).toBe(0);
      expect(started.called).toBe(true);
      // The refresh gives up after 10 s; the launcher must not wait for it.
      expect(Date.now() - began).toBeLessThan(5000);
      // The refresh child reached the registry (the request is the positive control of the refused start above).
      await waitUntil(() => registry.state.hits === 1);
      await registry.close();
      await waitRefreshChildGone(join(f.dir, 'state'));
    } finally {
      await registry.close();
    }
  });

  it('(N4b) a refresh against a loopback registry writes its payload to the catalog cache, and the refresh child exits before the test ends', async () => {
    const registry = await serveRegistry(() => REGISTRY);
    try {
      const f = fixture();
      const r = await f.run(bg(f, 'p'), { OMC_PROVIDER_MODEL_CATALOG: '1', OMC_PROVIDER_MODEL_CATALOG_REFRESH: '1', OMC_PROVIDER_MODEL_CATALOG_URL: registry.url });
      expect(r.status, r.stderr).toBe(0);
      const cache = join(f.dir, 'state', 'catalog', 'models.json');
      await waitUntil(() => existsSync(cache));
      await waitRefreshChildGone(join(f.dir, 'state'));
      expect(JSON.parse(readFileSync(cache, 'utf8')).models['glm-5']).toEqual({ context: 1000000, output: 131072 });
      expect(registry.state.hits).toBe(1);
    } finally {
      await registry.close();
    }
  });

  it('(N3) without a profile file the launcher exits with 2 and does not call claude', async () => {
    const f = fixture();
    const r = await f.run(bg(f, 'p'), { OMC_PROVIDER_PROFILES_FILE: join(f.dir, 'missing.jsonc') });
    expect(r.status).toBe(2);
    expect(r.called).toBe(false);
  });

  it('(N4) a failing provider catalog refresh does not fail the start; its one line goes to the refresh log', async () => {
    const f = fixture();
    const r = await f.run(bg(f, 'p'), { OMC_PROVIDER_CATALOG_URL: 'https://127.0.0.1:1/providers.json', OMC_PROVIDER_CATALOG_AUTO_UPDATE: '1' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.called).toBe(true);
    const log = join(f.dir, 'state', 'catalog', 'refresh.log');
    for (let i = 0; i < 200 && !existsSync(log); i += 1) await wait(50);
    expect(existsSync(log)).toBe(true);
    expect(readFileSync(log, 'utf8').trim().split('\n')).toHaveLength(1);
  });

  it('(N5) without the auto switch the start starts no catalog refresh within one second', async () => {
    const f = fixture();
    const r = await f.run(bg(f, 'p'), { OMC_PROVIDER_CATALOG_URL: 'https://127.0.0.1:1/providers.json' });
    expect(r.status, r.stderr).toBe(0);
    await wait(1000);
    expect(existsSync(join(f.dir, 'state', 'catalog'))).toBe(false);
  });

  // The settings.json of the user: its env block is written to <home>/.claude/settings.json (the default config directory of the fixture).
  const userSettings = (f, body) => {
    mkdirSync(join(f.env.HOME, '.claude'), { recursive: true });
    writeFileSync(join(f.env.HOME, '.claude', 'settings.json'), typeof body === 'string' ? body : `${json({ env: body }, null, 2)}\n`);
  };

  it('(S1) a switch of the user settings.json reaches the launcher when the shell does not set it: a translated main session starts through a running gateway (exit 0)', async () => {
    const f = fixture({ models: TRANSLATED_MODELS });
    userSettings(f, { OMC_PROVIDER_TRANSLATED_MAIN: '1' });
    const r = await withGateway(f, () => f.run(bg(f, 'prompt')));
    expect(r.status, r.stderr).toBe(0);
    expect(r.called).toBe(true);
  });

  it('(S2) the shell wins over settings.json, an empty shell value too: the translated main session is refused with exit 2 for shell 0 and for shell empty', async () => {
    const f = fixture({ models: TRANSLATED_MODELS });
    userSettings(f, { OMC_PROVIDER_TRANSLATED_MAIN: '1' });
    for (const value of ['0', '']) {
      const r = await f.run(bg(f, 'prompt'), { OMC_PROVIDER_TRANSLATED_MAIN: value });
      expect(r.status, `shell value ${JSON.stringify(value)}`).toBe(2);
      expect(r.called).toBe(false);
      expect(r.stderr).toContain('OMC_PROVIDER_TRANSLATED_MAIN');
    }
  });

  it('(S3) a value the reader does not accept is not loaded: a string other than 1 or 0, and a number, leave the refusal in place (exit 2)', async () => {
    for (const value of ['yes', 1]) {
      const f = fixture({ models: TRANSLATED_MODELS });
      userSettings(f, { OMC_PROVIDER_TRANSLATED_MAIN: value });
      const r = await f.run(bg(f, 'prompt'));
      expect(r.status, `settings value ${JSON.stringify(value)}`).toBe(2);
      expect(r.called).toBe(false);
    }
  });

  it('(S4) a project settings.json is never read: a launcher started in a project whose .claude/settings.json sets the switch still refuses (exit 2)', () => {
    const f = fixture({ models: TRANSLATED_MODELS });
    const project = join(f.dir, 'project');
    mkdirSync(join(project, '.claude'), { recursive: true });
    writeFileSync(join(project, '.claude', 'settings.json'), json({ env: { OMC_PROVIDER_TRANSLATED_MAIN: '1' } }));
    const r = spawnSync(process.execPath, [LAUNCH, ...bg(f, 'prompt')], { cwd: project, env: { ...f.env, OMC_PROVIDER_CLAUDE_BIN: starter }, encoding: 'utf8' });
    expect(r.status).toBe(2);
  });

  it('(S5) a broken settings.json gives one line on stderr without the file content, and the start goes on to its own refusal (exit 2)', async () => {
    const f = fixture({ models: TRANSLATED_MODELS });
    userSettings(f, '{"env": {"OMC_PROVIDER_TRANSLATED_MAIN": "1", "SECRET_NAME": "secret-value-xyz",}\n');
    const r = await f.run(bg(f, 'prompt'));
    expect(r.status).toBe(2);
    const lines = r.stderr.split('\n').filter((line) => line.includes('settings.json'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('not valid JSON');
    expect(r.stderr).not.toContain('secret-value-xyz');
    expect(r.stderr).toContain('wireApi');
  });

  it('(S6) provider-accounts-launch and provider-proxy read the switch of settings.json too: a kiro profile is refused for OMC_KIRO without it and passes that check with it', () => {
    const kiro = { opus: { id: 'kiro-large', wireApi: 'kiro' }, sonnet: { id: 'kiro-large', wireApi: 'kiro' }, haiku: { id: 'kiro-small', wireApi: 'kiro' } };
    const f = fixture({ models: kiro });
    const without = spawnSync(process.execPath, [ACCOUNTS_LAUNCH], { env: f.env, encoding: 'utf8' });
    expect(without.status).toBe(2);
    expect(without.stderr).toContain('set OMC_KIRO=1');
    const proxyWithout = spawnSync(process.execPath, [PROXY, 'status', '--profile', 'acme'], { env: f.env, encoding: 'utf8' });
    expect(proxyWithout.stderr).toContain('set OMC_KIRO=1');
    userSettings(f, { OMC_KIRO: '1' });
    const accounts = spawnSync(process.execPath, [ACCOUNTS_LAUNCH], { env: f.env, encoding: 'utf8' });
    expect(accounts.stderr).not.toContain('set OMC_KIRO=1');
    expect(accounts.stderr).toContain('the account pool is off');
    const proxy = spawnSync(process.execPath, [PROXY, 'status', '--profile', 'acme'], { env: f.env, encoding: 'utf8' });
    expect(proxy.stderr).not.toContain('set OMC_KIRO=1');
    expect(proxy.status).not.toBe(2);
  });

  describe('loadUserSwitches (lib/user-switches.cjs)', () => {
    const { loadUserSwitches } = requireCjs(USER_SWITCHES);
    // A home whose default config directory holds the settings.json body given (an object is written as its env block).
    const homeWith = (name, body) => {
      const dir = join(tmp.dir, 'home-' + name);
      mkdirSync(join(dir, '.claude'), { recursive: true });
      if (body !== undefined) writeFileSync(join(dir, '.claude', 'settings.json'), typeof body === 'string' ? body : json({ env: body }));
      return dir;
    };
    const load = (env, home) => {
      const lines = [];
      loadUserSwitches(env, { home, reportError: (line) => lines.push(line) });
      return lines;
    };
    const ALL = { OMC_KIRO: '1', OMC_MOA: '0', OMC_PROVIDER_MODEL_CATALOG: '1', OMC_PROVIDER_MODEL_CATALOG_REFRESH: '1', OMC_PROVIDER_CATALOG_AUTO_UPDATE: '1', OMC_PROVIDER_CATALOG_URL: 'https://catalog.acme.example/providers.json', OMC_PROVIDER_TRANSLATED_MAIN: '1' };

    it('(U1) every listed name is set from the file when the shell does not set it; the value is the file value', () => {
      const env = {};
      expect(load(env, homeWith('u1', { ...ALL }))).toEqual([]);
      expect(env).toEqual(ALL);
    });

    it('(U2) a shell value wins, an empty one too; the other names still come from the file', () => {
      const env = { OMC_KIRO: '', OMC_MOA: '1' };
      load(env, homeWith('u2', { ...ALL }));
      expect(env.OMC_KIRO).toBe('');
      expect(env.OMC_MOA).toBe('1');
      expect(env.OMC_PROVIDER_TRANSLATED_MAIN).toBe('1');
    });

    it('(U3) names outside the list, test-only names, and values the reader does not accept are skipped', () => {
      const env = {};
      load(env, homeWith('u3', {
        OMC_PROVIDER_RESCUE_THRESHOLD: '2', OMC_PROVIDER_RESCUE_ADVISOR_LIMIT: '2', OMC_PROVIDER_ADVISOR_MODEL: 'opus', OMC_PROVIDER_API_KEY_FILE: '/nonexistent/key', OMC_PROVIDER_BASE_URL: 'http://127.0.0.1:9',
        OMC_PROVIDER_CLAUDE_BIN: '/bin/false', OMC_PROVIDER_MODEL_CATALOG_URL: 'http://127.0.0.1:9/x', OMC_FOO: '1', OTHER: 'x',
        OMC_KIRO: 'yes', OMC_MOA: '', OMC_PROVIDER_TRANSLATED_MAIN: 1, OMC_PROVIDER_CATALOG_URL: 'http://catalog.acme.example/x', OMC_PROVIDER_CATALOG_AUTO_UPDATE: 'true',
        OMC_PROVIDER_RESCUE: 'TURBO', OMC_PROVIDER_DENIAL_NOTICE: 'yes',
      }));
      expect(env).toEqual({});
    });

    // The switches set for an environment holding only the config variables given, and the home given.
    const switchesFor = (configEnv, home) => {
      const env = { ...configEnv };
      load(env, home);
      delete env.CLAUDE_CONFIG_DIR;
      delete env.OMC_CLAUDE_CONFIG_DIR;
      return env;
    };

    it('(U4) the config directory is CLAUDE_CONFIG_DIR, else OMC_CLAUDE_CONFIG_DIR (a blank CLAUDE_CONFIG_DIR does not count), else <home>/.claude', () => {
      const home = homeWith('u4', { OMC_MOA: '0' });
      const cfg = join(tmp.dir, 'u4-cfg');
      mkdirSync(cfg, { recursive: true });
      writeFileSync(join(cfg, 'settings.json'), json({ env: { OMC_MOA: '1' } }));
      const omc = join(tmp.dir, 'u4-omc');
      mkdirSync(omc, { recursive: true });
      writeFileSync(join(omc, 'settings.json'), json({ env: { OMC_KIRO: '1' } }));
      expect(switchesFor({ CLAUDE_CONFIG_DIR: cfg, OMC_CLAUDE_CONFIG_DIR: omc }, home)).toEqual({ OMC_MOA: '1' });
      expect(switchesFor({ CLAUDE_CONFIG_DIR: '  ', OMC_CLAUDE_CONFIG_DIR: omc }, home)).toEqual({ OMC_KIRO: '1' });
      expect(switchesFor({}, home)).toEqual({ OMC_MOA: '0' });
    });

    it('(U5) a missing settings.json sets nothing and reports nothing', () => {
      const env = {};
      expect(load(env, homeWith('u5'))).toEqual([]);
      expect(env).toEqual({});
    });

    it('(U6) an unreadable or broken settings.json gives one fixed line each, without the file content, and sets nothing', () => {
      const broken = load({}, homeWith('u6', '{"env": {"OMC_KIRO": "1", "SECRET_NAME": "secret-value-xyz",}'));
      expect(broken).toHaveLength(1);
      expect(broken[0]).toContain('not valid JSON');
      expect(broken[0]).not.toContain('secret-value-xyz');
      const asDirectory = homeWith('u6-dir');
      mkdirSync(join(asDirectory, '.claude', 'settings.json'));
      const dir = load({}, asDirectory);
      expect(dir).toHaveLength(1);
      expect(dir[0]).toContain('could not be read');
      const env = {};
      load(env, homeWith('u6-env', { OMC_KIRO: 1 }));
      expect(env).toEqual({});
    });

    it('(U7) requiring the module changes nothing in process.env: the switches are loaded only when a program calls the function', () => {
      const before = { ...process.env };
      delete requireCjs.cache[requireCjs.resolve(USER_SWITCHES)];
      requireCjs(USER_SWITCHES);
      expect({ ...process.env }).toEqual(before);
    });
  });

  // The other programs a terminal starts (provider-team, provider-task, provider-accounts, provider-catalog, provider-local-service,
  // provider-task-log, provider-quota-guard) read the same switches of settings.json. provider-team starts `omc team` through PATH: a fake omc records its environment.
  describe('switches of settings.json in the other programs', () => {
    const KIRO_MODELS = { opus: { id: 'kiro-large', wireApi: 'kiro' }, sonnet: { id: 'kiro-large', wireApi: 'kiro' }, haiku: { id: 'kiro-small', wireApi: 'kiro' } };
    const program = (name) => fileURLToPath(new URL(`../../../scripts/provider/${name}`, import.meta.url));
    // Runs a program with the fixture environment; `settings` writes the env block of the user's settings.json, `shell` adds to the environment.
    const runIn = (f, name, args, { settings, shell = {}, path } = {}) => {
      if (settings !== undefined) {
        mkdirSync(join(f.env.HOME, '.claude'), { recursive: true });
        writeFileSync(join(f.env.HOME, '.claude', 'settings.json'), json({ env: settings }));
      }
      const env = { ...f.env, ...shell };
      if (path !== undefined) env.PATH = path;
      return spawnSync(process.execPath, [program(name), ...args], { env, encoding: 'utf8', cwd: f.dir, timeout: 20000 });
    };
    // A fake `omc` on PATH that writes its environment to a file: the record of what provider-team passes to `omc team`.
    const fakeOmc = (f) => {
      const bin = join(f.dir, 'omc-bin');
      mkdirSync(bin, { recursive: true });
      const record = join(f.dir, 'omc-env.json');
      writeFileSync(join(bin, 'omc'), `#!${process.execPath}\nrequire('node:fs').writeFileSync(${json(record)}, JSON.stringify(process.env));\n`, { mode: 0o755 });
      return { path: `${bin}:${dirname(process.execPath)}:/bin`, record };
    };

    it('(O1) provider-team: RESCUE and DENIAL_NOTICE of settings.json reach the omc team call and its worker passthrough; the shell value wins over the file', () => {
      const f = fixture();
      const omc = fakeOmc(f);
      const r = runIn(f, 'provider-team.cjs', ['1:claude:executor', 'task'], { settings: { OMC_PROVIDER_RESCUE: 'active', OMC_PROVIDER_DENIAL_NOTICE: '1' }, path: omc.path });
      expect(r.status, r.stderr).toBe(0);
      const seen = JSON.parse(readFileSync(omc.record, 'utf8'));
      expect(seen.OMC_PROVIDER_RESCUE).toBe('active');
      expect(seen.OMC_PROVIDER_DENIAL_NOTICE).toBe('1');
      expect(seen.OMC_TEAM_WORKER_ENV_PASSTHROUGH.split(',')).toContain('OMC_PROVIDER_RESCUE');
      const shell = runIn(f, 'provider-team.cjs', ['1:claude:executor', 'task'], { settings: { OMC_PROVIDER_RESCUE: 'active' }, shell: { OMC_PROVIDER_RESCUE: 'off' }, path: omc.path });
      expect(shell.status, shell.stderr).toBe(0);
      expect(JSON.parse(readFileSync(omc.record, 'utf8')).OMC_PROVIDER_RESCUE).toBe('off');
    });

    it('(O2) provider-team without the switches: neither RESCUE nor DENIAL_NOTICE reaches omc team', () => {
      const f = fixture();
      const omc = fakeOmc(f);
      const r = runIn(f, 'provider-team.cjs', ['1:claude:executor', 'task'], { path: omc.path });
      expect(r.status, r.stderr).toBe(0);
      const seen = JSON.parse(readFileSync(omc.record, 'utf8'));
      expect(seen.OMC_PROVIDER_RESCUE).toBeUndefined();
      expect(seen.OMC_PROVIDER_DENIAL_NOTICE).toBeUndefined();
    });

    it('(O3) provider-team with OMC_KIRO=1 in settings.json passes the kiro check and starts omc (exit 0); without it the kiro profile is refused (exit 2)', () => {
      const f = fixture({ models: KIRO_MODELS });
      const omc = fakeOmc(f);
      const without = runIn(f, 'provider-team.cjs', ['1:claude:executor', 'task'], { path: omc.path });
      expect(without.status).toBe(2);
      expect(without.stderr).toContain('set OMC_KIRO=1');
      const withSwitch = runIn(f, 'provider-team.cjs', ['1:claude:executor', 'task'], { settings: { OMC_KIRO: '1' }, path: omc.path });
      expect(withSwitch.status, withSwitch.stderr).toBe(0);
      expect(JSON.parse(readFileSync(omc.record, 'utf8')).OMC_KIRO).toBe('1');
    });

    it('(O4) provider-task list with OMC_KIRO=1 in settings.json: the kiro profile loads (exit 0); an empty shell value wins over the file (exit 2)', () => {
      const f = fixture({ models: KIRO_MODELS });
      const r = runIn(f, 'provider-task.cjs', ['list'], { settings: { OMC_KIRO: '1' } });
      expect(r.status, r.stderr).toBe(0);
      const empty = runIn(f, 'provider-task.cjs', ['list'], { settings: { OMC_KIRO: '1' }, shell: { OMC_KIRO: '' } });
      expect(empty.status).toBe(2);
      expect(empty.stderr).toContain('set OMC_KIRO=1');
    });

    it('(O5) provider-accounts list with OMC_KIRO=1 in settings.json: the kiro check passes (exit 0)', () => {
      const f = fixture({ models: KIRO_MODELS });
      const r = runIn(f, 'provider-accounts.cjs', ['list'], { settings: { OMC_KIRO: '1' } });
      expect(r.status, r.stderr).toBe(0);
    });

    it('(O6) provider-catalog update reads OMC_PROVIDER_CATALOG_URL from settings.json: no "needs a URL" refusal (loopback port 1, refused at once)', () => {
      const f = fixture();
      const without = runIn(f, 'provider-catalog.cjs', ['update']);
      expect(without.status).toBe(2);
      const r = runIn(f, 'provider-catalog.cjs', ['update'], { settings: { OMC_PROVIDER_CATALOG_URL: 'https://127.0.0.1:1/providers.json' } });
      expect(r.stderr).not.toContain('needs a URL');
      expect(r.status).not.toBe(2);
    });

    it('(O7) provider-local-service status, provider-task-log and provider-quota-guard --once: the kiro refusal is gone with OMC_KIRO=1 in settings.json', () => {
      const f = fixture({ models: KIRO_MODELS });
      const refused = runIn(f, 'provider-local-service.cjs', ['status']);
      expect(refused.stderr).toContain('set OMC_KIRO=1');
      const status = runIn(f, 'provider-local-service.cjs', ['status'], { settings: { OMC_KIRO: '1' } });
      expect(status.stderr).not.toContain('set OMC_KIRO=1');
      const log = runIn(f, 'provider-task-log.cjs', ['no-such-task'], { settings: { OMC_KIRO: '1' } });
      expect(log.stderr).not.toContain('set OMC_KIRO=1');
      const guard = runIn(f, 'provider-quota-guard.cjs', ['--once'], { settings: { OMC_KIRO: '1' } });
      expect(guard.stderr).not.toContain('set OMC_KIRO=1');
    });
  });
});
