/* global console, performance, process */
// Settings writer, key-helper command, shims, copy cleanup, worker arguments and the
// compaction switch.
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { fakeKeyFile, makeTmp, writeProfile, PLACEHOLDER_KEY } from './_helpers.mjs';

const require = createRequire(import.meta.url);
const settings = require('../../../scripts/provider/lib/settings.cjs');
const { loadProfile } = require('../../../scripts/provider/lib/profile.cjs');
const { executorEnv } = require('../../../scripts/provider/lib/env.cjs');
const guard = require('../../../scripts/provider/provider-bash-guard.cjs');

const DAY_MS = 86400_000;

describe.skipIf(process.platform === 'win32')('provider settings', () => {
  let tmp;
  beforeAll(() => {
    tmp = makeTmp('provider-settings-');
  });
  afterAll(() => {
    tmp.cleanup();
  });

  it('(4b) apiKeyHelper run by sh: a key path with an apostrophe, spaces and command substitution injects nothing; stdout is the key', () => {
    const dir = join(tmp.dir, 'k4b');
    mkdirSync(dir, { recursive: true });
    const weirdKey = join(dir, "k'e y $(touch INJECT) ;x");
    writeFileSync(weirdKey, `${PLACEHOLDER_KEY}\n`, { mode: 0o600 });
    const { env } = writeProfile(join(dir, 'profile'), { apiKey: { file: weirdKey } });
    const { profile } = loadProfile(env);
    const command = settings.keyHelperCommand(profile, env);
    const run = spawnSync('/bin/sh', ['-c', command], { encoding: 'utf8', cwd: dir, env: { PATH: process.env.PATH, HOME: tmp.home } });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toBe(PLACEHOLDER_KEY);
    expect(existsSync(join(dir, 'INJECT'))).toBe(false);
  });

  it('(4b2) the command quotes the helper path and the profile name', () => {
    const command = settings.keyHelperCommand({ name: 'a b', file: undefined }, {}, '/fixture dir/provider-key-helper.cjs');
    expect(command).toBe(`'${process.execPath}' '/fixture dir/provider-key-helper.cjs' --profile 'a b'`);
  });

  it('(4g) copies older than two days are removed at sweep; other files stay', () => {
    const dir = join(tmp.dir, 'copies-4g');
    mkdirSync(dir, { recursive: true });
    const stale = join(dir, 'stale-provider.json');
    const other = join(dir, 'other.json');
    writeFileSync(stale, '{}');
    writeFileSync(other, '{}');
    const old = new Date(Date.now() - 3 * DAY_MS);
    utimesSync(stale, old, old);
    utimesSync(other, old, old);
    settings.sweepCopies(dir);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(other)).toBe(true);
  });

  it('(9e) a shim is a script: after its target is removed it exits 3 without calling anything', () => {
    const dir = join(tmp.dir, 'shim-9e');
    mkdirSync(dir, { recursive: true });
    const target = join(dir, 'worker-target');
    writeFileSync(target, '#!/bin/sh\necho called\n', { mode: 0o755 });
    const { profile } = loadProfile(writeProfile(join(dir, 'profile')).env);
    const shims = settings.installShims(profile, { PATH: process.env.PATH, HOME: tmp.home, OMC_PROVIDER_SHIM_DIR: join(dir, 'shims') }, { target });
    expect(existsSync(join(shims, 'claude'))).toBe(true);
    rmSync(target);
    const run = spawnSync(join(shims, 'claude'), ['-p', 'x'], { encoding: 'utf8', env: { PATH: process.env.PATH } });
    expect(run.status).toBe(3);
    expect(run.stderr).toMatch(/missing/);
    expect(run.stdout).toBe('');
  });

  it('(9f-shims) only claude and the profile shim names are written by default; extra shims point at their own target', () => {
    const dir = join(tmp.dir, 'shim-9f');
    mkdirSync(dir, { recursive: true });
    const worker = join(dir, 'worker-target');
    const advisor = join(dir, 'advisor-target');
    writeFileSync(worker, '#!/bin/sh\n', { mode: 0o755 });
    writeFileSync(advisor, '#!/bin/sh\n', { mode: 0o755 });
    const { profile: plain } = loadProfile(writeProfile(join(dir, 'plain')).env);
    const plainDir = settings.installShims(plain, { HOME: tmp.home, OMC_PROVIDER_SHIM_DIR: join(dir, 'plain-shims') }, { target: worker });
    expect(readdirSync(plainDir).sort()).toEqual(['claude']);

    const { profile: named } = loadProfile(writeProfile(join(dir, 'named'), { shimNames: ['claude-wrap'] }).env);
    const namedDir = settings.installShims(named, { HOME: tmp.home, OMC_PROVIDER_SHIM_DIR: join(dir, 'named-shims') }, { target: worker, extra: { 'provider-advisor': advisor } });
    expect(readdirSync(namedDir).sort()).toEqual(['claude', 'claude-wrap', 'provider-advisor']);
    expect(readFileSync(join(namedDir, 'provider-advisor'), 'utf8')).toContain(advisor);
    expect(readFileSync(join(namedDir, 'provider-advisor'), 'utf8')).not.toContain(worker);

    rmSync(advisor);
    const run = spawnSync(join(namedDir, 'provider-advisor'), ['x'], { encoding: 'utf8', env: { PATH: process.env.PATH } });
    expect(run.status).toBe(3);
    expect(run.stderr).toMatch(/missing/);
  });

  it('(9f-sweep) sweep removes stale provider and worker copies and keeps unrelated files', () => {
    const copiesDir = join(tmp.dir, 'copies-9f');
    mkdirSync(copiesDir, { recursive: true });
    const longAgo = new Date(Date.now() - 3 * DAY_MS);
    for (const name of ['provider-a-1.json', 'worker-a-1.json', 'lane-1-provider.json', 'other.json']) {
      writeFileSync(join(copiesDir, name), '{}\n');
      utimesSync(join(copiesDir, name), longAgo, longAgo);
    }
    writeFileSync(join(copiesDir, 'provider-new-1.json'), '{}\n');
    settings.sweepCopies(copiesDir);
    expect(readdirSync(copiesDir).sort()).toEqual(['other.json', 'provider-new-1.json']);
  });
  it('(9g) the sweep pattern anchors the worker-prompt alternative to the whole name: an old unrelated file that merely carries the shape stays, a stale append file goes', () => {
    const dir = join(tmp.dir, 'copies-9g');
    mkdirSync(dir, { recursive: true });
    const longAgo = new Date(Date.now() - 3 * DAY_MS);
    for (const name of ['backup-worker-prompt-notes.txt', 'my-worker-prompt.txt', 'worker-prompt-team-a-1-1730000000000-aaaaaaaa.txt']) {
      writeFileSync(join(dir, name), 'x\n');
      utimesSync(join(dir, name), longAgo, longAgo);
    }
    settings.sweepCopies(dir);
    expect(existsSync(join(dir, 'backup-worker-prompt-notes.txt'))).toBe(true);
    expect(existsSync(join(dir, 'my-worker-prompt.txt'))).toBe(true);
    expect(existsSync(join(dir, 'worker-prompt-team-a-1-1730000000000-aaaaaaaa.txt'))).toBe(false);
    expect(settings.COPY_PATTERN.test('backup-worker-prompt-notes.txt')).toBe(false);
    expect(settings.COPY_PATTERN.test('worker-prompt-team-a-1-1730000000000-aaaaaaaa.txt')).toBe(true);
  });

  it('(9h) glob braces of a directory are escaped in the re-anchored rule, so the carried pattern matches the directory literally', () => {
    expect(settings.anchorProjectRules('Read(sub/x.md)', '/w/a{b}')).toEqual(['Read(//w/a\\{b\\}/sub/x.md)']);
  });

  it('(fail-closed) the guard command denies when the guard file is missing or exits with an error; exit 0 passes through', () => {
    const dir = join(tmp.dir, 'guard');
    mkdirSync(dir, { recursive: true });
    const missing = spawnSync('/bin/sh', ['-c', settings.guardCommand(join(dir, 'missing'))], { encoding: 'utf8', input: '{}' });
    expect(missing.stdout).toContain('"permissionDecision":"deny"');
    const failing = join(dir, 'failing');
    writeFileSync(failing, 'process.exit(1)\n');
    const crash = spawnSync('/bin/sh', ['-c', settings.guardCommand(failing)], { encoding: 'utf8', input: '{}' });
    expect(crash.stdout).toContain('"permissionDecision":"deny"');
    const passing = join(dir, 'passing');
    writeFileSync(passing, 'process.exit(0)\n');
    const ok = spawnSync('/bin/sh', ['-c', settings.guardCommand(passing)], { encoding: 'utf8', input: '{}' });
    expect(ok.status).toBe(0);
    expect(ok.stdout).toBe('');
  });

  it('addProvider writes the env block, the key helper, the guard hook and the executor permissions', () => {
    const dir = join(tmp.dir, 'add-provider');
    mkdirSync(dir, { recursive: true });
    const target = join(dir, 'worker-target');
    writeFileSync(target, '#!/bin/sh\n', { mode: 0o755 });
    const { profile } = loadProfile(writeProfile(join(dir, 'profile'), { shimNames: [] }).env);
    const env = { PATH: '/fixture/bin', HOME: tmp.home, OMC_PROVIDER_SHIM_DIR: join(dir, 'shims') };
    const out = settings.addProvider({ existing: true }, {
      profile,
      env,
      file: join(dir, 'copy.json'),
      target,
      guardPath: join(dir, 'guard'),
      executor: true,
    });
    expect(out.existing).toBe(true);
    expect(out.env.OMC_PROVIDER).toBe('acme');
    expect(out.env.OMC_PROVIDER_SETTINGS_FILE).toBe(join(dir, 'copy.json'));
    expect(out.env.OMC_PROVIDER_MODEL_PREFIXES).toBe('acme-');
    expect(out.env.PATH.startsWith(join(dir, 'shims') + ':')).toBe(true);
    expect(out.env.ANTHROPIC_BASE_URL).toBe(profile.baseUrl);
    expect(out.apiKeyHelper).toContain('--profile');
    expect(out.permissions.allow).toEqual(['Bash', 'Read', 'Edit', 'Write', 'Grep', 'Glob']);
    expect(out.hooks.PreToolUse.at(-1).matcher).toBe('Bash|Monitor|PowerShell|Edit|Write|MultiEdit|NotebookEdit|Read|Grep|Glob|mcp__.*');
    expect(out.hooks.PreToolUse.at(-1).hooks[0].timeout).toBe(10);
    const withKey = settings.addProvider({ apiKeyHelper: 'old' }, { profile, env, file: 'x', target, guardPath: 'g', key: 'fixture-token' });
    expect(withKey.env.ANTHROPIC_AUTH_TOKEN).toBe('fixture-token');
    expect('apiKeyHelper' in withKey).toBe(false);
  });

  it('addProvider sets OMC_PROVIDER_AGENT_ROLES only when the account pool is on and some account lists roles', () => {
    const dir = join(tmp.dir, 'agent-roles-flag');
    mkdirSync(dir, { recursive: true });
    const target = join(dir, 'worker-target');
    writeFileSync(target, '#!/bin/sh\n', { mode: 0o755 });
    const env = { PATH: '/fixture/bin', HOME: tmp.home, OMC_PROVIDER_SHIM_DIR: join(dir, 'shims') };
    const account = (id, extra = {}) => ({ id, label: `${id} label`, type: 'api-key', key: { file: fakeKeyFile(join(dir, id)) }, ...extra });
    const flagOf = (name, overrides) => {
      const { env: profileEnv } = writeProfile(join(dir, name), { apiKey: undefined, ...overrides });
      const { profile } = loadProfile(profileEnv);
      return settings.addProvider({}, { profile, env, file: join(dir, 'copy.json'), target, guardPath: join(dir, 'guard') }).env.OMC_PROVIDER_AGENT_ROLES;
    };
    expect(flagOf('pool-roles', { accounts: [account('a1', { roles: ['executor'] })], accountPool: { enabled: true } })).toBe('1');
    expect(flagOf('pool-no-roles', { accounts: [account('a1')], accountPool: { enabled: true } })).toBeUndefined();
    expect(flagOf('no-pool-roles', { accounts: [account('a1', { roles: ['executor'] })] })).toBeUndefined();
  });

  it('addProvider pins the canonical task root of the session from the effective file-root override', () => {
    const dir = join(tmp.dir, 'add-provider-pin');
    const real = join(dir, 'real-wt');
    const alias = join(dir, 'alias-wt');
    const override = join(dir, 'real-override');
    const overrideAlias = join(dir, 'alias-override');
    mkdirSync(real, { recursive: true });
    mkdirSync(override, { recursive: true });
    symlinkSync(real, alias);
    symlinkSync(override, overrideAlias);
    writeFileSync(join(real, 'other.txt'), 'x');
    writeFileSync(join(override, 'inside.txt'), 'x');
    const target = join(dir, 'worker-target');
    writeFileSync(target, '#!/bin/sh\n', { mode: 0o755 });
    const { profile } = loadProfile(writeProfile(join(dir, 'profile'), { shimNames: [] }).env);
    const env = { PATH: '/fixture/bin', HOME: tmp.home, OMC_PROVIDER_SHIM_DIR: join(dir, 'shims'), OMC_TEAM_WORKTREE_PATH: alias };
    const out = settings.addProvider({ env: { OMC_PROVIDER_FILE_ROOT: overrideAlias } }, { profile, env, file: join(dir, 'copy.json'), target, guardPath: join(dir, 'guard'), executor: true });
    expect(out.env.OMC_PROVIDER_FILE_ROOT).toBe(overrideAlias);
    expect(out.env.OMC_PROVIDER_FILE_ROOT_REAL).toBe(realpathSync(override));
    const effective = { ...env, ...out.env };
    const readOutside = guard.guardResponse({ tool_name: 'Read', tool_input: { file_path: join(real, 'other.txt') } }, effective);
    expect(readOutside?.hookSpecificOutput?.permissionDecision, 'the broader parent root does not allow a file outside the settings override').toBe('deny');
    expect(readOutside.hookSpecificOutput.permissionDecisionReason).toMatch(/path outside the task directory/);
    expect(guard.guardResponse({ tool_name: 'Read', tool_input: { file_path: join(override, 'inside.txt') } }, effective), 'a file inside the pinned override passes').toBe(null);
  });
  it('addProvider derives the pin from the filtered child environment, not an inherited provider override', () => {
    const dir = join(tmp.dir, 'add-provider-filtered');
    const repo = join(dir, 'repo');
    const task = join(repo, 'task');
    mkdirSync(task, { recursive: true });
    writeFileSync(join(repo, 'other.txt'), 'x');
    const target = join(dir, 'worker-target');
    writeFileSync(target, '#!/bin/sh\n', { mode: 0o755 });
    const { profile } = loadProfile(writeProfile(join(dir, 'profile'), { shimNames: [] }).env);
    const env = { PATH: '/fixture/bin', HOME: tmp.home, OMC_PROVIDER_SHIM_DIR: join(dir, 'shims'), OMC_PROVIDER_FILE_ROOT: repo, OMC_TEAM_WORKTREE_PATH: task };
    const out = settings.addProvider({}, { profile, env, file: join(dir, 'copy.json'), target, guardPath: join(dir, 'guard'), executor: true });
    expect(out.env.OMC_PROVIDER_FILE_ROOT_REAL).toBe(realpathSync(task));
    const childEnv = executorEnv(env, { profile, session: false });
    expect(childEnv.OMC_PROVIDER_FILE_ROOT, 'the inherited provider override is filtered from the child').toBeUndefined();
    const effective = { ...childEnv, ...out.env };
    const readOutside = guard.guardResponse({ tool_name: 'Read', tool_input: { file_path: join(repo, 'other.txt') } }, effective);
    expect(readOutside?.hookSpecificOutput?.permissionDecision, 'the broader inherited root does not allow an outside file').toBe('deny');
    expect(readOutside.hookSpecificOutput.permissionDecisionReason).toMatch(/path outside the task directory/);
  });
  it('addProvider omits the pin when the task directory cannot be resolved and the guard still denies an outside path', () => {
    const dir = join(tmp.dir, 'add-provider-unresolved');
    mkdirSync(dir, { recursive: true });
    const target = join(dir, 'worker-target');
    writeFileSync(target, '#!/bin/sh\n', { mode: 0o755 });
    const outside = join(dir, 'outside.txt');
    writeFileSync(outside, 'x');
    const { profile } = loadProfile(writeProfile(join(dir, 'profile'), { shimNames: [] }).env);
    const missingRoot = join(dir, 'missing-wt');
    const env = { PATH: '/fixture/bin', HOME: tmp.home, OMC_PROVIDER_SHIM_DIR: join(dir, 'shims'), OMC_TEAM_WORKTREE_PATH: missingRoot };
    const out = settings.addProvider({ env: { OMC_PROVIDER_FILE_ROOT_REAL: '/stale/pin' } }, { profile, env, file: join(dir, 'copy.json'), target, guardPath: join(dir, 'guard'), executor: true });
    expect('OMC_PROVIDER_FILE_ROOT_REAL' in out.env, 'a stale pin is removed when the root cannot be resolved').toBe(false);
    const effective = { ...env, ...out.env };
    const r = guard.guardResponse({ tool_name: 'Read', tool_input: { file_path: outside } }, effective);
    expect(r?.hookSpecificOutput?.permissionDecision, 'the guard keeps the configured root as the boundary').toBe('deny');
    expect(r?.hookSpecificOutput?.permissionDecisionReason).toMatch(/path outside the task directory/);
  });
  it('an account copy written again from another install of the package keeps one guard hook', () => {
    const dir = join(tmp.dir, 'guard-once');
    mkdirSync(dir, { recursive: true });
    const { profile } = loadProfile(writeProfile(join(dir, 'profile'), { shimNames: [] }).env);
    const opts = { profile, baseUrl: 'http://127.0.0.1:41007', port: 41007, token: 'fixture-token', accountsDir: join(dir, 'accounts'), proxyDir: join(dir, 'proxy') };
    const once = settings.addAccountsSession({}, { ...opts, guardPath: join(dir, 'old', 'provider-bash-guard.cjs') });
    const again = settings.addAccountsSession(once, { ...opts, guardPath: join(dir, 'new', 'provider-bash-guard.cjs') });
    expect(again.hooks.PreToolUse.filter((entry) => JSON.stringify(entry).includes('provider-bash-guard.cjs'))).toHaveLength(1);
  });

  it('an account copy keeps the header lines of the user; the token header is one line of the block, and disable removes only that line', () => {
    const dir = join(tmp.dir, 'headers');
    mkdirSync(dir, { recursive: true });
    const { profile } = loadProfile(writeProfile(join(dir, 'profile'), { shimNames: [] }).env);
    const opts = { profile, baseUrl: 'http://127.0.0.1:41007', port: 41007, token: 'fixture-token', accountsDir: join(dir, 'accounts'), proxyDir: join(dir, 'proxy'), guardPath: join(dir, 'guard.cjs') };
    const userHeaders = 'anthropic-beta: x';
    const once = settings.addAccountsSession({ env: { ANTHROPIC_CUSTOM_HEADERS: userHeaders } }, opts);
    expect(once.env.ANTHROPIC_CUSTOM_HEADERS).toBe(`${userHeaders}\nx-omc-accounts-token: fixture-token`);
    const again = settings.addAccountsSession(once, opts);
    expect(again.env.ANTHROPIC_CUSTOM_HEADERS).toBe(once.env.ANTHROPIC_CUSTOM_HEADERS);
    expect(settings.removeAccountsSession(again).env.ANTHROPIC_CUSTOM_HEADERS).toBe(userHeaders);
    expect(settings.removeAccountsSession(settings.addAccountsSession({}, opts)).env).toEqual({});
  });

  it('enable over a user ANTHROPIC_BASE_URL keeps the user value in the marker; a re-enable keeps it, and disable puts it back', () => {
    const dir = join(tmp.dir, 'base-url-restore');
    mkdirSync(dir, { recursive: true });
    const { profile } = loadProfile(writeProfile(join(dir, 'profile'), { shimNames: [] }).env);
    const userUrl = 'https://user-gateway.example/v1';
    const opts = { profile, baseUrl: 'http://127.0.0.1:41007', port: 41007, token: 'fixture-token', accountsDir: join(dir, 'accounts'), proxyDir: join(dir, 'proxy'), guardPath: join(dir, 'guard.cjs') };
    const user = { env: { ANTHROPIC_BASE_URL: userUrl, KEEP: '1' } };
    expect(settings.replacesUserBaseUrl(user, opts.baseUrl)).toBe(true);
    const once = settings.addAccountsSession(user, opts);
    expect(once.env.ANTHROPIC_BASE_URL).toBe(opts.baseUrl);
    expect(once.env.OMC_ACCOUNTS_USER_BASE_URL).toBe(userUrl);
    // the gateway address of the copy is not a user value: a re-enable on another port keeps the first user value
    expect(settings.replacesUserBaseUrl(once, 'http://127.0.0.1:41008')).toBe(false);
    const again = settings.addAccountsSession(once, { ...opts, baseUrl: 'http://127.0.0.1:41008', port: 41008 });
    expect(again.env.OMC_ACCOUNTS_USER_BASE_URL).toBe(userUrl);
    expect(again.env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:41008');
    expect(settings.removeAccountsSession(again).env).toEqual({ ANTHROPIC_BASE_URL: userUrl, KEEP: '1' });
  });

  it('enable without a user ANTHROPIC_BASE_URL, then disable: no ANTHROPIC_BASE_URL and no marker stay; a value equal to the gateway address is no user value', () => {
    const dir = join(tmp.dir, 'base-url-none');
    mkdirSync(dir, { recursive: true });
    const { profile } = loadProfile(writeProfile(join(dir, 'profile'), { shimNames: [] }).env);
    const baseUrl = 'http://127.0.0.1:41007';
    const opts = { profile, baseUrl, port: 41007, token: 'fixture-token', accountsDir: join(dir, 'accounts'), proxyDir: join(dir, 'proxy'), guardPath: join(dir, 'guard.cjs') };
    expect(settings.replacesUserBaseUrl({}, baseUrl)).toBe(false);
    expect(settings.replacesUserBaseUrl({ env: { ANTHROPIC_BASE_URL: baseUrl } }, baseUrl)).toBe(false);
    const session = settings.addAccountsSession({ env: { KEEP: '1' } }, opts);
    expect('OMC_ACCOUNTS_USER_BASE_URL' in session.env).toBe(false);
    const same = settings.addAccountsSession({ env: { ANTHROPIC_BASE_URL: baseUrl } }, opts);
    expect('OMC_ACCOUNTS_USER_BASE_URL' in same.env).toBe(false);
    expect(settings.removeAccountsSession(session).env).toEqual({ KEEP: '1' });
    expect(settings.removeAccountsSession(same).env).toEqual({});
  });
  it('(22b) workerArgs: appends the git rule to an existing --append-system-prompt (both forms), adds its own when absent, drops --dangerously-skip-permissions, leaves arguments after -- untouched', () => {
    const first = settings.workerArgs(['-p', '--dangerously-skip-permissions', '--append-system-prompt', 'OLD', '--', 'PROMPT']);
    expect(first).toEqual(['-p', '--append-system-prompt', `OLD\n${settings.GIT_RULE}`, '--tools', settings.EXECUTOR_TOOLS, '--permission-mode', 'dontAsk', '--setting-sources', settings.PROJECT_SETTING_SOURCES, '--', 'PROMPT']);
    const second = settings.workerArgs(['--append-system-prompt=OLD']);
    expect(second).toEqual([`--append-system-prompt=OLD\n${settings.GIT_RULE}`, '--tools', settings.EXECUTOR_TOOLS, '--permission-mode', 'dontAsk', '--setting-sources', settings.PROJECT_SETTING_SOURCES]);
    const third = settings.workerArgs(['-p']);
    expect(third.includes('--append-system-prompt')).toBe(true);
    expect(third[third.indexOf('--append-system-prompt') + 1]).toContain('git config');
  });

  it('shimDir is built from the state directory, and OMC_PROVIDER_SHIM_DIR overrides it', () => {
    const dir = join(tmp.dir, 'shimdir');
    const { profile } = loadProfile(writeProfile(dir).env);
    expect(settings.shimDir(profile, {})).toBe(join(dir, 'state', 'shims'));
    expect(settings.shimDir(profile, {}, 'worker')).toBe(join(dir, 'state', 'shims-worker'));
    expect(settings.shimDir(profile, { OMC_PROVIDER_SHIM_DIR: '/fixture/override' })).toBe('/fixture/override');
  });

  it('guardEnv carries the guard lists as JSON', () => {
    const { profile } = loadProfile(writeProfile(join(tmp.dir, 'guardenv')).env);
    const parsed = JSON.parse(settings.guardEnv(profile));
    expect(parsed.blockedCommands).toContain('provider-worker');
    expect(parsed.blockedCommands).toContain('provider-slot-hold');
    expect(parsed.blockedCommands).toContain('provider-local-service');
    expect(parsed.allowedCommands).toEqual(['provider-advisor']);
  });

  it('guardEnv derives protected patterns for the key file, the profiles file and the settings copies, before the configured ones', () => {
    const dir = join(tmp.dir, 'guardenv-profile');
    const { env } = writeProfile(dir, { guard: { extraProtectedPatterns: ['configured-pattern'] } });
    const { profile } = loadProfile(env);
    const patterns = JSON.parse(settings.guardEnv(profile)).extraProtectedPatterns.map((p) => new RegExp(p));
    const protects = (text) => patterns.some((re) => re.test(text));
    expect(protects('cat /fixture/keys/fake.key')).toBe(true);
    expect(protects('cat ~/.config/claude-omc/providers.jsonc')).toBe(true);
    expect(protects('ls ~/.omc/state/provider/acme/worker-settings')).toBe(true);
    expect(protects('ls ~/.omc/state/provider/acme/git-baseline/team-a')).toBe(true);
    expect(protects('echo configured-pattern')).toBe(true);
    expect(protects('echo not-a-key-file.txt')).toBe(false);
  });
  it('settingsReadRules: a Read deny or ask rule of any spelling is kept as written with its file, other rules and an allow list are not, a missing or blank file holds none', () => {
    const dir = join(tmp.dir, 'read-rule');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'settings.json');
    const holds = (body) => { writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body)); return settings.settingsReadRules(file, 'user').length > 0; };
    for (const rule of ['Read', 'Read(*)', 'Read(/cfg/**)', 'Read(~/home/**)', 'Read(//abs/**)', 'Read(!//abs/**)', ' Read(x)', 'read(x)', 'Read (x)', 'Read(unclosed']) {
      expect(holds({ permissions: { deny: ['Bash(rm:*)', rule] } }), rule).toBe(true);
      expect(holds({ permissions: { ask: rule } }), rule).toBe(true); // a list given as one text
    }
    expect(holds({ permissions: { deny: ['Bash(rm:*)', 'Edit(/cfg/**)', 'Write(/cfg/**)', 'WebFetch', '  '], ask: ['MultiEdit'], allow: ['Read(/cfg/**)', 'Read'] } })).toBe(false);
    expect(holds({})).toBe(false);
    expect(holds({ permissions: {} })).toBe(false);
    expect(holds('   \n')).toBe(false);
    expect(holds(`\uFEFF${JSON.stringify({ permissions: { deny: ['Read'] } })}`)).toBe(true);
    expect(settings.settingsReadRules(join(dir, 'missing.json'), 'managed')).toEqual([]);
    writeFileSync(file, JSON.stringify({ permissions: { deny: ['Read(./a)', 'Bash(rm:*)'], ask: ['Read(/b)'] } }));
    expect(settings.settingsReadRules(file, 'user')).toEqual([
      { text: 'Read(./a)', source: file },
      { text: 'Read(/b)', source: file },
    ]);
  });
  it('settingsReadRules: a file that cannot be judged throws with the file, the reason and what to do', () => {
    const dir = join(tmp.dir, 'read-rule-bad');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'settings.json');
    const throws = (text, pattern) => { writeFileSync(file, text); expect(() => settings.settingsReadRules(file, 'managed'), text).toThrow(pattern); };
    expect(() => settings.settingsReadRules('bad\0name.json', 'user')).toThrow(/user settings file bad\0name.json cannot be read \(\w+\); make it readable or remove it$/);
    throws('{ not json', new RegExp(`managed settings file ${file} is not JSON; fix the JSON or remove the file`));
    throws('[]', /is not a JSON object; make the file one JSON object or remove it/);
    throws(JSON.stringify({ permissions: 'x' }), /permissions block that is not an object; make permissions a JSON object or remove the block/);
    for (const body of [{ permissions: [] }, { permissions: null }]) throws(JSON.stringify(body), /permissions block that is not an object/);
    for (const permissions of [{ deny: {} }, { ask: 5 }, { deny: true }]) throws(JSON.stringify({ permissions }), /(deny|ask) list that is neither a text nor a list; write it as a list of rule texts/);
    for (const permissions of [{ deny: [1] }, { ask: [null] }, { deny: ['Read(a)', {}] }, { ask: [['Read(a)']] }]) throws(JSON.stringify({ permissions }), /(deny|ask) rule that is not a text; write every rule as a text/);
  });
  it('projectRestrictions: the Read rules come back as written with the file, whatever their letter case, other rules do not', () => {
    const dir = join(tmp.dir, 'read-rules-project');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'settings.json');
    writeFileSync(file, JSON.stringify({ permissions: { deny: ['Read(./.env)', 'Bash(rm:*)', 'read'], ask: ['Edit(x)', 'Read(/a/**)'], allow: ['Read'] } }));
    const r = settings.projectRestrictions([{ file, dirs: [dir, '/main'] }], dir);
    expect(r.read).toEqual([
      { text: 'Read(./.env)', source: file },
      { text: 'read', source: file },
      { text: 'Read(/a/**)', source: file },
    ]);
    writeFileSync(file, JSON.stringify({ permissions: { deny: ['Bash(rm:*)'] } }));
    expect(settings.projectRestrictions([file], dir).read).toEqual([]);
  });
  it('anchorProjectRules anchors a relative rule at the real directory when the directory is given through a symlink', () => {
    const real = join(tmp.dir, 'anchor-real');
    mkdirSync(real, { recursive: true });
    const link = join(tmp.dir, 'anchor-link');
    symlinkSync(real, link);
    expect(settings.anchorProjectRules('Read(secrets/**)', link)).toEqual([
      `Read(//${real.replace(/^\/+/, '')}/secrets/**)`,
      `Read(//${real.replace(/^\/+/, '')}/**/secrets/**)`,
    ]);
  });
  it('anchorProjectRules normalizes a pattern that only names a directory (a trailing /) to the same pattern with /** behind it: the form covers the content of the directory under either reading', () => {
    expect(settings.anchorProjectRules('Read(secrets/)', '/r')).toEqual(['Read(//r/secrets/**)', 'Read(//r/**/secrets/**)']);
    expect(settings.anchorProjectRules('Read(/cfg/data/)', '/r')).toEqual(['Read(//r/cfg/data/**)']);
    expect(settings.anchorProjectRules('Read(~/notes/)', '/r')).toEqual(['Read(~/notes/**)']);
    expect(settings.anchorProjectRules('Read(!safe/)', '/r')).toEqual(['Read(!//r/safe/**)', 'Read(!//r/**/safe/**)']);
    expect(settings.anchorProjectRules('Read(secrets/**)', '/r')).toEqual(['Read(//r/secrets/**)', 'Read(//r/**/secrets/**)']); // an explicit /** pattern is unchanged
  });
  it('managedSettingsFile: the documented path per system, an OMC_PROVIDER_MANAGED_SETTINGS_FILE override wins', () => {
    const documented = process.platform === 'darwin'
      ? '/Library/Application Support/ClaudeCode/managed-settings.json'
      : process.platform === 'win32'
        ? join(process.env.ProgramFiles || 'C:\\Program Files', 'ClaudeCode', 'managed-settings.json')
        : '/etc/claude-code/managed-settings.json';
    expect(settings.managedSettingsFile({})).toBe(documented);
    expect(settings.managedSettingsFile({ OMC_PROVIDER_MANAGED_SETTINGS_FILE: '/fixture/managed.json' })).toBe('/fixture/managed.json');
    expect(settings.managedSettingsFile({ OMC_PROVIDER_MANAGED_SETTINGS_FILE: '  ' })).toBe(documented); // a blank override is no override
  });
  it('managedSettingsFiles: the base file, then every *.json file of the sibling managed-settings.d directory in name order; hidden files and other names are not host files; a missing directory holds none', () => {
    const dir = join(tmp.dir, 'managed-drop-ins');
    const dropIns = join(dir, 'managed-settings.d');
    mkdirSync(dropIns, { recursive: true });
    writeFileSync(join(dropIns, '10-team.json'), '{}');
    writeFileSync(join(dropIns, '00-security.json'), '{}');
    writeFileSync(join(dropIns, '.hidden.json'), '{}');
    writeFileSync(join(dropIns, 'notes.txt'), 'not a settings file');
    const base = join(dir, 'managed-settings.json');
    expect(settings.managedSettingsFiles({ OMC_PROVIDER_MANAGED_SETTINGS_FILE: base })).toEqual([
      base,
      join(dropIns, '00-security.json'),
      join(dropIns, '10-team.json'),
    ]);
    const alone = join(tmp.dir, 'managed-none', 'managed-settings.json');
    expect(settings.managedSettingsFiles({ OMC_PROVIDER_MANAGED_SETTINGS_FILE: alone })).toEqual([alone]);
  });
});

describe('organization policy sources', () => {
  let tmp;
  beforeAll(() => {
    tmp = makeTmp('org-policy-');
  });
  afterAll(() => {
    tmp.cleanup();
  });

  it('orgPolicyPaths: on macOS the device plist, then the plist of the user, come last; a user name that cannot form the path gives null; other platforms list no plist', () => {
    const config = join(tmp.dir, 'plists', 'config');
    const env = { OMC_PROVIDER_MANAGED_SETTINGS_FILE: join(tmp.dir, 'plists', 'managed-settings.json') };
    const device = '/Library/Managed Preferences/com.anthropic.claudecode.plist';
    expect(settings.orgPolicyPaths(config, env, 'darwin', 'j.kowalski').slice(-2)).toEqual([device, '/Library/Managed Preferences/j.kowalski/com.anthropic.claudecode.plist']);
    expect(settings.orgPolicyPaths(config, env, 'darwin', 'alice').slice(-2)).toEqual([device, '/Library/Managed Preferences/alice/com.anthropic.claudecode.plist']);
    for (const name of ['', '.', '..', '../x', 'a/b', 'a\\b', 'a\0b', undefined]) {
      expect(settings.orgPolicyPaths(config, env, 'darwin', name), String(name)).toBeNull();
    }
    for (const platform of ['linux', 'win32']) {
      expect(settings.orgPolicyPaths(config, env, platform, 'alice').some((p) => p.includes('com.anthropic.claudecode.plist')), platform).toBe(false);
    }
  });
  it('orgPolicyPaths: the documented system file stays a source beside OMC_PROVIDER_MANAGED_SETTINGS_FILE, and the override adds one', () => {
    const override = join(tmp.dir, 'fixture', 'managed.json');
    const paths = settings.orgPolicyPaths(join(tmp.dir, 'none'), { OMC_PROVIDER_MANAGED_SETTINGS_FILE: override }, 'linux');
    expect(paths).toEqual(expect.arrayContaining(['/etc/claude-code/managed-settings.json', override]));
  });

  // The kernel release of a Linux host that is not WSL, injected into the checks that must not see a WSL host.
  const LINUX_KERNEL = 'Linux version 6.12.0 (test kernel)';
  // A reg.exe stand-in for the Windows checks. `tree` maps a key, as the code names it, to its `subkeys` and its `values` (name to data, as text). A key that
  // is not in the tree lists nothing when it is one of the two parents of the policy (HKLM\\SOFTWARE\\Policies, HKCU\\SOFTWARE), and is not found (exit 1)
  // otherwise. `failing` maps a key to the spawnSync-like result its query gets instead. Each call is recorded in `calls` with the file, the arguments and the options.
  const HKLM_PARENT = 'HKLM\\SOFTWARE\\Policies';
  const HKCU_ROOT = 'HKCU\\SOFTWARE';
  const HKCU_PARENT = 'HKCU\\SOFTWARE\\Policies';
  const HKLM_POLICY = 'HKLM\\SOFTWARE\\Policies\\ClaudeCode';
  const HKCU_POLICY = 'HKCU\\SOFTWARE\\Policies\\ClaudeCode';
  const fakeReg = (tree = {}, calls = [], failing = {}) => {
    const nodes = new Map(Object.entries({ [HKLM_PARENT]: {}, [HKCU_ROOT]: {}, ...tree }).map(([key, node]) => [key.toLowerCase(), node]));
    const failures = new Map(Object.entries(failing).map(([key, result]) => [key.toLowerCase(), result]));
    return (file, args, options) => {
      calls.push({ file, args, options });
      const key = args[1].toLowerCase();
      if (failures.has(key)) return failures.get(key);
      const node = nodes.get(key);
      if (!node) return { status: 1, stdout: '', signal: null };
      const full = args[1].replace(/^HKLM/i, 'HKEY_LOCAL_MACHINE').replace(/^HKCU/i, 'HKEY_CURRENT_USER');
      const values = Object.entries(node.values ?? {}).map(([name, data]) => `    ${name}    REG_SZ    ${data}`);
      const subkeys = (node.subkeys ?? []).map((name) => `${full}\\${name}`);
      // reg.exe prints the key's own line only when the key holds values: a key without values lists a blank line and its subkeys (as measured on windows-2022).
      const head = values.length ? [full, ...values, ''] : [];
      return { status: 0, stdout: ['', ...head, ...subkeys, ''].join('\r\n'), signal: null };
    };
  };

  it('orgPolicyPresent: a source that exists makes the answer true, whatever it holds; each source counts on its own; an empty drop-in directory and other entries of the state directory do not', () => {
    const root = join(tmp.dir, 'each');
    const config = join(root, 'config');
    const env = { OMC_PROVIDER_MANAGED_SETTINGS_FILE: join(root, 'managed-settings.json') };
    expect(settings.orgPolicyPresent(config, env, 'linux', LINUX_KERNEL)).toBe(false);
    for (const file of [
      join(root, 'managed-settings.json'),
      join(root, 'managed-settings.d', '10-team.json'),
      join(config, 'remote-settings.json'),
      join(config, 'state', 'hybrid-settings-staging.json'),
    ]) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, '{}');
      expect(settings.orgPolicyPresent(config, env, 'linux', LINUX_KERNEL), file).toBe(true);
      rmSync(file);
      expect(settings.orgPolicyPresent(config, env, 'linux', LINUX_KERNEL), file).toBe(false);
    }
    mkdirSync(join(config, 'state'), { recursive: true });
    writeFileSync(join(config, 'state', 'hybrid-settings.txt'), '{}');
    writeFileSync(join(config, 'state', 'other.json'), '{}');
    writeFileSync(join(root, 'managed-settings.d', 'notes.txt'), 'x');
    expect(settings.orgPolicyPresent(config, env, 'linux', LINUX_KERNEL)).toBe(false);
  });

  it('orgPolicyPresent: a check that cannot be made counts as a source; a Windows host with no policy in its registry or files does not', () => {
    const root = join(tmp.dir, 'unchecked');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'managed-settings.d'), 'not a directory');
    const env = { OMC_PROVIDER_MANAGED_SETTINGS_FILE: join(root, 'managed-settings.json') };
    expect(settings.orgPolicyPresent(join(root, 'config'), env, 'linux', LINUX_KERNEL)).toBe(true);
    const clean = { OMC_PROVIDER_MANAGED_SETTINGS_FILE: join(tmp.dir, 'clean', 'managed-settings.json') };
    expect(settings.orgPolicyPresent('bad\0config', clean, 'linux', LINUX_KERNEL)).toBe(true);
    expect(settings.orgPolicyPresent(join(root, 'config'), { ...clean, ProgramFiles: join(tmp.dir, 'clean', 'pf') }, 'win32', LINUX_KERNEL, fakeReg())).toBe(false);
  });

  it('orgPolicyPresent: a WSL host counts as present whatever it holds; WSL is WSLENV set or Microsoft in the kernel release', () => {
    const config = join(tmp.dir, 'wsl', 'config');
    const env = { OMC_PROVIDER_MANAGED_SETTINGS_FILE: join(tmp.dir, 'wsl', 'managed-settings.json') };
    expect(settings.orgPolicyPresent(config, { ...env, WSLENV: 'WT_SESSION' }, 'linux', LINUX_KERNEL)).toBe(true);
    expect(settings.orgPolicyPresent(config, env, 'linux', 'Linux version 5.15.167.4-microsoft-standard-WSL2')).toBe(true);
    expect(settings.orgPolicyPresent(config, env, 'linux', LINUX_KERNEL)).toBe(false);
  });

  it('orgPolicyPresent: a non-empty CLAUDE_CODE_MANAGED_SETTINGS_PATH names a policy folder, which counts; a blank one does not', () => {
    const config = join(tmp.dir, 'folder', 'config');
    const env = { OMC_PROVIDER_MANAGED_SETTINGS_FILE: join(tmp.dir, 'folder', 'managed-settings.json') };
    expect(settings.orgPolicyPresent(config, { ...env, CLAUDE_CODE_MANAGED_SETTINGS_PATH: join(tmp.dir, 'elsewhere') }, 'linux', LINUX_KERNEL)).toBe(true);
    expect(settings.orgPolicyPresent(config, { ...env, CLAUDE_CODE_MANAGED_SETTINGS_PATH: '  ' }, 'linux', LINUX_KERNEL)).toBe(false);
  });

  it('orgPolicyPresent on Windows: the Settings value under HKLM or HKCU counts; a key or value that is not listed is absent', () => {
    const root = join(tmp.dir, 'win-keys');
    const env = { ProgramFiles: join(root, 'pf'), OMC_PROVIDER_MANAGED_SETTINGS_FILE: join(root, 'managed-settings.json') };
    const config = join(root, 'config');
    expect(settings.orgPolicyPresent(config, env, 'win32', LINUX_KERNEL, fakeReg({}))).toBe(false);
    expect(settings.orgPolicyPresent(config, env, 'win32', LINUX_KERNEL, fakeReg({ [HKLM_PARENT]: { subkeys: ['ClaudeCode'] }, [HKLM_POLICY]: { values: { Settings: '{}' } } }))).toBe(true);
    expect(settings.orgPolicyPresent(config, env, 'win32', LINUX_KERNEL, fakeReg({ [HKCU_ROOT]: { subkeys: ['Policies'] }, [HKCU_PARENT]: { subkeys: ['ClaudeCode'] }, [HKCU_POLICY]: { values: { Settings: '{}' } } }))).toBe(true);
  });

  it('orgPolicyPresent on Windows: names are compared without case; ClaudeCodeX and Settings2 do not match; an empty ClaudeCode key holds no policy', () => {
    const root = join(tmp.dir, 'win-names');
    const env = { ProgramFiles: join(root, 'pf'), OMC_PROVIDER_MANAGED_SETTINGS_FILE: join(root, 'managed-settings.json') };
    const config = join(root, 'config');
    expect(settings.orgPolicyPresent(config, env, 'win32', LINUX_KERNEL, fakeReg({ [HKLM_PARENT]: { subkeys: ['CLAUDECODE'] }, [HKLM_POLICY]: { values: { SETTINGS: '{}' } } }))).toBe(true);
    expect(settings.orgPolicyPresent(config, env, 'win32', LINUX_KERNEL, fakeReg({ [HKLM_PARENT]: { subkeys: ['ClaudeCodeX'] }, 'HKLM\\SOFTWARE\\Policies\\ClaudeCodeX': { values: { Settings: '{}' } } }))).toBe(false);
    expect(settings.orgPolicyPresent(config, env, 'win32', LINUX_KERNEL, fakeReg({ [HKLM_PARENT]: { subkeys: ['ClaudeCode'] }, [HKLM_POLICY]: { values: { Settings2: '{}' } } }))).toBe(false);
    expect(settings.orgPolicyPresent(config, env, 'win32', LINUX_KERNEL, fakeReg({ [HKLM_PARENT]: { subkeys: ['ClaudeCode'] }, [HKLM_POLICY]: {} }))).toBe(false);
    expect(settings.orgPolicyPresent(config, env, 'win32', LINUX_KERNEL, fakeReg({ [HKCU_ROOT]: { subkeys: ['Policies'] }, [HKCU_PARENT]: { subkeys: ['ClaudeCodeX'] } }))).toBe(false);
  });

  it('orgPolicyPresent on Windows: WSLENV set by Windows Terminal does not make a Windows host a WSL host, so an empty registry and no files is no policy', () => {
    const root = join(tmp.dir, 'win-wt');
    const env = { ProgramFiles: join(root, 'pf'), OMC_PROVIDER_MANAGED_SETTINGS_FILE: join(root, 'managed-settings.json') };
    expect(settings.orgPolicyPresent(join(root, 'config'), { ...env, WSLENV: 'WT_SESSION:WT_PROFILE_ID:' }, 'win32', LINUX_KERNEL, fakeReg())).toBe(false);
  });

  it('orgPolicyPresent on Windows reads at most five times, each with the time limit, so a check takes at most five seconds', () => {
    const root = join(tmp.dir, 'win-budget');
    const env = { ProgramFiles: join(root, 'pf'), OMC_PROVIDER_MANAGED_SETTINGS_FILE: join(root, 'managed-settings.json') };
    const calls = [];
    const tree = {
      [HKLM_PARENT]: { subkeys: ['ClaudeCode'] },
      [HKLM_POLICY]: {},
      [HKCU_ROOT]: { subkeys: ['Policies'] },
      [HKCU_PARENT]: { subkeys: ['ClaudeCode'] },
      [HKCU_POLICY]: {},
    };
    expect(settings.orgPolicyPresent(join(root, 'config'), env, 'win32', LINUX_KERNEL, fakeReg(tree, calls))).toBe(false);
    expect(calls.length).toBe(5);
    expect(calls.reduce((sum, c) => sum + c.options.timeout, 0)).toBeLessThanOrEqual(5000);
  });

  it('the managed settings file of Windows is under ProgramW6432 (the 64-bit Program Files) first, then ProgramFiles', () => {
    const config = join(tmp.dir, 'pf-config');
    expect(settings.orgPolicyPaths(config, { ProgramW6432: join('D:', 'pf64'), ProgramFiles: join('D:', 'pf86') }, 'win32')).toContain(join('D:', 'pf64', 'ClaudeCode', 'managed-settings.json'));
    expect(settings.orgPolicyPaths(config, { ProgramFiles: join('D:', 'pf86') }, 'win32')).toContain(join('D:', 'pf86', 'ClaudeCode', 'managed-settings.json'));
  });

  it('orgPolicyPresent on Windows asks the system reg.exe by its full path, without a shell, with a time limit and no window; the HKLM parent first, then HKCU', () => {
    const root = join(tmp.dir, 'win-call');
    const env = { SystemRoot: 'D:\\Windows', ProgramFiles: join(root, 'pf'), OMC_PROVIDER_MANAGED_SETTINGS_FILE: join(root, 'managed-settings.json') };
    const calls = [];
    expect(settings.orgPolicyPresent(join(root, 'config'), env, 'win32', LINUX_KERNEL, fakeReg({}, calls))).toBe(false);
    expect(calls.map((c) => c.file)).toEqual(['D:\\Windows\\System32\\reg.exe', 'D:\\Windows\\System32\\reg.exe']);
    expect(calls.map((c) => c.args)).toEqual([['query', HKLM_PARENT], ['query', HKCU_ROOT]]);
    for (const { options } of calls) {
      expect(options.windowsHide).toBe(true);
      expect(options.shell).toBeFalsy();
      expect(options.timeout).toBeGreaterThan(0);
      expect(options.timeout).toBeLessThanOrEqual(1000);
      expect(options.stdio[1]).toBe('pipe');
    }
  });

  it('orgPolicyPresent on Windows: a read that does not succeed is unknown, and unknown counts as present', () => {
    const root = join(tmp.dir, 'win-unknown');
    const env = { ProgramFiles: join(root, 'pf'), OMC_PROVIDER_MANAGED_SETTINGS_FILE: join(root, 'managed-settings.json') };
    const config = join(root, 'config');
    const unknown = {
      'spawn error': { error: Object.assign(new Error('spawnSync reg.exe ENOENT'), { code: 'ENOENT' }), status: null, signal: null },
      'time limit': { error: Object.assign(new Error('spawnSync reg.exe ETIMEDOUT'), { code: 'ETIMEDOUT' }), status: null, signal: 'SIGTERM' },
      signal: { status: null, signal: 'SIGKILL' },
      'exit code 5': { status: 5, signal: null },
      'exit code 2': { status: 2, signal: null },
      'exit code 1 (a missing key or value, a denied read and DisableRegistryTools all give it)': { status: 1, stdout: '', signal: null },
      'a listing that does not name the key': { status: 0, stdout: 'ERROR: unexpected output\r\n', signal: null },
      'a listing of another key': { status: 0, stdout: '\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Policies2\\Google\r\n', signal: null },
    };
    for (const [name, result] of Object.entries(unknown)) {
      expect(settings.orgPolicyPresent(config, env, 'win32', LINUX_KERNEL, fakeReg({}, [], { [HKLM_PARENT]: result })), `HKLM parent: ${name}`).toBe(true);
      expect(settings.orgPolicyPresent(config, env, 'win32', LINUX_KERNEL, fakeReg({}, [], { [HKCU_ROOT]: result })), `HKCU root: ${name}`).toBe(true);
      expect(settings.orgPolicyPresent(config, env, 'win32', LINUX_KERNEL, fakeReg({ [HKLM_PARENT]: { subkeys: ['ClaudeCode'] } }, [], { [HKLM_POLICY]: result })), `HKLM value: ${name}`).toBe(true);
    }
    expect(settings.orgPolicyPresent(config, env, 'win32', LINUX_KERNEL, () => { throw new Error('boom'); })).toBe(true);
  });

  it('orgPolicyPresent on Windows: a key without values lists no header line (as measured on windows-2022), so its subkeys match by their full names', () => {
    const root = join(tmp.dir, 'win-no-header');
    const env = { ProgramFiles: join(root, 'pf'), OMC_PROVIDER_MANAGED_SETTINGS_FILE: join(root, 'managed-settings.json') };
    const config = join(root, 'config');
    // `reg query HKLM\SOFTWARE\Policies` and `reg query HKCU\SOFTWARE\Policies` as measured: exit code 0, a blank line, then the subkeys with their full paths.
    const measured = { [HKLM_PARENT]: { subkeys: ['Google', 'Microsoft'] }, [HKCU_ROOT]: { subkeys: ['Policies'] }, [HKCU_PARENT]: { subkeys: ['Microsoft', 'Power'] } };
    expect(settings.orgPolicyPresent(config, env, 'win32', LINUX_KERNEL, fakeReg(measured))).toBe(false);
    expect(settings.orgPolicyPresent(config, env, 'win32', LINUX_KERNEL, fakeReg({ [HKLM_PARENT]: { subkeys: ['Policies'] } }))).toBe(false);
    expect(settings.orgPolicyPresent(config, env, 'win32', LINUX_KERNEL, fakeReg({ [HKLM_PARENT]: { subkeys: ['Policies', 'ClaudeCode'] }, [HKLM_POLICY]: { values: { Settings: '{}' } } }))).toBe(true);
    expect(settings.orgPolicyPresent(config, env, 'win32', LINUX_KERNEL, fakeReg({ [HKLM_PARENT]: { subkeys: ['ClaudeCode'] }, [HKLM_POLICY]: { subkeys: ['Settings'] } }))).toBe(false);
  });

  it('orgPolicyPresent asks the registry only on Windows', () => {
    const root = join(tmp.dir, 'no-reg');
    const calls = [];
    expect(settings.orgPolicyPresent(join(root, 'config'), { OMC_PROVIDER_MANAGED_SETTINGS_FILE: join(root, 'managed-settings.json') }, 'linux', LINUX_KERNEL, fakeReg({}, calls))).toBe(false);
    expect(calls).toEqual([]);
  });

  it('orgPolicyPresent on Windows: a managed settings file or a drop-in under Program Files counts when the registry holds nothing', () => {
    const root = join(tmp.dir, 'win-files');
    const env = { ProgramFiles: join(root, 'pf'), OMC_PROVIDER_MANAGED_SETTINGS_FILE: join(root, 'managed-settings.json') };
    const config = join(root, 'config');
    expect(settings.orgPolicyPresent(config, env, 'win32', LINUX_KERNEL, fakeReg({}))).toBe(false);
    mkdirSync(join(root, 'pf', 'ClaudeCode', 'managed-settings.d'), { recursive: true });
    writeFileSync(join(root, 'pf', 'ClaudeCode', 'managed-settings.d', '10-team.json'), '{}');
    expect(settings.orgPolicyPresent(config, env, 'win32', LINUX_KERNEL, fakeReg({}))).toBe(true);
  });

  it.runIf(process.platform === 'win32')('the real reg.exe: an existing value reads present, a name that a listed key does not hold reads absent, a subkey of a key without values reads present, and the time of each query is printed', () => {
    const missing = `OmcNoSuchKey-${process.pid}-${Date.now()}`;
    const t0 = performance.now();
    const present = settings.registryValueState('HKLM\\SOFTWARE\\Microsoft\\Cryptography', 'MachineGuid');
    const t1 = performance.now();
    const absent = settings.registrySubkeyState('HKCU\\SOFTWARE', missing);
    const t2 = performance.now();
    console.info(`reg.exe query, existing value: ${(t1 - t0).toFixed(1)} ms; query of a missing key: ${(t2 - t1).toFixed(1)} ms`);
    expect(present).toBe('present');
    expect(absent).toBe('absent');
    expect(settings.registrySubkeyState('HKLM\\SOFTWARE\\Policies', 'Microsoft')).toBe('present');
  });
});

// The shim files with the platform faked (any host): on win32 a <name>.cmd sits beside the sh shim, on other platforms only the sh shim is written.
describe('installShims on Windows with the platform faked (any host)', () => {
  let tmp;
  const platformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform');
  beforeAll(() => {
    tmp = makeTmp('provider-shim-cmd-');
  });
  afterAll(() => {
    tmp.cleanup();
  });
  const onPlatform = (value, fn) => {
    Object.defineProperty(process, 'platform', { value });
    try { return fn(); } finally { Object.defineProperty(process, 'platform', platformDescriptor); }
  };
  // A target path with a space and a % sign: both must come out right in the .cmd file.
  const setup = (name) => {
    const dir = join(tmp.dir, name);
    const target = join(dir, 'pro vider%x', 'provider-worker.cjs');
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, '');
    const { profile } = loadProfile(writeProfile(join(dir, 'profile')).env);
    return { target, profile, env: { HOME: tmp.home, OMC_PROVIDER_SHIM_DIR: join(dir, 'shims') } };
  };

  it('on win32 claude.cmd starts the same node and target, passes the arguments and the exit code, with CRLF line ends and doubled %', () => {
    const { target, profile, env } = setup('cmd-win32');
    const shims = onPlatform('win32', () => settings.installShims(profile, env, { target }));
    expect(readdirSync(shims).sort()).toEqual(['claude', 'claude.cmd']);
    const real = realpathSync(target);
    const quoted = (value) => `"${value.replace(/%/g, '%%')}"`;
    expect(readFileSync(join(shims, 'claude.cmd'), 'utf8')).toBe([
      '@echo off',
      'chcp 65001 >nul',
      'rem Generated provider shim "claude". Do not edit; rewritten on every start.',
      `if not exist ${quoted(real)} (echo provider shim claude: target missing; start aborted 1>&2 & exit /b 3)`,
      `${quoted(process.execPath)} ${quoted(real)} %*`,
      'exit /b %ERRORLEVEL%',
      '',
    ].join('\r\n'));
  });

  it('the .cmd of installShims is started by starterCommand as node with the target and the arguments', () => {
    const { target, profile, env } = setup('cmd-start');
    const shims = onPlatform('win32', () => settings.installShims(profile, env, { target }));
    expect(settings.starterCommand(join(shims, 'claude.cmd'), ['-p', 'x'], { platform: 'win32', env: {} })).toEqual({
      file: process.execPath,
      args: [realpathSync(target), '-p', 'x'],
    });
  });

  it('on other platforms no .cmd is written; the sh shim alone stays', () => {
    const { target, profile, env } = setup('cmd-linux');
    const shims = onPlatform('linux', () => settings.installShims(profile, env, { target }));
    expect(readdirSync(shims).sort()).toEqual(['claude']);
  });
});
