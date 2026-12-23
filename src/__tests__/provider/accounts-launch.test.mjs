/* global process */
// Account session launcher (scripts/provider/provider-accounts-launch.cjs) and the refusal of a subscription account without the gateway.
// The gateway is a stub process with the marker tokens and state files (the real server is covered by proxy-accounts.test.mjs).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import { createRequire } from 'node:module';
import { makeTmp, stubProxyProcess } from './_helpers.mjs';

const require = createRequire(import.meta.url);
const ACCOUNTS_LAUNCH = fileURLToPath(new URL('../../../scripts/provider/provider-accounts-launch.cjs', import.meta.url));
const PROVIDER_ACCOUNTS = fileURLToPath(new URL('../../../scripts/provider/provider-accounts.cjs', import.meta.url));
const LAUNCH = fileURLToPath(new URL('../../../scripts/provider/provider-launch.cjs', import.meta.url));
const { loadProfile, statePath } = require('../../../scripts/provider/lib/profile.cjs');
const settingsLib = require('../../../scripts/provider/lib/settings.cjs');
const GUARD = fileURLToPath(new URL('../../../scripts/provider/provider-bash-guard.cjs', import.meta.url));
const TOKEN = 'client-token-0123456789';
const KEY = 'FAKE-TOKEN-abcdefghijklmnop';
const PORT = 41777;
const ANTHROPIC_TARGET = 'https://api.anthropic.com';
const FOREIGN_TARGET = 'https://llm.acme.example/anthropic';
const json = JSON.stringify;

describe.skipIf(process.platform === 'win32')('account session launcher', () => {
  let tmp;
  let counter = 0;
  let fakeClaude;
  beforeAll(() => {
    tmp = makeTmp('accounts-launch-');
    // Fake claude: writes argv and the whole environment to $HOME/fake.json, then exits 0. FAKE_CLAUDE_MODE=exit7 exits 7; =signal is killed by SIGTERM.
    fakeClaude = join(tmp.dir, 'fake-claude');
    writeFileSync(fakeClaude, [
      `#!${process.execPath}`,
      "const fs = require('node:fs');",
      'fs.writeFileSync(process.env.HOME + "/fake.json", JSON.stringify({ argv: process.argv.slice(2), env: process.env }));',
      "if (process.env.FAKE_CLAUDE_MODE === 'exit7') process.exit(7);",
      "if (process.env.FAKE_CLAUDE_MODE === 'signal') process.kill(process.pid, 'SIGTERM');",
      'process.exit(0);',
      '',
    ].join('\n'), { mode: 0o755 });
    chmodSync(fakeClaude, 0o755);
  });
  afterAll(() => tmp.cleanup());

  // A fresh case: profile file with one oauth-token account (key file holds KEY), the pool switch as given, the settings file of the launcher.
  function fixture({ pool = true, accounts, baseUrl = ANTHROPIC_TARGET, transport = 'gateway' } = {}) {
    counter += 1;
    const dir = join(tmp.dir, `c${counter}`);
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true, mode: 0o700 });
    const keyFile = join(dir, 'main.token');
    writeFileSync(keyFile, `${KEY}\n`, { mode: 0o600 });
    const providers = join(dir, 'providers.jsonc');
    const profile = {
      baseUrl,
      accounts: accounts ?? [{ id: 'main', label: 'main', type: 'oauth-token', key: { file: keyFile } }],
      accountPool: { enabled: pool, transport },
      stateDir: join(dir, 'state'),
      shimNames: [],
      models: { opus: { id: 'acme-large' }, sonnet: { id: 'acme-large' }, haiku: { id: 'acme-small' }, default: 'sonnet' },
      modelIdPrefixes: ['acme-'],
      roles: ['executor'],
      limits: { maxSessions: 6 },
    };
    writeFileSync(providers, json({ defaultProfile: 'acme', profiles: { acme: profile } }), { mode: 0o600 });
    const env = { PATH: process.env.PATH, HOME: home, OMC_PROVIDER_PROFILES_FILE: providers, OMC_PROVIDER_CLAUDE_BIN: fakeClaude };
    const original = join(dir, 'lane.json');
    writeFileSync(original, json({ env: { SESSION_ROLE: 'lane' } }), { mode: 0o600 });
    const { profile: loaded } = loadProfile(env);
    const accountsDir = statePath(loaded, env, 'accounts');
    const proxyDir = statePath(loaded, env, 'proxy');
    const run = (args, extra = {}, options = {}) => {
      rmSync(join(home, 'fake.json'), { force: true });
      const merged = { ...env, ...extra };
      for (const key of Object.keys(merged)) if (merged[key] === undefined) delete merged[key];
      const r = spawnSync(process.execPath, [ACCOUNTS_LAUNCH, ...args], { env: merged, cwd: options.cwd, encoding: 'utf8', timeout: 30000 });
      let seen = null;
      try { seen = JSON.parse(readFileSync(join(home, 'fake.json'), 'utf8')); } catch { /* claude not called */ }
      return { status: r.status, stdout: r.stdout, stderr: r.stderr, called: seen !== null, argv: seen?.argv ?? null, env: seen?.env ?? null };
    };
    return { dir, home, keyFile, original, providers, env, accountsDir, proxyDir, baseUrl, run, profile: loaded };
  }

  // A stub gateway: the live marker process and the state files the client reads (pid, port, target, client token).
  function gateway(f) {
    const stub = stubProxyProcess(join(f.dir, 'stub'));
    mkdirSync(f.proxyDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(f.proxyDir, 'proxy.pid'), `${stub.pid}\n`);
    writeFileSync(join(f.proxyDir, 'proxy.port'), `${PORT}\n`);
    writeFileSync(join(f.proxyDir, 'proxy.target'), `${f.baseUrl}\n`);
    writeFileSync(join(f.proxyDir, 'client-token'), `${TOKEN}\n`, { mode: 0o600 });
    return stub;
  }

  it('(U4) the resume options are read before a `--` terminator only: a prompt after it that names --session and --resume-on reaches claude intact', () => {
    const f = fixture({ transport: 'process' });
    const session = '11111111-2222-4333-8444-555555555555';
    const r = f.run(['--resume-on', 'main', '--session', session, '--', '--session', 'text', '--resume-on']);
    expect(r.status).toBe(0);
    expect(r.argv).toEqual(['--resume', session, '--', '--session', 'text', '--resume-on']);
  });

  it('(U5) --settings and --settings= after a `--` terminator are prompt text: no settings file is read from them and claude gets them intact', () => {
    const f = fixture({ transport: 'process' });
    const session = '11111111-2222-4333-8444-555555555555';
    const r = f.run(['--resume-on', 'main', '--session', session, '--', '--settings', 'missing.json', '--settings=/nope', '--bg']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.argv).toEqual(['--resume', session, '--', '--settings', 'missing.json', '--settings=/nope', '--bg']);
  });

  it('(U6) --resume-on with the process transport: the key variables of every account leave the child environment, the leased token stays', () => {
    const f = fixture({ transport: 'process', accounts: [
      { id: 'main', label: 'main', type: 'oauth-token', key: { env: 'ACC_MAIN_TOKEN' } },
      { id: 'spare', label: 'spare', type: 'oauth-token', key: { env: 'ACC_SPARE_TOKEN' } },
    ] });
    const session = '11111111-2222-4333-8444-555555555555';
    const r = f.run(['--resume-on', 'main', '--session', session], { ACC_MAIN_TOKEN: 'tok-main', ACC_SPARE_TOKEN: 'tok-spare' });
    expect(r.status).toBe(0);
    expect(r.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('tok-main');
    expect(r.env.ACC_MAIN_TOKEN).toBeUndefined();
    expect(r.env.ACC_SPARE_TOKEN).toBeUndefined();
  });

  it('(U7) a config directory given only by OMC_CLAUDE_CONFIG_DIR reaches the child as CLAUDE_CONFIG_DIR, with ~ expanded', () => {
    const f = fixture({ transport: 'process' });
    const session = '11111111-2222-4333-8444-555555555555';
    const r = f.run(['--resume-on', 'main', '--session', session], { CLAUDE_CONFIG_DIR: undefined, OMC_CLAUDE_CONFIG_DIR: '~/cfg-omc' });
    expect(r.status).toBe(0);
    expect(r.env.CLAUDE_CONFIG_DIR).toBe(join(f.home, 'cfg-omc'));
    expect(r.env.OMC_CLAUDE_CONFIG_DIR).toBe(join(f.home, 'cfg-omc'));
  });

  it('(U4b) --resume-on given twice: exit 2, claude not called', () => {
    const f = fixture({ transport: 'process' });
    const r = f.run(['--resume-on', 'main', '--resume-on', 'main', '--session', '11111111-2222-4333-8444-555555555555', 'prompt']);
    expect(r.status).toBe(2);
    expect(r.called).toBe(false);
  });

  it('(U5) process transport with no usable claude binary: exit 127 and the account state is not written (the session is not pinned for a start that never ran)', () => {
    const f = fixture({ transport: 'process' });
    const r = f.run(['--resume-on', 'main', '--session', '11111111-2222-4333-8444-555555555555', 'prompt'], { OMC_PROVIDER_CLAUDE_BIN: join(f.dir, 'missing-claude') });
    expect(r.status).toBe(127);
    expect(existsSync(join(f.accountsDir, 'state.json'))).toBe(false);
  });

  it('(U2) process transport with a custom CLAUDE_CONFIG_DIR: the child gets OMC_CLAUDE_CONFIG_DIR with that directory, so its hooks resolve it under the scrub', () => {
    const f = fixture({ transport: 'process' });
    const dir = join(f.dir, 'cfg');
    const r = f.run(['--resume-on', 'main', '--session', '11111111-2222-4333-8444-555555555555', 'prompt'], { CLAUDE_CONFIG_DIR: dir });
    expect(r.status).toBe(0);
    expect(r.env.CLAUDE_CONFIG_DIR).toBe(dir);
    expect(r.env.OMC_CLAUDE_CONFIG_DIR).toBe(dir);
  });

  it('(U8) neither CLAUDE_CONFIG_DIR nor OMC_CLAUDE_CONFIG_DIR set: the process child gets no CLAUDE_CONFIG_DIR, so Claude Code reads ~/.claude.json', () => {
    const f = fixture({ transport: 'process' });
    const r = f.run(['--resume-on', 'main', '--session', '11111111-2222-4333-8444-555555555555', 'prompt'], { CLAUDE_CONFIG_DIR: undefined, OMC_CLAUDE_CONFIG_DIR: undefined });
    expect(r.status).toBe(0);
    expect(r.env).not.toHaveProperty('CLAUDE_CONFIG_DIR');
    // OMC_CLAUDE_CONFIG_DIR that names the default directory is no reason to set CLAUDE_CONFIG_DIR either.
    const pinned = f.run(['--resume-on', 'main', '--session', '11111111-2222-4333-8444-555555555555', 'prompt'], { CLAUDE_CONFIG_DIR: undefined, OMC_CLAUDE_CONFIG_DIR: join(f.home, '.claude') });
    expect(pinned.status).toBe(0);
    expect(pinned.env).not.toHaveProperty('CLAUDE_CONFIG_DIR');
  });

  it('(U8c) a config directory that names the default with a trailing separator sets no CLAUDE_CONFIG_DIR', () => {
    const f = fixture({ transport: 'process' });
    for (const named of ['~/.claude/', `${f.home}/.claude/`]) {
      const r = f.run(['--resume-on', 'main', '--session', '11111111-2222-4333-8444-555555555555', 'prompt'], { CLAUDE_CONFIG_DIR: undefined, OMC_CLAUDE_CONFIG_DIR: named });
      expect(r.status, r.stderr).toBe(0);
      expect(r.env).not.toHaveProperty('CLAUDE_CONFIG_DIR');
    }
  });

  it('(U9) a user settings file that sets a provider switch refuses the process resume: exit 2, claude not called', () => {
    const f = fixture({ transport: 'process' });
    mkdirSync(join(f.home, '.claude'), { recursive: true });
    writeFileSync(join(f.home, '.claude', 'settings.json'), json({ env: { CLAUDE_CODE_USE_BEDROCK: '1' } }), { mode: 0o600 });
    const r = f.run(['--resume-on', 'main', '--session', '11111111-2222-4333-8444-555555555555', 'prompt']);
    expect(r.status).toBe(2);
    expect(r.called).toBe(false);
    expect(r.stderr).toMatch(/env\.CLAUDE_CODE_USE_BEDROCK/);
  });

  it('(U9b) a user settings file that starts with a byte order mark is read as its JSON: the process resume starts', () => {
    const f = fixture({ transport: 'process' });
    mkdirSync(join(f.home, '.claude'), { recursive: true });
    writeFileSync(join(f.home, '.claude', 'settings.json'), `\uFEFF${json({ env: { SESSION_ROLE: 'lane' } })}`, { mode: 0o600 });
    const r = f.run(['--resume-on', 'main', '--session', '11111111-2222-4333-8444-555555555555', 'prompt']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.called).toBe(true);
  });

  it('(U8g) gateway start with neither variable: the child gets no CLAUDE_CONFIG_DIR, so Claude Code reads ~/.claude.json', async () => {
    const f = fixture();
    const stub = gateway(f);
    try {
      const r = f.run(['--bg', '--settings', f.original, 'prompt'], { CLAUDE_CONFIG_DIR: undefined, OMC_CLAUDE_CONFIG_DIR: undefined });
      expect(r.status, r.stderr).toBe(0);
      expect(r.env).not.toHaveProperty('CLAUDE_CONFIG_DIR');
      expect(r.env.OMC_CLAUDE_CONFIG_DIR).toBe(join(f.home, '.claude'));
    } finally {
      try { process.kill(stub.pid); } catch { /* already ended */ }
    }
  });

  it('(U9c) a --settings file that starts with a byte order mark is read as its JSON: an apiKeyHelper in it still refuses', () => {
    const f = fixture();
    writeFileSync(f.original, `\uFEFF${json({ apiKeyHelper: '/usr/bin/true', env: {} })}`);
    const r = f.run(['--bg', '--settings', f.original, 'prompt']);
    expect(r.status).toBe(2);
    expect(r.called).toBe(false);
    expect(r.stderr).toMatch(/apiKeyHelper/);
    expect(r.stderr).not.toMatch(/not valid JSON/);
  });

  it('(U9d) a --settings file that starts with a byte order mark is read as its JSON: the gateway start goes on', async () => {
    const f = fixture();
    const stub = gateway(f);
    try {
      writeFileSync(f.original, `\uFEFF${json({ env: { SESSION_ROLE: 'lane' } })}`);
      const r = f.run(['--bg', '--settings', f.original, 'prompt']);
      expect(r.status, r.stderr).toBe(0);
      expect(r.called).toBe(true);
    } finally {
      try { process.kill(stub.pid); } catch { /* already ended */ }
    }
  });

  it('(U2b) gateway start with a custom CLAUDE_CONFIG_DIR: the child gets OMC_CLAUDE_CONFIG_DIR with that directory', async () => {
    const f = fixture();
    const stub = gateway(f);
    try {
      const dir = join(f.dir, 'cfg');
      const r = f.run(['--bg', '--settings', f.original, 'prompt'], { CLAUDE_CONFIG_DIR: dir });
      expect(r.status).toBe(0);
      expect(r.env.OMC_CLAUDE_CONFIG_DIR).toBe(dir);
    } finally {
      try { process.kill(stub.pid); } catch { /* already ended */ }
    }
  });

  it('(1) a profile with the pool switched off: exit 2, claude not called, no settings copy', () => {
    const f = fixture({ pool: false });
    const r = f.run(['--bg', '--settings', f.original, 'prompt']);
    expect(r.status).toBe(2);
    expect(r.called).toBe(false);
    expect(existsSync(join(f.accountsDir, 'settings'))).toBe(false);
  });

  it('(2) an unknown profile: exit 2 with the profile message, claude not called', () => {
    const f = fixture();
    const r = f.run(['--bg', '--settings', f.original, 'prompt'], { OMC_PROVIDER_PROFILE: 'nope' });
    expect(r.status).toBe(2);
    expect(r.called).toBe(false);
    expect(r.stderr).toMatch(/not defined/);
  });

  it('(3) an apiKeyHelper in the --settings file: exit 2, claude not called (the helper turns the subscription login off)', () => {
    const f = fixture();
    writeFileSync(f.original, json({ apiKeyHelper: '/usr/bin/true', env: {} }));
    const r = f.run(['--bg', '--settings', f.original, 'prompt']);
    expect(r.status).toBe(2);
    expect(r.called).toBe(false);
    expect(r.stderr).toMatch(/apiKeyHelper/);
  });

  it('(3b) an apiKeyHelper in the settings file of the user (HOME/.claude/settings.json), no --settings: exit 2, claude not called, no settings copy', () => {
    const f = fixture();
    mkdirSync(join(f.home, '.claude'), { recursive: true, mode: 0o700 });
    writeFileSync(join(f.home, '.claude', 'settings.json'), json({ apiKeyHelper: '/usr/bin/true' }));
    const r = f.run(['--bg', 'prompt']);
    expect(r.status).toBe(2);
    expect(r.called).toBe(false);
    expect(r.stderr).toMatch(/user settings file/);
    expect(existsSync(join(f.accountsDir, 'settings'))).toBe(false);
  });

  it('(3d) an env block of the user settings that sets a credential variable: exit 2, claude not called (Claude Code applies that block over the process environment)', () => {
    const f = fixture();
    mkdirSync(join(f.home, '.claude'), { recursive: true });
    writeFileSync(join(f.home, '.claude', 'settings.json'), json({ env: { ANTHROPIC_AUTH_TOKEN: 'x-auth' } }));
    const r = f.run(['--bg', '--settings', f.original, 'prompt']);
    expect(r.status).toBe(2);
    expect(r.called).toBe(false);
    expect(r.stderr).toMatch(/ANTHROPIC_AUTH_TOKEN/);
  });

  it('(3e) an env block of the --settings file that sets a credential variable: exit 2, claude not called', () => {
    const f = fixture();
    writeFileSync(f.original, json({ env: { SESSION_ROLE: 'lane', CLAUDE_CODE_OAUTH_TOKEN: 'x-oauth' } }));
    const r = f.run(['--bg', '--settings', f.original, 'prompt']);
    expect(r.status).toBe(2);
    expect(r.called).toBe(false);
    expect(r.stderr).toMatch(/CLAUDE_CODE_OAUTH_TOKEN/);
  });

  it('(4) no running gateway and none that starts (a key file is missing): exit 3, claude not called, no settings copy', () => {
    const broken = fixture({ accounts: [{ id: 'main', label: 'main', type: 'oauth-token', key: { file: '/nonexistent/main.token' } }] });
    const refused = broken.run(['--bg', '--settings', broken.original, 'prompt']);
    expect(refused.status).toBe(3);
    expect(refused.called).toBe(false);
    expect(refused.stderr).not.toContain('/nonexistent');
    expect(existsSync(join(broken.accountsDir, 'settings'))).toBe(false);
  });

  it('(5) a running gateway: the copy holds exactly the seven account keys, is 0600 under the state directory, the child gets no credential and the scrub flag', async () => {
    const f = fixture();
    const stub = gateway(f);
    try {
      const r = f.run(['--bg', '--settings', f.original, 'prompt'], { OMC_PROVIDER_CLAUDE_BIN: fakeClaude, ANTHROPIC_API_KEY: 'x-api', ANTHROPIC_AUTH_TOKEN: 'x-auth', CLAUDE_CODE_OAUTH_TOKEN: 'x-oauth' });
      expect(r.status, r.stderr).toBe(0);
      expect(r.called).toBe(true);
      // the copy: next to nothing of the user's, under the state directory
      const copy = r.argv[r.argv.indexOf('--settings') + 1];
      expect(copy).toMatch(/\/settings\/lane-[^/]*-accounts\.json$/);
      expect(statSync(copy).mode & 0o777).toBe(0o600);
      const settings = JSON.parse(readFileSync(copy, 'utf8'));
      const added = Object.keys(settings.env).filter((name) => name !== 'SESSION_ROLE').sort();
      expect(added).toEqual(['ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS', 'OMC_ACCOUNTS_GUARD', 'OMC_ACCOUNTS_PROFILE', 'OMC_ACCOUNTS_STATE_DIR', 'OMC_ACCOUNT_POOL', 'OMC_ALLOW_LOOPBACK_PROXY_PORT']);
      expect(settings.env).toMatchObject({
        SESSION_ROLE: 'lane',
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${PORT}`,
        ANTHROPIC_CUSTOM_HEADERS: `x-omc-accounts-token: ${TOKEN}`,
        OMC_ACCOUNT_POOL: 'anthropic',
        OMC_ALLOW_LOOPBACK_PROXY_PORT: String(PORT),
        OMC_ACCOUNTS_STATE_DIR: f.accountsDir,
        OMC_ACCOUNTS_PROFILE: 'acme',
      });
      expect(JSON.parse(settings.env.OMC_ACCOUNTS_GUARD).blockedCommands).toContain('claude');
      expect(settings.apiKeyHelper).toBeUndefined();
      expect(settings.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      expect(settings.env.PATH).toBeUndefined();
      expect(settings.env.OMC_PROVIDER).toBeUndefined();
      expect(settings.hooks.PreToolUse.some((h) => h.hooks[0].command.includes('provider-bash-guard'))).toBe(true);
      // the child: the three credential variables removed, the scrub flag set
      expect(r.env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(r.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      expect(r.env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
      expect(r.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB).toBe('1');
      // the key of the account never reaches a command line or the output of the launcher
      const everything = `${r.argv.join(' ')}\n${r.stdout}\n${r.stderr}`;
      expect(everything).not.toContain(KEY);
      expect(everything).not.toContain(TOKEN);
      // the source file is untouched
      expect(JSON.parse(readFileSync(f.original, 'utf8'))).toEqual({ env: { SESSION_ROLE: 'lane' } });
    } finally {
      await stub.stop();
    }
  });

  it('(5b) a --settings file with a user ANTHROPIC_BASE_URL: the start says on stderr that the gateway replaces it, the copy keeps the user value in the marker, and disable puts it back', async () => {
    const f = fixture();
    const stub = gateway(f);
    try {
      const userUrl = 'https://user-gateway.example/anthropic';
      const source = join(f.dir, 'user-base.json');
      writeFileSync(source, json({ env: { SESSION_ROLE: 'lane', ANTHROPIC_BASE_URL: userUrl } }), { mode: 0o600 });
      const r = f.run(['--bg', '--settings', source, 'prompt']);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stderr).toMatch(/ANTHROPIC_BASE_URL of the --settings file is replaced by the account gateway/);
      expect(r.stderr).not.toContain(userUrl);
      const copy = r.argv[r.argv.indexOf('--settings') + 1];
      expect(JSON.parse(readFileSync(copy, 'utf8')).env).toMatchObject({ ANTHROPIC_BASE_URL: `http://127.0.0.1:${PORT}`, OMC_ACCOUNTS_USER_BASE_URL: userUrl });
      const off = spawnSync(process.execPath, [PROVIDER_ACCOUNTS, 'disable', '--settings', copy], { env: f.env, encoding: 'utf8', timeout: 30000 });
      expect(off.status, off.stderr).toBe(0);
      expect(JSON.parse(readFileSync(copy, 'utf8')).env).toEqual({ SESSION_ROLE: 'lane', ANTHROPIC_BASE_URL: userUrl });
    } finally {
      await stub.stop();
    }
  });

  it('(5c) a --settings file without ANTHROPIC_BASE_URL: no replacement notice, and disable leaves no ANTHROPIC_BASE_URL and no marker in the copy', async () => {
    const f = fixture();
    const stub = gateway(f);
    try {
      const r = f.run(['--bg', '--settings', f.original, 'prompt']);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stderr).not.toMatch(/replaced by the account gateway/);
      const copy = r.argv[r.argv.indexOf('--settings') + 1];
      const off = spawnSync(process.execPath, [PROVIDER_ACCOUNTS, 'disable', '--settings', copy], { env: f.env, encoding: 'utf8', timeout: 30000 });
      expect(off.status, off.stderr).toBe(0);
      expect(JSON.parse(readFileSync(copy, 'utf8')).env).toEqual({ SESSION_ROLE: 'lane' });
    } finally {
      await stub.stop();
    }
  });

  it('(6) without --settings and without --bg: the copy starts from an empty object, is removed when the child ends', async () => {
    const f = fixture();
    const stub = gateway(f);
    try {
      const r = f.run(['prompt']);
      expect(r.status, r.stderr).toBe(0);
      const copy = r.argv[r.argv.indexOf('--settings') + 1];
      expect(copy.startsWith(join(f.accountsDir, 'settings', 'session-'))).toBe(true);
      expect(existsSync(copy)).toBe(false);
      expect(readdirSync(join(f.accountsDir, 'settings'))).toEqual([]);
    } finally {
      await stub.stop();
    }
  });

  it('(12) a background start (--bg) without --settings keeps its copy after the starter returns, and a later start does not sweep it', async () => {
    const f = fixture();
    const stub = gateway(f);
    try {
      const r = f.run(['--bg', 'prompt']);
      expect(r.status, r.stderr).toBe(0);
      const copy = r.argv[r.argv.indexOf('--settings') + 1];
      expect(copy.startsWith(join(f.accountsDir, 'settings', 'background-'))).toBe(true);
      expect(existsSync(copy)).toBe(true);
      const later = f.run(['--bg', 'prompt']);
      expect(later.status, later.stderr).toBe(0);
      expect(existsSync(copy)).toBe(true);
    } finally {
      await stub.stop();
    }
  });

  it('(12b) a background copy older than seven days is swept by a later start; a fresh background copy stays', async () => {
    const f = fixture();
    const stub = gateway(f);
    try {
      const dir = join(f.accountsDir, 'settings');
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const old = join(dir, 'background-111.json');
      const fresh = join(dir, 'background-222.json');
      writeFileSync(old, '{}\n', { mode: 0o600 });
      writeFileSync(fresh, '{}\n', { mode: 0o600 });
      const eightDays = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
      utimesSync(old, eightDays, eightDays);
      const r = f.run(['--bg', 'prompt']);
      expect(r.status, r.stderr).toBe(0);
      expect(existsSync(old)).toBe(false);
      expect(existsSync(fresh)).toBe(true);
    } finally {
      await stub.stop();
    }
  });

  it('(16) a start with a `--` before the prompt: the copy flag goes before the terminator, so claude reads it as a flag and the prompt stays the last argument', async () => {
    const f = fixture();
    const stub = gateway(f);
    try {
      const r = f.run(['--bg', '--', 'fix it']);
      expect(r.status, r.stderr).toBe(0);
      expect(r.argv.indexOf('--settings')).toBeGreaterThan(-1);
      expect(r.argv.indexOf('--settings')).toBeLessThan(r.argv.indexOf('--'));
      expect(r.argv.at(-1)).toBe('fix it');
    } finally {
      await stub.stop();
    }
  });

  it('(8) a profile whose upstream is not Anthropic: exit 2, claude not called (the gateway would send Claude model names to a foreign provider)', async () => {
    const f = fixture({ baseUrl: FOREIGN_TARGET });
    const stub = gateway(f);
    try {
      const r = f.run(['--bg', '--settings', f.original, 'prompt']);
      expect(r.status).toBe(2);
      expect(r.called).toBe(false);
      expect(r.stderr).toMatch(/Anthropic/);
    } finally {
      await stub.stop();
    }
  });

  it('(9) --settings=<file> is refused: exit 2, claude not called (the apiKeyHelper check reads only the separate form)', async () => {
    const f = fixture();
    writeFileSync(f.original, json({ apiKeyHelper: '/usr/bin/true', env: {} }));
    const stub = gateway(f);
    try {
      const r = f.run(['--bg', `--settings=${f.original}`, 'prompt']);
      expect(r.status).toBe(2);
      expect(r.called).toBe(false);
      expect(r.stderr).toMatch(/--settings=/);
    } finally {
      await stub.stop();
    }
  });

  it('(10) a start sweeps the session copies of dead processes only: a copy of a live process stays whatever its age', async () => {
    const f = fixture();
    const stub = gateway(f);
    try {
      const settingsDir = join(f.accountsDir, 'settings');
      mkdirSync(settingsDir, { recursive: true, mode: 0o700 });
      const dead = join(settingsDir, 'session-999999999.json');
      const live = join(settingsDir, `session-${process.pid}.json`);
      writeFileSync(dead, '{}', { mode: 0o600 });
      writeFileSync(live, '{}', { mode: 0o600 });
      const old = (Date.now() - 2 * 86400_000) / 1000;
      utimesSync(live, old, old);
      const r = f.run(['--bg', 'prompt']);
      expect(r.status, r.stderr).toBe(0);
      expect(existsSync(dead)).toBe(false);
      expect(existsSync(live)).toBe(true);
    } finally {
      await stub.stop();
    }
  });

  it('(11) two --settings files with the same name in different directories get different copies', async () => {
    const f = fixture();
    const stub = gateway(f);
    try {
      mkdirSync(join(f.dir, 'a'), { recursive: true });
      mkdirSync(join(f.dir, 'b'), { recursive: true });
      const first = join(f.dir, 'a', 'lane.json');
      const second = join(f.dir, 'b', 'lane.json');
      writeFileSync(first, json({ env: { SESSION_ROLE: 'a' } }));
      writeFileSync(second, json({ env: { SESSION_ROLE: 'b' } }));
      const copyOf = (source) => {
        const r = f.run(['--bg', '--settings', source, 'prompt']);
        expect(r.status, r.stderr).toBe(0);
        return r.argv[r.argv.indexOf('--settings') + 1];
      };
      const copyA = copyOf(first);
      const copyB = copyOf(second);
      expect(copyA).not.toBe(copyB);
      expect(JSON.parse(readFileSync(copyA, 'utf8')).env.SESSION_ROLE).toBe('a');
    } finally {
      await stub.stop();
    }
  });

  it('(12) a --settings copy under the accounts settings directory (what the printed resume command names) is rewritten in place: one guard hook, the user keys stay', async () => {
    const f = fixture();
    const stub = gateway(f);
    try {
      const settingsDir = join(f.accountsDir, 'settings');
      mkdirSync(settingsDir, { recursive: true, mode: 0o700 });
      const copy = join(settingsDir, 'lane-copy.json');
      const seeded = settingsLib.addAccountsSession({ env: { SESSION_ROLE: 'lane' } }, { profile: f.profile, baseUrl: f.baseUrl, port: PORT, token: TOKEN, accountsDir: f.accountsDir, proxyDir: f.proxyDir, guardPath: GUARD });
      writeFileSync(copy, json(seeded), { mode: 0o600 });
      const r = f.run(['--bg', '--settings', copy, 'prompt']);
      expect(r.status, r.stderr).toBe(0);
      expect(r.argv[r.argv.indexOf('--settings') + 1]).toBe(copy);
      const settings = JSON.parse(readFileSync(copy, 'utf8'));
      expect(settings.env.SESSION_ROLE).toBe('lane');
      expect(settings.hooks.PreToolUse).toHaveLength(1);
    } finally {
      await stub.stop();
    }
  });

  it('(13) a session copy (session-<pid>.json) is not adopted through --settings: exit 2, claude not called, the copy is left alone', async () => {
    const f = fixture();
    const stub = gateway(f);
    try {
      const settingsDir = join(f.accountsDir, 'settings');
      mkdirSync(settingsDir, { recursive: true, mode: 0o700 });
      const copy = join(settingsDir, 'session-4242.json');
      writeFileSync(copy, json({ env: { SESSION_ROLE: 'x' } }), { mode: 0o600 });
      const r = f.run(['--bg', '--settings', copy, 'prompt']);
      expect(r.status).toBe(2);
      expect(r.called).toBe(false);
      expect(r.stderr).toMatch(/session copy/);
      expect(existsSync(copy)).toBe(true);
    } finally {
      await stub.stop();
    }
  });

  it('(14) a --settings copy named through a symlink of the settings directory is rewritten in place: no second copy', async () => {
    const f = fixture();
    const stub = gateway(f);
    try {
      const settingsDir = join(f.accountsDir, 'settings');
      mkdirSync(settingsDir, { recursive: true, mode: 0o700 });
      const link = join(f.dir, 'settings-link');
      symlinkSync(settingsDir, link);
      writeFileSync(join(settingsDir, 'lane-copy.json'), json({ env: { SESSION_ROLE: 'lane' } }), { mode: 0o600 });
      const r = f.run(['--bg', '--settings', join(link, 'lane-copy.json'), 'prompt']);
      expect(r.status, r.stderr).toBe(0);
      expect(readdirSync(settingsDir).sort()).toEqual(['lane-copy.json']);
    } finally {
      await stub.stop();
    }
  });

  it('(15) a start without --settings names its settings copy on stderr, so enable can be given the copy', async () => {
    const f = fixture();
    const stub = gateway(f);
    try {
      const r = f.run(['--bg', 'prompt']);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stderr).toMatch(/settings copy .*background-\d+\.json/);
    } finally {
      await stub.stop();
    }
  });

  it('(7c) a profile with an api-key and a subscription account, pool off and no gateway: provider-launch does not refuse it for the subscription account (the start stops at the missing api-key file, claude not called)', () => {
    const f = fixture({ pool: false, accounts: [{ id: 'main', label: 'main', type: 'api-key', key: { file: '/nonexistent/main.key' } }, { id: 'spare', label: 'spare', type: 'oauth-token', key: { file: '/nonexistent/spare.token' } }] });
    const r = spawnSync(process.execPath, [LAUNCH, '--bg', '--settings', f.original, 'prompt'], {
      env: { ...f.env, OMC_PROVIDER_CLAUDE_BIN: fakeClaude }, encoding: 'utf8', timeout: 30000,
    });
    expect(r.stderr).not.toMatch(/subscription account/);
    expect(r.status).toBe(3);
    expect(existsSync(join(f.dir, 'lane-provider.json'))).toBe(false);
    expect(existsSync(join(f.home, 'fake.json'))).toBe(false);
  });

  it('(7) a profile with a subscription account and no gateway: provider-launch refuses before it reads a key (exit 3, claude not called)', () => {
    const f = fixture();
    const r = spawnSync(process.execPath, [LAUNCH, '--bg', '--settings', f.original, 'prompt'], {
      env: { ...f.env, OMC_PROVIDER_CLAUDE_BIN: fakeClaude }, encoding: 'utf8', timeout: 30000,
    });
    expect(r.status).toBe(3);
    expect(r.stderr).toMatch(/subscription account/);
    expect(r.stderr).not.toContain(KEY);
    expect(existsSync(join(f.dir, 'lane-provider.json'))).toBe(false);
    expect(existsSync(join(f.home, 'fake.json'))).toBe(false);
  });

  it('(7d) the same profile with a running gateway: provider-launch starts through it (exit 0, claude called); its copy holds the client token and never the key', async () => {
    const f = fixture();
    const stub = gateway(f);
    try {
      const r = spawnSync(process.execPath, [LAUNCH, '--bg', '--settings', f.original, 'prompt'], {
        env: { ...f.env, OMC_PROVIDER_CLAUDE_BIN: fakeClaude }, encoding: 'utf8', timeout: 30000,
      });
      expect(r.stderr).not.toMatch(/subscription account/);
      expect(r.status, r.stderr).toBe(0);
      expect(existsSync(join(f.home, 'fake.json'))).toBe(true);
      const copyText = readFileSync(join(f.dir, 'lane-provider.json'), 'utf8');
      const copy = JSON.parse(copyText);
      expect(copy.env.ANTHROPIC_AUTH_TOKEN).toBe(TOKEN);
      expect(copyText).not.toContain(KEY);
      expect(copy.env.ANTHROPIC_BASE_URL).toContain(`127.0.0.1:${PORT}`);
      expect(copy.env.OMC_ALLOW_LOOPBACK_PROXY_PORT).toBe(String(PORT));
    } finally {
      await stub.stop();
    }
  });

  it('(7b) the same profile with the account pool off: the start is unchanged (exit 0, claude called, the copy holds the key as before)', () => {
    const f = fixture({ pool: false });
    const r = spawnSync(process.execPath, [LAUNCH, '--bg', '--settings', f.original, 'prompt'], {
      env: { ...f.env, OMC_PROVIDER_CLAUDE_BIN: fakeClaude }, encoding: 'utf8', timeout: 30000,
    });
    expect(r.stderr).not.toMatch(/subscription account/);
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(join(f.home, 'fake.json'))).toBe(true);
    expect(JSON.parse(readFileSync(join(f.dir, 'lane-provider.json'), 'utf8')).env.ANTHROPIC_AUTH_TOKEN).toBe(KEY);
  });

  it('(19) the launcher ends with the exit code of claude (7 as 7, a signal as 128 + its number) and removes the session copy of a start without --bg', async () => {
    const f = fixture();
    const stub = gateway(f);
    try {
      const exited = f.run(['prompt'], { FAKE_CLAUDE_MODE: 'exit7' });
      expect(exited.status).toBe(7);
      expect(exited.called).toBe(true);
      expect(readdirSync(join(f.accountsDir, 'settings'))).toEqual([]);
      const signaled = f.run(['prompt'], { FAKE_CLAUDE_MODE: 'signal' });
      expect(signaled.status).toBe(128 + 15);
      expect(readdirSync(join(f.accountsDir, 'settings'))).toEqual([]);
    } finally {
      await stub.stop();
    }
  });

  it('(20) no usable claude binary (the override names a missing file): exit 127, claude not called; a --settings file that does not exist: exit 2, no copy', async () => {
    const f = fixture();
    const stub = gateway(f);
    try {
      const noBinary = f.run(['--bg', 'prompt'], { OMC_PROVIDER_CLAUDE_BIN: join(f.dir, 'missing-claude') });
      expect(noBinary.status).toBe(127);
      expect(noBinary.called).toBe(false);
      const noSettings = f.run(['--bg', '--settings', join(f.dir, 'nope.json'), 'prompt']);
      expect(noSettings.status).toBe(2);
      expect(noSettings.called).toBe(false);
      expect(noSettings.stderr).toMatch(/does not exist/);
    } finally {
      await stub.stop();
    }
  });

  it('(21) a claude that cannot be executed (its interpreter is missing): the spawn error ends with 127 after the copy was written, and no copy stays, with --bg or without', async () => {
    const f = fixture();
    const stub = gateway(f);
    try {
      const broken = join(f.dir, 'broken-claude');
      writeFileSync(broken, '#!/nonexistent/interpreter\n', { mode: 0o755 });
      chmodSync(broken, 0o755);
      for (const args of [['--bg', 'prompt'], ['prompt']]) {
        const r = f.run(args, { OMC_PROVIDER_CLAUDE_BIN: broken });
        expect(r.status).toBe(127);
        expect(r.called).toBe(false);
        expect(readdirSync(join(f.accountsDir, 'settings'))).toEqual([]);
      }
    } finally {
      await stub.stop();
    }
  });

  it('(22) a --settings flag with no file, and a --settings file that is not a JSON object: exit 2, claude not called, no copy', async () => {
    const f = fixture();
    const stub = gateway(f);
    try {
      const noValue = f.run(['--bg', '--settings']);
      expect(noValue.status).toBe(2);
      const notObject = join(f.dir, 'array-settings.json');
      writeFileSync(notObject, '[1,2]', { mode: 0o600 });
      const array = f.run(['--bg', '--settings', notObject, 'prompt']);
      expect(array.status).toBe(2);
      expect(array.stderr).toMatch(/is not a JSON object/);
      expect(array.called).toBe(false);
      const copies = join(f.accountsDir, 'settings');
      expect(existsSync(copies) ? readdirSync(copies) : []).toEqual([]);
    } finally {
      await stub.stop();
    }
  });
  describe('--resume-on: the session goes on another account', () => {
    it('(8) process transport: no gateway; the child gets the account token only, the scrub flag, the pool state; the session is pinned and on the account', () => {
      const f = fixture({ transport: 'process' });
      const r = f.run(['--resume-on', 'main', '--session', 'sess-1', 'prompt']);
      expect(r.status, r.stderr).toBe(0);
      expect(r.called).toBe(true);
      expect(r.argv).toEqual(['--resume', 'sess-1', 'prompt']);
      expect(r.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(KEY);
      expect(r.env.CLAUDE_CODE_SUBPROCESS_ENV_SCRUB).toBe('1');
      expect(r.env.OMC_ACCOUNTS_STATE_DIR).toBe(f.accountsDir);
      expect(r.env.OMC_ACCOUNTS_PROFILE).toBe('acme');
      expect(r.env.OMC_ACCOUNT_POOL).toBeUndefined();
      expect(r.env.ANTHROPIC_BASE_URL).toBeUndefined();
      expect(existsSync(join(f.accountsDir, 'settings'))).toBe(false);
      const state = JSON.parse(readFileSync(join(f.accountsDir, 'state.json'), 'utf8'));
      expect(state.sessions['sess-1']).toMatchObject({ account: 'main', pin: { account: 'main', strict: false } });
      expect(`${r.argv.join(' ')}\n${r.stdout}\n${r.stderr}`).not.toContain(KEY);
    });

    it('(9) process transport with ANTHROPIC_API_KEY in the environment: exit 2, claude not called, nothing pinned', () => {
      const f = fixture({ transport: 'process' });
      const r = f.run(['--resume-on', 'main', '--session', 'sess-1'], { ANTHROPIC_API_KEY: 'x-api' });
      expect(r.status).toBe(2);
      expect(r.called).toBe(false);
      expect(r.stderr).toMatch(/ANTHROPIC_API_KEY/);
      expect(existsSync(join(f.accountsDir, 'state.json'))).toBe(false);
    });

    it.each([
      ['the gateway keys', { ANTHROPIC_BASE_URL: `http://127.0.0.1:${PORT}`, ANTHROPIC_CUSTOM_HEADERS: `x-omc-accounts-token: ${TOKEN}`, OMC_ACCOUNT_POOL: 'anthropic', OMC_ALLOW_LOOPBACK_PROXY_PORT: String(PORT) }],
      ['a foreign base URL', { ANTHROPIC_BASE_URL: FOREIGN_TARGET }],
    ])('process transport: %s of the caller environment stay out of the child, which gets the account token only', (_, extra) => {
      const f = fixture({ transport: 'process' });
      const r = f.run(['--resume-on', 'main', '--session', 'sess-1', 'prompt'], extra);
      expect(r.status, r.stderr).toBe(0);
      expect(r.called).toBe(true);
      for (const name of Object.keys(extra)) expect(r.env[name], name).toBeUndefined();
      expect(r.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(KEY);
    });

    it.each([
      ['the --settings file', 'argument', { env: { ANTHROPIC_BASE_URL: FOREIGN_TARGET } }, 'env.ANTHROPIC_BASE_URL'],
      ['the user settings.local.json', 'user-local', { apiKeyHelper: '/usr/bin/true' }, 'apiKeyHelper'],
      ['the project settings.json', 'project', { env: { CLAUDE_CODE_OAUTH_TOKEN: 'x-oauth' } }, 'env.CLAUDE_CODE_OAUTH_TOKEN'],
      ['the project settings.local.json', 'project-local', { env: { ANTHROPIC_BASE_URL: FOREIGN_TARGET } }, 'env.ANTHROPIC_BASE_URL'],
    ])('process transport refuses %s: exit 2, claude not called, the message names the file and the field only', (_, where, content, field) => {
      const f = fixture({ transport: 'process' });
      const project = join(f.dir, 'project');
      mkdirSync(join(project, '.claude'), { recursive: true });
      mkdirSync(join(f.home, '.claude'), { recursive: true });
      const target = {
        argument: f.original,
        'user-local': join(f.home, '.claude', 'settings.local.json'),
        project: join(project, '.claude', 'settings.json'),
        'project-local': join(project, '.claude', 'settings.local.json'),
      }[where];
      writeFileSync(target, json(content), { mode: 0o600 });
      const r = f.run(['--resume-on', 'main', '--session', 'sess-1', '--settings', f.original, 'prompt'], {}, { cwd: project });
      expect(r.status).toBe(2);
      expect(r.called).toBe(false);
      expect(r.stderr).toContain(field);
      expect(r.stderr).not.toContain(FOREIGN_TARGET);
      expect(r.stderr).not.toContain('x-oauth');
      expect(existsSync(join(f.accountsDir, 'state.json'))).toBe(false);
    });

    it.each([
      ['a --settings JSON that sets a foreign base URL', json({ env: { ANTHROPIC_BASE_URL: FOREIGN_TARGET } }), 'the --settings JSON sets env.ANTHROPIC_BASE_URL'],
      ['a --settings JSON that is not valid JSON', '{"env": {', 'the --settings JSON is not valid JSON'],
      ['a --settings file that does not exist', '/nonexistent/provider-settings.json', 'does not exist to check'],
    ])('process transport refuses %s: exit 2, claude not called, the message does not carry the foreign URL', (_, value, message) => {
      const f = fixture({ transport: 'process' });
      const r = f.run(['--resume-on', 'main', '--session', 'sess-1', '--settings', value, 'prompt']);
      expect(r.status).toBe(2);
      expect(r.called).toBe(false);
      expect(r.stderr).toContain(message);
      expect(r.stderr).not.toContain(FOREIGN_TARGET);
    });

    it('process transport: an inline --settings JSON with an Anthropic base URL passes the check, and the child gets the token', () => {
      const f = fixture({ transport: 'process' });
      const r = f.run(['--resume-on', 'main', '--session', 'sess-1', '--settings', json({ env: { ANTHROPIC_BASE_URL: ANTHROPIC_TARGET } }), 'prompt']);
      expect(r.status, r.stderr).toBe(0);
      expect(r.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(KEY);
    });

    it('process transport: an Anthropic base URL in the --settings env block passes the check, and the child gets the token', () => {
      const f = fixture({ transport: 'process' });
      writeFileSync(f.original, json({ env: { ANTHROPIC_BASE_URL: ANTHROPIC_TARGET } }), { mode: 0o600 });
      const r = f.run(['--resume-on', 'main', '--session', 'sess-1', '--settings', f.original, 'prompt']);
      expect(r.status, r.stderr).toBe(0);
      expect(r.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(KEY);
    });

    it('(10) an unknown account or a missing session id: exit 2, claude not called', () => {
      const f = fixture({ transport: 'process' });
      expect(f.run(['--resume-on', 'nobody', '--session', 'sess-1']).status).toBe(2);
      expect(f.run(['--resume-on', 'main']).status).toBe(2);
      expect(f.run(['--resume-on', 'main', '--session', 'bad/id']).status).toBe(2);
      expect(f.run(['--resume-on', 'main', '--session', 'sess-1']).called).toBe(true);
    });

    it('(11) a benched account: exit 3, claude not called, the session is not moved', () => {
      const f = fixture({ transport: 'process' });
      const { markFailure } = require('../../../scripts/provider/lib/accounts.cjs');
      markFailure(f.profile, f.env, { account: 'main', reason: 'retry_after', resetAt: Date.now() + 3_600_000 });
      const r = f.run(['--resume-on', 'main', '--session', 'sess-1']);
      expect(r.status).toBe(3);
      expect(r.called).toBe(false);
      expect(r.stderr).toMatch(/benched/);
      const state = JSON.parse(readFileSync(join(f.accountsDir, 'state.json'), 'utf8'));
      expect(state.sessions['sess-1']).toBeUndefined();
    });

    it('(12) gateway transport: the gateway starts as usual, the session resumes with the copy of the settings and is pinned to the account', async () => {
      const f = fixture();
      const stub = gateway(f);
      try {
        const r = f.run(['--resume-on', 'main', '--session', 'sess-1', 'prompt']);
        expect(r.status, r.stderr).toBe(0);
        expect(r.argv.slice(0, 2)).toEqual(['--resume', 'sess-1']);
        expect(r.argv).toContain('--settings');
        const state = JSON.parse(readFileSync(join(f.accountsDir, 'state.json'), 'utf8'));
        expect(state.sessions['sess-1'].pin).toEqual({ account: 'main', strict: false });
      } finally {
        await stub.stop();
      }
    });

    it('(13) process transport with a foreign ANTHROPIC_BASE_URL in the environment: the child gets no base URL and no gateway header, the account token goes to the default Anthropic address', () => {
      const f = fixture({ transport: 'process' });
      const r = f.run(['--resume-on', 'main', '--session', 'sess-1', 'prompt'], {
        ANTHROPIC_BASE_URL: FOREIGN_TARGET,
        ANTHROPIC_CUSTOM_HEADERS: 'x-omc-accounts-token: client-token-0123',
        OMC_ALLOW_LOOPBACK_PROXY_PORT: String(PORT),
      });
      expect(r.status, r.stderr).toBe(0);
      expect(r.called).toBe(true);
      expect(r.env.CLAUDE_CODE_OAUTH_TOKEN).toBe(KEY);
      expect(r.env.ANTHROPIC_BASE_URL).toBeUndefined();
      expect(r.env.ANTHROPIC_CUSTOM_HEADERS).toBeUndefined();
      expect(r.env.OMC_ALLOW_LOOPBACK_PROXY_PORT).toBeUndefined();
    });

    it('(14) process transport with a foreign ANTHROPIC_BASE_URL in the env block of the user settings: exit 2, claude not called, nothing pinned', () => {
      const f = fixture({ transport: 'process' });
      mkdirSync(join(f.home, '.claude'), { recursive: true });
      writeFileSync(join(f.home, '.claude', 'settings.json'), json({ env: { ANTHROPIC_BASE_URL: FOREIGN_TARGET } }), { mode: 0o600 });
      const r = f.run(['--resume-on', 'main', '--session', 'sess-1', 'prompt']);
      expect(r.status).toBe(2);
      expect(r.called).toBe(false);
      expect(r.stderr).toMatch(/ANTHROPIC_BASE_URL/);
      expect(existsSync(join(f.accountsDir, 'state.json'))).toBe(false);
    });

    it('(14b) process transport with a foreign ANTHROPIC_BASE_URL in the env block of the project settings of the working directory: exit 2, claude not called, nothing pinned', () => {
      const f = fixture({ transport: 'process' });
      const project = join(f.dir, 'project');
      mkdirSync(join(project, '.claude'), { recursive: true });
      writeFileSync(join(project, '.claude', 'settings.local.json'), json({ env: { ANTHROPIC_BASE_URL: FOREIGN_TARGET } }), { mode: 0o600 });
      const r = f.run(['--resume-on', 'main', '--session', 'sess-1', 'prompt'], {}, { cwd: project });
      expect(r.status).toBe(2);
      expect(r.called).toBe(false);
      expect(r.stderr).toMatch(/ANTHROPIC_BASE_URL/);
      expect(existsSync(join(f.accountsDir, 'state.json'))).toBe(false);
    });

    it('(14c) process transport with an apiKeyHelper in the project settings of the working directory: exit 2, claude not called', () => {
      const f = fixture({ transport: 'process' });
      const project = join(f.dir, 'project');
      mkdirSync(join(project, '.claude'), { recursive: true });
      writeFileSync(join(project, '.claude', 'settings.json'), json({ apiKeyHelper: '/bin/true' }), { mode: 0o600 });
      const r = f.run(['--resume-on', 'main', '--session', 'sess-1', 'prompt'], {}, { cwd: project });
      expect(r.status).toBe(2);
      expect(r.called).toBe(false);
      expect(existsSync(join(f.accountsDir, 'state.json'))).toBe(false);
    });

    it('(14d) process transport with a foreign ANTHROPIC_BASE_URL in the managed settings file: exit 2, claude not called, nothing pinned', () => {
      const f = fixture({ transport: 'process' });
      const managed = join(f.dir, 'managed-settings.json');
      writeFileSync(managed, json({ env: { ANTHROPIC_BASE_URL: FOREIGN_TARGET } }), { mode: 0o600 });
      const r = f.run(['--resume-on', 'main', '--session', 'sess-1', 'prompt'], { OMC_PROVIDER_MANAGED_SETTINGS_FILE: managed });
      expect(r.status).toBe(2);
      expect(r.called).toBe(false);
      expect(r.stderr).toMatch(/managed settings file/);
      expect(r.stderr).toMatch(/ANTHROPIC_BASE_URL/);
      expect(existsSync(join(f.accountsDir, 'state.json'))).toBe(false);
    });

    it('(14e) process transport with a foreign ANTHROPIC_BASE_URL in a managed settings drop-in (managed-settings.d): exit 2, claude not called, nothing pinned', () => {
      const f = fixture({ transport: 'process' });
      const managed = join(f.dir, 'managed-settings.json');
      writeFileSync(managed, json({}), { mode: 0o600 });
      mkdirSync(join(f.dir, 'managed-settings.d'), { recursive: true });
      writeFileSync(join(f.dir, 'managed-settings.d', '10-gateway.json'), json({ env: { ANTHROPIC_BASE_URL: FOREIGN_TARGET } }), { mode: 0o600 });
      const r = f.run(['--resume-on', 'main', '--session', 'sess-1', 'prompt'], { OMC_PROVIDER_MANAGED_SETTINGS_FILE: managed });
      expect(r.status).toBe(2);
      expect(r.called).toBe(false);
      expect(r.stderr).toMatch(/managed settings file/);
      expect(r.stderr).toMatch(/ANTHROPIC_BASE_URL/);
      expect(existsSync(join(f.accountsDir, 'state.json'))).toBe(false);
    });

    it('(14f) process transport with a foreign ANTHROPIC_BASE_URL in the env block of the --settings file: exit 2, claude not called, nothing pinned', () => {
      const f = fixture({ transport: 'process' });
      const source = join(f.dir, 'session-settings.json');
      writeFileSync(source, json({ env: { SESSION_ROLE: 'lane', ANTHROPIC_BASE_URL: FOREIGN_TARGET } }), { mode: 0o600 });
      const r = f.run(['--resume-on', 'main', '--session', 'sess-1', '--settings', source, 'prompt']);
      expect(r.status).toBe(2);
      expect(r.called).toBe(false);
      expect(r.stderr).toMatch(/the --settings file/);
      expect(r.stderr).toMatch(/ANTHROPIC_BASE_URL/);
      expect(existsSync(join(f.accountsDir, 'state.json'))).toBe(false);
    });

    it('(15) process transport with ANTHROPIC_AUTH_TOKEN in the environment, or an apiKeyHelper in the user settings: exit 2, claude not called', () => {
      const f = fixture({ transport: 'process' });
      const token = f.run(['--resume-on', 'main', '--session', 'sess-1'], { ANTHROPIC_AUTH_TOKEN: 'x-auth' });
      expect(token.status).toBe(2);
      expect(token.called).toBe(false);
      expect(token.stderr).toMatch(/ANTHROPIC_AUTH_TOKEN/);
      mkdirSync(join(f.home, '.claude'), { recursive: true });
      writeFileSync(join(f.home, '.claude', 'settings.json'), json({ apiKeyHelper: '/bin/true' }), { mode: 0o600 });
      const helper = f.run(['--resume-on', 'main', '--session', 'sess-1']);
      expect(helper.status).toBe(2);
      expect(helper.called).toBe(false);
      expect(existsSync(join(f.accountsDir, 'state.json'))).toBe(false);
    });

    it('(16) a session moved from one account to another: the session and its pin name the new account, and the journal records the move', () => {
      const mainKey = join(tmp.dir, 'move-main.token');
      const spareKey = join(tmp.dir, 'move-spare.token');
      writeFileSync(mainKey, `${KEY}\n`, { mode: 0o600 });
      writeFileSync(spareKey, 'FAKE-TOKEN-spare-0123456789\n', { mode: 0o600 });
      const f = fixture({
        transport: 'process',
        accounts: [
          { id: 'main', label: 'main', type: 'oauth-token', key: { file: mainKey } },
          { id: 'spare', label: 'spare', type: 'oauth-token', key: { file: spareKey } },
        ],
      });
      expect(f.run(['--resume-on', 'main', '--session', 'sess-1', 'prompt']).status).toBe(0);
      const moved = f.run(['--resume-on', 'spare', '--session', 'sess-1', 'prompt']);
      expect(moved.status, moved.stderr).toBe(0);
      expect(moved.env.CLAUDE_CODE_OAUTH_TOKEN).toBe('FAKE-TOKEN-spare-0123456789');
      const state = JSON.parse(readFileSync(join(f.accountsDir, 'state.json'), 'utf8'));
      expect(state.sessions['sess-1']).toMatchObject({ account: 'spare', pin: { account: 'spare', strict: false } });
      const journal = readFileSync(join(f.accountsDir, 'journal.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      expect(journal.some((row) => row.session === 'sess-1' && row.from === 'main' && row.to === 'spare')).toBe(true);
    });
  });
});

