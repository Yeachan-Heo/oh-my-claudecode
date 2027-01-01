import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { whatsNewList, whatsNewRecord } from '../../../cli/commands/whats-new.js';
import { lockPathFor, acquireFileLockSync, releaseFileLockSync } from '../../../lib/file-lock.js';
import { getRuntimePackageVersion } from '../../../lib/version.js';
import {
  WHATS_NEW_MANIFEST,
  buildWhatsNewReport,
  ledgerPath,
  readLedger,
  readUserSettingsEnv,
  revisionOf,
  whatsNewNotice,
  writeLedger,
  writeUserSettingsChanges,
  type WhatsNewEntry,
} from '../index.js';
import { JEV_POINT_NAMES } from '../../../../scripts/lib/jev-points.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../../../..');
const NOTICE_MODULE = join(REPO_ROOT, 'dist', 'notifications', 'index.js');
const CURRENT = '5.13.0';
const NO_TOKEN = () => false;

/** The point names an OMC_JEV value names that the registry does not declare; `all` and `off` are not point names. */
function unknownOmcJevPoints(value: string): string[] {
  return value
    .split(',')
    .map((part) => part.trim().split(':')[0])
    .filter((name) => name !== '' && name !== 'all' && name !== 'off' && !JEV_POINT_NAMES.includes(name));
}

const TEST_MANIFEST: WhatsNewEntry[] = [
  { id: 'OMC_JEV', env: 'OMC_JEV', value: 'test-a', since: CURRENT, summary: 'Test switch A', decision: 'required' },
  { id: 'OMC_TEST_B', env: 'OMC_TEST_B', value: '1', since: CURRENT, summary: 'Test switch B', decision: 'required' },
  {
    id: 'OMC_TEST_C',
    env: 'OMC_TEST_C',
    value: '1',
    since: CURRENT,
    summary: 'Test switch C',
    decision: 'required',
    requires: 'telegram-token',
  },
];

function offerIds(output: string): string[] {
  return (JSON.parse(output).offer as Array<{ id: string }>).map((entry) => entry.id);
}

function additionalContextOf(stdout: string): string {
  const text = stdout.trim();
  return text ? (JSON.parse(text).hookSpecificOutput?.additionalContext ?? '') : '';
}

// Source files of src/ and scripts/ that production code is made of: tests and this feature's own files do not count.
function productionFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      return entry.name === '__tests__' || entry.name === 'whats-new' || entry.name === 'feature-panel' ? [] : productionFiles(path);
    }
    if (entry.name.includes('.test.')) return [];
    return /\.(ts|tsx|mjs|cjs|js)$/.test(entry.name) ? [path] : [];
  });
}

describe('whats-new manifest', () => {
  it('names only switches that production code reads as literals in src/ or scripts/', () => {
    const sources = ['src', 'scripts']
      .flatMap((dir) => productionFiles(join(REPO_ROOT, dir)))
      .map((file) => readFileSync(file, 'utf8'));
    for (const entry of WHATS_NEW_MANIFEST) {
      const literal = new RegExp(`\\b${entry.env}\\b`);
      expect(sources.some((text) => literal.test(text)), entry.env).toBe(true);
    }
  }, 120_000);
});

describe('whats-new consent', () => {
  // Scripts that the real-dist test runs. Session start loads dist/ from next to its own scripts/ directory.
  let scriptRoot = REPO_ROOT;
  let buildRoot: string | undefined;

  beforeAll(() => {
    // The session-start notice loads whatsNewNotice from the compiled notifications module in dist/. When that module is
    // missing or was built before the export existed, the build goes to a temp dir, so the shared REPO_ROOT/dist is never written.
    if (existsSync(NOTICE_MODULE) && readFileSync(NOTICE_MODULE, 'utf8').includes('whatsNewNotice')) return;
    buildRoot = mkdtempSync(join(tmpdir(), 'omc-whats-new-build-'));
    cpSync(join(REPO_ROOT, 'package.json'), join(buildRoot, 'package.json'));
    symlinkSync(join(REPO_ROOT, 'node_modules'), join(buildRoot, 'node_modules'), 'junction');
    cpSync(join(REPO_ROOT, 'scripts'), join(buildRoot, 'scripts'), { recursive: true });
    execFileSync(
      process.execPath,
      [join(REPO_ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', join(REPO_ROOT, 'tsconfig.build.json'), '--outDir', join(buildRoot, 'dist')],
      { cwd: REPO_ROOT, stdio: 'pipe', timeout: 600_000 },
    );
    scriptRoot = buildRoot;
  }, 600_000);

  afterAll(() => {
    if (buildRoot !== undefined) rmSync(buildRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
  });

  let home: string;
  let config: string;
  let saved: Record<string, string | undefined>;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'omc-whats-new-'));
    config = join(home, 'claude');
    mkdirSync(config, { recursive: true });
    saved = {
      OMC_HOME: process.env.OMC_HOME,
      CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
      OMC_WHATS_NEW_NOTICE: process.env.OMC_WHATS_NEW_NOTICE,
    };
    process.env.OMC_HOME = join(home, 'omc');
    process.env.CLAUDE_CONFIG_DIR = config;
    delete process.env.OMC_WHATS_NEW_NOTICE;
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    // A hook that was still starting when the test ended may create state in the directory after the first removal
    // pass: retry ENOTEMPTY instead of failing the test on that race.
    rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
  });

  // The session notice reads the shipped manifest, whose switches are OMC_REPLY_ENABLED and OMC_WISHLIST. OMC_REPLY_ENABLED
  // is offered only with the telegram token, so these tests write one, answer every other switch off, and leave that switch
  // as the only undecided one.
  function leaveOnlyReplyEnabledUndecided(): void {
    writeFileSync(
      join(config, '.omc-config.json'),
      JSON.stringify({
        notifications: {
          enabled: true,
          events: { 'session-end': { telegram: { enabled: true, botToken: '123:abc', chatId: '42' } } },
        },
      }),
    );
    const answered = Object.fromEntries(
      WHATS_NEW_MANIFEST.filter((entry) => entry.id !== 'OMC_REPLY_ENABLED').map((entry) => [entry.id, 'off' as const]),
    );
    writeLedger(ledgerPath(), { seenVersion: CURRENT, answered });
  }

  it('reads a missing ledger as version 0.0.0 with no answers', () => {
    expect(existsSync(ledgerPath())).toBe(false);
    expect(readLedger(ledgerPath())).toEqual({ seenVersion: '0.0.0', answered: {} });
  });

  it('writes the ledger and reads the same content back', () => {
    writeLedger(ledgerPath(), { seenVersion: CURRENT, answered: { OMC_JEV: 'on' } });
    expect(readLedger(ledgerPath())).toEqual({ seenVersion: CURRENT, answered: { OMC_JEV: 'on' } });
  });

  it('refuses a corrupt ledger instead of treating it as empty', () => {
    mkdirSync(dirname(ledgerPath()), { recursive: true });
    writeFileSync(ledgerPath(), '{not json');
    expect(() => readLedger(ledgerPath())).toThrow();
  });

  it('refuses a ledger whose shape does not match the schema', () => {
    mkdirSync(dirname(ledgerPath()), { recursive: true });
    writeFileSync(ledgerPath(), JSON.stringify({ seenVersion: CURRENT, answered: { OMC_JEV: 'maybe' } }));
    expect(() => readLedger(ledgerPath())).toThrow('unexpected shape');
  });

  it('accepts event-level telegram credentials as meeting the reply requirement', async () => {
    writeFileSync(
      join(config, '.omc-config.json'),
      JSON.stringify({
        notifications: {
          enabled: true,
          events: { 'session-end': { telegram: { enabled: true, botToken: '123:abc', chatId: '42' } } },
        },
      }),
    );
    vi.resetModules();
    const fresh = await import('../index.js');
    expect(fresh.defaultRequirementMet('telegram-token')).toBe(true);
  });

  it('offers the switches without a requirement and blocks the one whose requirement is missing', () => {
    const report = buildWhatsNewReport({
      manifest: TEST_MANIFEST,
      ledger: readLedger(ledgerPath()),
      currentVersion: CURRENT,
      requirementMet: NO_TOKEN,
    });
    expect(report.offer.map((entry) => entry.id)).toEqual(['OMC_JEV', 'OMC_TEST_B']);
    expect(report.offer.every((entry) => entry.new)).toBe(true);
    expect(report.blocked).toEqual([expect.objectContaining({ id: 'OMC_TEST_C', requires: 'telegram-token' })]);
  });

  it('record waits for the ledger lock so a concurrent answer cannot be lost', async () => {
    const script = join(home, 'record-child.mts');
    const commandUrl = pathToFileURL(join(REPO_ROOT, 'src', 'cli', 'commands', 'whats-new.ts')).href;
    writeFileSync(
      script,
      [
        "import { writeFileSync } from 'node:fs';",
        `const { whatsNewRecord } = await import(${JSON.stringify(commandUrl)});`,
        'const [id, ready, done] = process.argv.slice(2);',
        "writeFileSync(ready, 'ready');",
        "const result = whatsNewRecord({ id, decision: 'off', manifest: [{ id, env: id, value: '1', since: '5.13.0', summary: 'Test', decision: 'required' }] });",
        'writeFileSync(done, JSON.stringify(result));',
      ].join('\n'),
    );
    const ready = join(home, 'ready');
    const done = join(home, 'done');
    const handle = acquireFileLockSync(lockPathFor(ledgerPath()));
    expect(handle).not.toBeNull();
    const child = spawn(process.execPath, ['--import', 'tsx', script, 'OMC_CHILD', ready, done], {
      cwd: REPO_ROOT,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: home,
        USERPROFILE: home,
        CLAUDE_CONFIG_DIR: config,
        OMC_HOME: process.env.OMC_HOME ?? '',
      },
      stdio: 'ignore',
    });
    try {
      const deadline = Date.now() + 15_000;
      while (!existsSync(ready) && Date.now() < deadline) await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
      expect(existsSync(ready)).toBe(true);
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 300));
      expect(existsSync(done)).toBe(false);
    } finally {
      releaseFileLockSync(handle!);
    }
    const deadline = Date.now() + 15_000;
    while (!existsSync(done) && Date.now() < deadline) await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
    expect(existsSync(done)).toBe(true);
    const exitCode = await new Promise<number | null>((resolveExit) => {
      if (child.exitCode !== null) resolveExit(child.exitCode);
      else child.once('exit', resolveExit);
    });
    expect(exitCode).toBe(0);
    expect(JSON.parse(readFileSync(done, 'utf8')).exitCode).toBe(0);
    expect(readLedger(ledgerPath()).answered).toEqual({ OMC_CHILD: 'off' });
  }, 30000);

  it('omc whats-new --json: offer has 2 entries and blocked has 1 without the token', () => {
    const result = whatsNewList({ json: true, manifest: TEST_MANIFEST, requirementMet: NO_TOKEN });
    expect(result.exitCode).toBe(0);
    const report = JSON.parse(result.output);
    expect(report.offer).toHaveLength(2);
    expect(report.blocked).toHaveLength(1);
  });

  it('record on writes the env switch into settings.json, keeps the earlier file as .bak, and removes the switch from offer', () => {
    const settings = join(config, 'settings.json');
    const before = '{\n  "theme": "dark"\n}\n';
    writeFileSync(settings, before);

    const recorded = whatsNewRecord({ id: 'OMC_JEV', decision: 'on', manifest: TEST_MANIFEST, requirementMet: NO_TOKEN });
    expect(recorded.exitCode).toBe(0);

    const written = JSON.parse(readFileSync(settings, 'utf8'));
    expect(written.env).toEqual({ OMC_JEV: 'test-a' });
    expect(written.theme).toBe('dark');
    expect(readFileSync(`${settings}.bak`, 'utf8')).toBe(before);

    const listed = whatsNewList({ json: true, manifest: TEST_MANIFEST, requirementMet: NO_TOKEN });
    expect(offerIds(listed.output)).toEqual(['OMC_TEST_B']);
  });

  it('record on refuses a switch whose requirement is missing and leaves settings.json alone', () => {
    const settings = join(config, 'settings.json');
    writeFileSync(settings, '{}\n');

    const result = whatsNewRecord({ id: 'OMC_TEST_C', decision: 'on', manifest: TEST_MANIFEST, requirementMet: NO_TOKEN });
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain('telegram-token');
    expect(readFileSync(settings, 'utf8')).toBe('{}\n');
    expect(existsSync(`${settings}.bak`)).toBe(false);
  });

  it('record on refuses settings.json with a non-object root before writing', () => {
    const settings = join(config, 'settings.json');
    writeFileSync(settings, '[]\n');

    const result = whatsNewRecord({ id: 'OMC_JEV', decision: 'on', manifest: TEST_MANIFEST, requirementMet: NO_TOKEN });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('unexpected shape');
    expect(readFileSync(settings, 'utf8')).toBe('[]\n');
    expect(existsSync(`${settings}.bak`)).toBe(false);
    expect(readLedger(ledgerPath()).answered).toEqual({});
  });

  it('record on writes through a symlinked settings.json and keeps the link', { skip: process.platform === 'win32' }, () => {
    const dotfiles = join(home, 'dotfiles');
    mkdirSync(dotfiles, { recursive: true });
    const target = join(dotfiles, 'settings.json');
    const before = '{\n  "theme": "dark"\n}\n';
    writeFileSync(target, before);
    const settings = join(config, 'settings.json');
    symlinkSync(target, settings);

    const result = whatsNewRecord({ id: 'OMC_JEV', decision: 'on', manifest: TEST_MANIFEST, requirementMet: NO_TOKEN });
    expect(result.exitCode).toBe(0);
    expect(lstatSync(settings).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(target, 'utf8')).env).toEqual({ OMC_JEV: 'test-a' });
    expect(readFileSync(`${settings}.bak`, 'utf8')).toBe(before);
  });

  it('record on reads the ledger before it changes settings.json, so a corrupt ledger leaves the settings alone', () => {
    const settings = join(config, 'settings.json');
    writeFileSync(settings, '{}\n');
    mkdirSync(dirname(ledgerPath()), { recursive: true });
    writeFileSync(ledgerPath(), '{not json');

    const result = whatsNewRecord({ id: 'OMC_JEV', decision: 'on', manifest: TEST_MANIFEST, requirementMet: NO_TOKEN });
    expect(result.exitCode).toBe(1);
    expect(readFileSync(settings, 'utf8')).toBe('{}\n');
    expect(existsSync(`${settings}.bak`)).toBe(false);
  });

  it('record on accepts a value that already equals the switch', () => {
    const settings = join(config, 'settings.json');
    const before = '{\n  "env": {\n    "OMC_JEV": "test-a"\n  }\n}\n';
    writeFileSync(settings, before);

    const result = whatsNewRecord({ id: 'OMC_JEV', decision: 'on', manifest: TEST_MANIFEST, requirementMet: NO_TOKEN });
    expect(result.exitCode).toBe(0);
    expect(readFileSync(settings, 'utf8')).toBe(before);
    expect(existsSync(`${settings}.bak`)).toBe(false);
    expect(readLedger(ledgerPath()).answered).toEqual({ OMC_JEV: 'on' });
  });

  it('the OMC_JEV checker flags an unknown point name and accepts the all, off and modifier words', () => {
    expect(unknownOmcJevPoints('compaction')).toEqual(['compaction']);
    expect(unknownOmcJevPoints('all:active,context-pruning:active')).toEqual([]);
    expect(unknownOmcJevPoints('model-routing:shadow,off')).toEqual([]);
  });

  it('record on names the --force hazard when the existing value is a list of points', () => {
    const settings = join(config, 'settings.json');
    const before = '{\n  "env": {\n    "OMC_JEV": "model-routing:active,context-pruning"\n  }\n}\n';
    writeFileSync(settings, before);

    const result = whatsNewRecord({ id: 'OMC_JEV', decision: 'on', manifest: TEST_MANIFEST, requirementMet: NO_TOKEN });
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain('lists other points');
    expect(readFileSync(settings, 'utf8')).toBe(before);
  });

  it('record on refuses to overwrite a switch the user set to another value, and changes nothing', () => {
    const settings = join(config, 'settings.json');
    const before = '{\n  "env": {\n    "OMC_JEV": "all:active"\n  }\n}\n';
    writeFileSync(settings, before);

    const result = whatsNewRecord({ id: 'OMC_JEV', decision: 'on', manifest: TEST_MANIFEST, requirementMet: NO_TOKEN });
    expect(result.exitCode).toBe(2);
    expect(result.output).not.toContain('all:active');
    expect(result.output).toContain('--force');
    expect(readFileSync(settings, 'utf8')).toBe(before);
    expect(existsSync(`${settings}.bak`)).toBe(false);
    expect(offerIds(whatsNewList({ json: true, manifest: TEST_MANIFEST, requirementMet: NO_TOKEN }).output)).toContain('OMC_JEV');
  });

  it('record on --force overwrites the value and keeps the settings from before as .bak', () => {
    const settings = join(config, 'settings.json');
    const before = '{\n  "env": {\n    "OMC_JEV": "all:active"\n  }\n}\n';
    writeFileSync(settings, before);

    const result = whatsNewRecord({ id: 'OMC_JEV', decision: 'on', force: true, manifest: TEST_MANIFEST, requirementMet: NO_TOKEN });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(readFileSync(settings, 'utf8')).env).toEqual({ OMC_JEV: 'test-a' });
    expect(readFileSync(`${settings}.bak`, 'utf8')).toBe(before);
  });

  it('a value changed by hand after it was read is refused, and the hand edit stays', () => {
    const settings = join(config, 'settings.json');
    writeFileSync(settings, '{\n  "env": {\n    "OMC_TEST_B": "1"\n  }\n}\n');
    const expected = revisionOf(readUserSettingsEnv('OMC_TEST_B'));
    const edited = '{\n  "env": {\n    "OMC_TEST_B": "edited-by-hand"\n  }\n}\n';
    writeFileSync(settings, edited);

    const [result] = writeUserSettingsChanges([{ kind: 'value', name: 'OMC_TEST_B', to: 'reset', expected }]);
    expect(result.status).toBe('refused');
    expect(readFileSync(settings, 'utf8')).toBe(edited);
    expect(existsSync(`${settings}.bak`)).toBe(false);
  });

  it('a change read before another writer touched a different variable keeps both changes', () => {
    const settings = join(config, 'settings.json');
    writeFileSync(settings, '{}\n');
    const expected = revisionOf(readUserSettingsEnv('OMC_TEST_B'));

    expect(whatsNewRecord({ id: 'OMC_JEV', decision: 'on', manifest: TEST_MANIFEST, requirementMet: NO_TOKEN }).exitCode).toBe(0);
    const [result] = writeUserSettingsChanges([{ kind: 'value', name: 'OMC_TEST_B', to: '1', expected }]);

    expect(result.status).toBe('changed');
    expect(JSON.parse(readFileSync(settings, 'utf8')).env).toEqual({ OMC_JEV: 'test-a', OMC_TEST_B: '1' });
  });

  it('two changes to one list keep an item that neither names, in order', () => {
    const settings = join(config, 'settings.json');
    writeFileSync(settings, JSON.stringify({ env: { OMC_CHANNEL_SOURCES: 'inbox,foreign-item' } }));
    const expected = revisionOf(readUserSettingsEnv('OMC_CHANNEL_SOURCES'));
    const unsetItems = ['inbox'];

    const results = writeUserSettingsChanges([
      { kind: 'item', name: 'OMC_CHANNEL_SOURCES', item: 'email', to: 'on', unsetItems, expected },
      { kind: 'item', name: 'OMC_CHANNEL_SOURCES', item: 'telegram', to: 'on', unsetItems, expected },
    ]);

    expect(results.map((result) => result.status)).toEqual(['changed', 'changed']);
    expect(JSON.parse(readFileSync(settings, 'utf8')).env).toEqual({ OMC_CHANNEL_SOURCES: 'inbox,foreign-item,email,telegram' });
  });

  it('enabling an item with no variable writes the unset items first: inbox,email', () => {
    const settings = join(config, 'settings.json');
    writeFileSync(settings, '{}\n');
    const expected = revisionOf(readUserSettingsEnv('OMC_CHANNEL_SOURCES'));

    const [result] = writeUserSettingsChanges([
      { kind: 'item', name: 'OMC_CHANNEL_SOURCES', item: 'email', to: 'on', unsetItems: ['inbox'], expected },
    ]);
    expect(result.status).toBe('changed');
    expect(JSON.parse(readFileSync(settings, 'utf8')).env).toEqual({ OMC_CHANNEL_SOURCES: 'inbox,email' });
  });

  it('resetting the last item of a list removes the variable', () => {
    const settings = join(config, 'settings.json');
    writeFileSync(settings, JSON.stringify({ env: { OMC_ENABLE_TOOLS: 'git', OTHER: 'x' } }));
    const expected = revisionOf(readUserSettingsEnv('OMC_ENABLE_TOOLS'));

    const [result] = writeUserSettingsChanges([{ kind: 'item', name: 'OMC_ENABLE_TOOLS', item: 'git', to: 'reset', expected }]);
    expect(result.status).toBe('changed');
    expect(JSON.parse(readFileSync(settings, 'utf8')).env).toEqual({ OTHER: 'x' });
  });

  it('switching off a tool group matches it without case and keeps the other items as written', () => {
    const settings = join(config, 'settings.json');
    writeFileSync(settings, JSON.stringify({ env: { OMC_ENABLE_TOOLS: 'SSH,Git' } }));
    const expected = revisionOf(readUserSettingsEnv('OMC_ENABLE_TOOLS'));

    const [result] = writeUserSettingsChanges([{ kind: 'item', name: 'OMC_ENABLE_TOOLS', item: 'ssh', to: 'off', expected }]);
    expect(result.status).toBe('changed');
    expect(JSON.parse(readFileSync(settings, 'utf8')).env).toEqual({ OMC_ENABLE_TOOLS: 'Git' });
  });

  it('switching on a tool group that is listed in another case changes nothing', () => {
    const settings = join(config, 'settings.json');
    writeFileSync(settings, JSON.stringify({ env: { OMC_ENABLE_TOOLS: 'SSH,Git' } }));
    const before = readFileSync(settings, 'utf8');
    const expected = revisionOf(readUserSettingsEnv('OMC_ENABLE_TOOLS'));

    const [result] = writeUserSettingsChanges([{ kind: 'item', name: 'OMC_ENABLE_TOOLS', item: 'ssh', to: 'on', expected }]);
    expect(result.status).toBe('unchanged');
    expect(readFileSync(settings, 'utf8')).toBe(before);
  });

  it('switching off a channel listed in another case changes nothing: only tool groups ignore case', () => {
    const settings = join(config, 'settings.json');
    writeFileSync(settings, JSON.stringify({ env: { OMC_CHANNEL_SOURCES: 'Email' } }));
    const before = readFileSync(settings, 'utf8');
    const expected = revisionOf(readUserSettingsEnv('OMC_CHANNEL_SOURCES'));

    const [result] = writeUserSettingsChanges([{ kind: 'item', name: 'OMC_CHANNEL_SOURCES', item: 'email', to: 'off', expected }]);
    expect(result.status).toBe('unchanged');
    expect(readFileSync(settings, 'utf8')).toBe(before);
  });

  it('switching off the only unset item writes an empty text, which reads as an empty list', () => {
    const settings = join(config, 'settings.json');
    writeFileSync(settings, '{}\n');
    const expected = revisionOf(readUserSettingsEnv('OMC_CHANNEL_SOURCES'));

    const [result] = writeUserSettingsChanges([
      { kind: 'item', name: 'OMC_CHANNEL_SOURCES', item: 'inbox', to: 'off', unsetItems: ['inbox'], expected },
    ]);
    expect(result.status).toBe('changed');
    expect(JSON.parse(readFileSync(settings, 'utf8')).env).toEqual({ OMC_CHANNEL_SOURCES: '' });
  });

  it('switching off inbox from inbox,email leaves email', () => {
    const settings = join(config, 'settings.json');
    writeFileSync(settings, JSON.stringify({ env: { OMC_CHANNEL_SOURCES: 'inbox,email' } }));
    const expected = revisionOf(readUserSettingsEnv('OMC_CHANNEL_SOURCES'));

    const [result] = writeUserSettingsChanges([
      { kind: 'item', name: 'OMC_CHANNEL_SOURCES', item: 'inbox', to: 'off', unsetItems: ['inbox'], expected },
    ]);
    expect(result.status).toBe('changed');
    expect(JSON.parse(readFileSync(settings, 'utf8')).env).toEqual({ OMC_CHANNEL_SOURCES: 'email' });
  });

  it('resetting inbox from an empty text removes the variable', () => {
    const settings = join(config, 'settings.json');
    writeFileSync(settings, JSON.stringify({ env: { OMC_CHANNEL_SOURCES: '' } }));
    const expected = revisionOf(readUserSettingsEnv('OMC_CHANNEL_SOURCES'));

    const [result] = writeUserSettingsChanges([
      { kind: 'item', name: 'OMC_CHANNEL_SOURCES', item: 'inbox', to: 'reset', unsetItems: ['inbox'], expected },
    ]);
    expect(result.status).toBe('changed');
    expect(JSON.parse(readFileSync(settings, 'utf8')).env).toEqual({});
  });

  it('enabling email on an empty text gives email alone', () => {
    const settings = join(config, 'settings.json');
    writeFileSync(settings, JSON.stringify({ env: { OMC_CHANNEL_SOURCES: '' } }));
    const expected = revisionOf(readUserSettingsEnv('OMC_CHANNEL_SOURCES'));

    const [result] = writeUserSettingsChanges([
      { kind: 'item', name: 'OMC_CHANNEL_SOURCES', item: 'email', to: 'on', unsetItems: ['inbox'], expected },
    ]);
    expect(result.status).toBe('changed');
    expect(JSON.parse(readFileSync(settings, 'utf8')).env).toEqual({ OMC_CHANNEL_SOURCES: 'email' });
  });

  it('a broken settings.json gives the fixed sentence and never its text', () => {
    const settings = join(config, 'settings.json');
    writeFileSync(settings, '{ "env": { "OMC_TEST_B": "INVENTED-TOKEN-41" ');

    let message = '';
    try {
      writeUserSettingsChanges([{ kind: 'value', name: 'OMC_TEST_B', to: '1', expected: revisionOf(undefined) }]);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe(`settings.json is not valid JSON: ${settings}`);
    expect(message).not.toContain('INVENTED-TOKEN-41');
  });

  it('a conflict with a hand-set value never prints that value', () => {
    const settings = join(config, 'settings.json');
    writeFileSync(settings, JSON.stringify({ env: { OMC_JEV: 'INVENTED-TOKEN-41' } }));

    const result = whatsNewRecord({ id: 'OMC_JEV', decision: 'on', manifest: TEST_MANIFEST, requirementMet: NO_TOKEN });
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain('--force');
    expect(result.output).not.toContain('INVENTED-TOKEN-41');
    expect(readFileSync(settings, 'utf8')).toContain('INVENTED-TOKEN-41');
  });

  it('a second record on keeps the first .bak and writes the switch into the current settings', () => {
    const settings = join(config, 'settings.json');
    const before = '{\n  "theme": "dark"\n}\n';
    writeFileSync(settings, before);

    expect(whatsNewRecord({ id: 'OMC_JEV', decision: 'on', manifest: TEST_MANIFEST, requirementMet: NO_TOKEN }).exitCode).toBe(0);
    expect(whatsNewRecord({ id: 'OMC_TEST_B', decision: 'on', manifest: TEST_MANIFEST, requirementMet: NO_TOKEN }).exitCode).toBe(0);

    const written = JSON.parse(readFileSync(settings, 'utf8'));
    expect(written.env).toEqual({ OMC_JEV: 'test-a', OMC_TEST_B: '1' });
    expect(written.theme).toBe('dark');
    expect(readFileSync(`${settings}.bak`, 'utf8')).toBe(before);
  });

  it('record rejects an unknown switch id', () => {
    const result = whatsNewRecord({ id: 'NOPE', decision: 'off', manifest: TEST_MANIFEST, requirementMet: NO_TOKEN });
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain('NOPE');
  });

  it('later keeps the switch on offer; off removes it and never writes settings.json', () => {
    expect(whatsNewRecord({ id: 'OMC_JEV', decision: 'later', manifest: TEST_MANIFEST, requirementMet: NO_TOKEN }).exitCode).toBe(0);
    expect(offerIds(whatsNewList({ json: true, manifest: TEST_MANIFEST, requirementMet: NO_TOKEN }).output)).toContain('OMC_JEV');

    expect(whatsNewRecord({ id: 'OMC_JEV', decision: 'off', manifest: TEST_MANIFEST, requirementMet: NO_TOKEN }).exitCode).toBe(0);
    expect(offerIds(whatsNewList({ json: true, manifest: TEST_MANIFEST, requirementMet: NO_TOKEN }).output)).not.toContain('OMC_JEV');

    expect(existsSync(join(config, 'settings.json'))).toBe(false);
    const ledger = readLedger(ledgerPath());
    expect(ledger.answered).toEqual({ OMC_JEV: 'off' });
    expect(ledger.seenVersion).toBe(getRuntimePackageVersion());
  });

  it('session notice is empty unless OMC_WHATS_NEW_NOTICE=1, then counts the offered switches', async () => {
    leaveOnlyReplyEnabledUndecided();
    // The notice module reads the config file when it loads, so it is loaded again after the token is written.
    vi.resetModules();
    const { whatsNewNotice: noticeWithToken } = await import('../index.js');

    expect(noticeWithToken()).toBe('');
    process.env.OMC_WHATS_NEW_NOTICE = '1';
    expect(noticeWithToken()).toBe('1 new switch waits for a decision: /oh-my-claudecode:whats-new');
  });

  it('session start adds the notice to additionalContext only with OMC_WHATS_NEW_NOTICE=1', () => {
    leaveOnlyReplyEnabledUndecided();
    const plugin = join(home, 'plugin');
    const project = join(home, 'project');
    mkdirSync(plugin, { recursive: true });
    mkdirSync(project, { recursive: true });
    writeFileSync(join(plugin, 'package.json'), JSON.stringify({ version: CURRENT }));

    const run = (notice: boolean, dir: string = project): string => {
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH ?? '',
        HOME: home,
        USERPROFILE: home,
        CLAUDE_CONFIG_DIR: config,
        CLAUDE_PLUGIN_ROOT: plugin,
        OMC_HOME: join(home, 'omc'),
        OMC_NOTIFY: '0',
        // No detached update refresh: it writes under CLAUDE_CONFIG_DIR while the afterEach removes home.
        OMC_HOOK_BACKGROUND_CHILD: '1',
      };
      if (notice) env.OMC_WHATS_NEW_NOTICE = '1';
      const result = spawnSync(process.execPath, [join(scriptRoot, 'scripts', 'session-start.mjs')], {
        cwd: dir,
        input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'whats-new-notice', cwd: dir, source: 'startup' }),
        encoding: 'utf8',
        timeout: 60000,
        env,
      });
      expect(result.status, result.stderr).toBe(0);
      const output = JSON.parse(result.stdout.trim());
      return output.hookSpecificOutput?.additionalContext ?? '';
    };

    expect(run(true)).toContain('1 new switch waits for a decision');
    expect(run(false)).not.toContain('wait for a decision');

    // Inside a repository the notice comes from the normal workspace path, not the no-workspace branch.
    const workspace = join(home, 'workspace');
    mkdirSync(workspace, { recursive: true });
    expect(spawnSync('git', ['init', '-q'], { cwd: workspace }).status).toBe(0);
    expect(run(true, workspace)).toContain('1 new switch waits for a decision');
    expect(run(false, workspace)).not.toContain('wait for a decision');
  }, 120000);

  // The hook scripts are copied next to a stub of dist/notifications/index.js, so the test shows what session start
  // reads from the shipped module, with no build and no dist/features file unless oldPathFile is given.
  function runSessionStartWithStubNotifications(stub: string, oldPathFile?: string) {
    const root = mkdtempSync(join(tmpdir(), 'omc-whats-new-stub-'));
    try {
      cpSync(join(REPO_ROOT, 'scripts'), join(root, 'scripts'), { recursive: true });
      mkdirSync(join(root, 'dist', 'notifications'), { recursive: true });
      writeFileSync(join(root, 'dist', 'notifications', 'index.js'), stub);
      if (oldPathFile !== undefined) {
        mkdirSync(join(root, 'dist', 'features', 'whats-new'), { recursive: true });
        writeFileSync(join(root, 'dist', 'features', 'whats-new', 'notice.js'), oldPathFile);
      }
      writeFileSync(join(root, 'package.json'), JSON.stringify({ version: CURRENT }));
      const project = join(home, 'project');
      mkdirSync(project, { recursive: true });
      return spawnSync(process.execPath, [join(root, 'scripts', 'session-start.mjs')], {
        cwd: project,
        input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'whats-new-stub', cwd: project, source: 'startup' }),
        encoding: 'utf8',
        timeout: 60000,
        env: {
          PATH: process.env.PATH ?? '',
          HOME: home,
          USERPROFILE: home,
          CLAUDE_CONFIG_DIR: config,
          CLAUDE_PLUGIN_ROOT: root,
          OMC_HOME: join(home, 'omc'),
          OMC_NOTIFY: '0',
          OMC_HOOK_BACKGROUND_CHILD: '1',
          OMC_WHATS_NEW_NOTICE: '1',
        },
      });
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
    }
  }

  it('session start takes the notice from the shipped notifications module, with no dist/features file', () => {
    leaveOnlyReplyEnabledUndecided();

    const result = runSessionStartWithStubNotifications(
      "export const whatsNewNotice = () => 'notice from the shipped module';\n",
    );
    expect(result.status, result.stderr).toBe(0);
    expect(additionalContextOf(result.stdout)).toContain('notice from the shipped module');
  }, 120000);

  it('session start keeps its normal output and adds no notice when the shipped module exports whatsNewNotice as a non-function', () => {
    leaveOnlyReplyEnabledUndecided();

    // A dist/features file from before the move would give a notice. The hook must not read it, so this test fails
    // against the literal dist/features path that the hook read before. A crash would leave stdout empty and fail the JSON parse.
    const result = runSessionStartWithStubNotifications(
      "export const notify = async () => null;\nexport const whatsNewNotice = 'not a function';\n",
      "export const whatsNewNotice = () => 'notice from the old path';\n",
    );
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout.trim()).continue).toBe(true);
    expect(additionalContextOf(result.stdout)).not.toContain('wait for a decision');
    expect(additionalContextOf(result.stdout)).not.toContain('notice from the old path');
  }, 120000);

  it('session start adds no notice when the shipped module has no whatsNewNotice export', () => {
    leaveOnlyReplyEnabledUndecided();

    const result = runSessionStartWithStubNotifications('export const notify = async () => null;\n');
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout.trim()).continue).toBe(true);
    expect(additionalContextOf(result.stdout)).not.toContain('wait for a decision');
  }, 120000);

  it('standalone session-start template shows the whats-new notice when opted in', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-whats-new-standalone-'));
    try {
      mkdirSync(join(root, 'hooks', 'lib'), { recursive: true });
      cpSync(join(REPO_ROOT, 'scripts', 'lib'), join(root, 'hooks', 'lib'), { recursive: true });
      copyFileSync(join(REPO_ROOT, 'templates', 'hooks', 'session-start.mjs'), join(root, 'hooks', 'session-start.mjs'));
      const project = join(home, 'standalone-project');
      mkdirSync(join(project, '.git'), { recursive: true });
      const run = (env: NodeJS.ProcessEnv) =>
        spawnSync(process.execPath, [join(root, 'hooks', 'session-start.mjs')], {
          cwd: project,
          input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 'standalone-notice', cwd: project }),
          encoding: 'utf8',
          timeout: 60_000,
          env: {
            ...process.env,
            PATH: process.env.PATH ?? '',
            HOME: home,
            USERPROFILE: home,
            CLAUDE_CONFIG_DIR: config,
            CLAUDE_PLUGIN_ROOT: '',
            OMC_HOME: join(home, 'omc'),
            OMC_STATE_DIR: '',
            OMC_NOTIFY: '0',
            OMC_WHATS_NEW_NOTICE: '1',
            // No detached update refresh: it writes under CLAUDE_CONFIG_DIR while the afterEach removes home.
            OMC_HOOK_BACKGROUND_CHILD: '1',
            ...env,
          },
        });
      leaveOnlyReplyEnabledUndecided();
      const shown = run({});
      expect(shown.status, shown.stderr).toBe(0);
      expect(additionalContextOf(shown.stdout)).toContain('1 new switch waits for a decision');
      const off = run({ OMC_WHATS_NEW_NOTICE: '0' });
      expect(additionalContextOf(off.stdout)).not.toContain('wait for a decision');
      writeLedger(join(home, 'omc', 'state', 'features-ledger.json'), {
        seenVersion: CURRENT,
        answered: { OMC_REPLY_ENABLED: 'off', OMC_WISHLIST: 'off' },
      });
      const answered = run({});
      expect(additionalContextOf(answered.stdout)).not.toContain('wait for a decision');
      mkdirSync(config, { recursive: true });
      writeFileSync(
        join(config, '.omc-config.json'),
        JSON.stringify({
          notificationProfiles: {
            work: {
              enabled: true,
              events: { 'session-end': { telegram: { enabled: true, botToken: '123:abc', chatId: '42' } } },
            },
          },
        }),
      );
      writeLedger(join(home, 'omc', 'state', 'features-ledger.json'), { seenVersion: CURRENT, answered: { OMC_WISHLIST: 'off' } });
      const profiled = run({ OMC_NOTIFY_PROFILE: 'work' });
      expect(additionalContextOf(profiled.stdout)).toContain('1 new switch waits for a decision');
      writeFileSync(
        join(config, '.omc-config.json'),
        JSON.stringify({ notifications: null, stopHookCallbacks: { telegram: { enabled: true, botToken: '123:abc', chatId: '42' } } }),
      );
      const legacy = run({});
      expect(additionalContextOf(legacy.stdout)).toContain('1 new switch waits for a decision');
      writeFileSync(
        join(config, '.omc-config.json'),
        JSON.stringify({ notifications: { enabled: true, telegram: { enabled: false, botToken: '123:abc' }, events: {} } }),
      );
      const disabledTop = run({});
      expect(additionalContextOf(disabledTop.stdout)).not.toContain('wait for a decision');
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
    }
  }, 120000);

  it('notifications module imports without node_modules while the notice is off', () => {
    const root = mkdtempSync(join(tmpdir(), 'omc-whats-new-nomodules-'));
    try {
      writeFileSync(join(root, 'package.json'), '{"type":"module"}\n');
      cpSync(join(scriptRoot, 'dist'), join(root, 'dist'), { recursive: true });
      cpSync(join(REPO_ROOT, 'scripts'), join(root, 'scripts'), { recursive: true });
      expect(existsSync(join(root, 'node_modules'))).toBe(false);
      const moduleUrl = pathToFileURL(join(root, 'dist', 'notifications', 'index.js')).href;
      const env: NodeJS.ProcessEnv = {
        PATH: process.env.PATH ?? '',
        HOME: root,
        USERPROFILE: root,
        CLAUDE_CONFIG_DIR: join(root, '.claude'),
        OMC_HOME: join(root, 'omc'),
        // OMC_WISHLIST is answered off in the ledger written below, so the one switch left, OMC_REPLY_ENABLED, is offered
        // only once a Telegram token is present.
        OMC_TELEGRAM_BOT_TOKEN: '123:abc',
        OMC_TELEGRAM_CHAT_ID: '42',
      };
      delete env.NODE_PATH;
      mkdirSync(join(root, 'omc', 'state'), { recursive: true });
      writeLedger(join(root, 'omc', 'state', 'features-ledger.json'), { seenVersion: '0.0.0', answered: { OMC_WISHLIST: 'off' } });
      const result = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `import { whatsNewNotice } from ${JSON.stringify(moduleUrl)}; if ((await whatsNewNotice()) !== '') process.exit(3); process.env.OMC_WHATS_NEW_NOTICE = '1'; const notice = await whatsNewNotice(); if (notice !== '1 new switch waits for a decision: /oh-my-claudecode:whats-new') process.exit(4);` ,
        ],
        { cwd: root, env, encoding: 'utf8', timeout: 30_000 },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(result.stderr).not.toContain('ERR_MODULE_NOT_FOUND');
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
    }
  });

  it('notifications notice reads the ledger only when the switch is on', async () => {
    mkdirSync(dirname(ledgerPath()), { recursive: true });
    writeFileSync(ledgerPath(), '{not json');
    vi.resetModules();
    try {
      const { whatsNewNotice: barrelNotice } = await import('../../../notifications/index.js');
      await expect(barrelNotice()).resolves.toBe('');
      process.env.OMC_WHATS_NEW_NOTICE = '1';
      await expect(barrelNotice()).rejects.toThrow();
    } finally {
      vi.resetModules();
    }
  });
});
