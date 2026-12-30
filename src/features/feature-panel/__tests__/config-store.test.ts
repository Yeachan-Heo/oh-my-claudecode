import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { spawn } from 'child_process';
import { pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getConfigPaths } from '../../../config/loader.js';
import { acquireFileLockSync, releaseFileLockSync } from '../../../lib/file-lock.js';
import { getGlobalOmcConfigCandidates } from '../../../utils/paths.js';
import { readConfigKey, removeConfigKey, setConfigKey } from '../config-store.js';
import { applyChangesWith, loadPanelWith, type PanelDeps } from '../panel.js';
import { REGISTRY } from '../registry.js';
import type { ConfigFile, FeatureAdapter, Registry, SettingEntry } from '../types.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../../..');
const TSX_LOADER = join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'loader.mjs');
const STORE_MODULE = resolve(import.meta.dirname, '../config-store.ts');

const ENV_KEYS = ['CLAUDE_CONFIG_DIR', 'OMC_CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME', 'OMC_HOME'] as const;

let root: string;
let claudeDir: string;
let saved: Record<string, string | undefined>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-config-store-'));
  claudeDir = join(root, 'claude');
  mkdirSync(claudeDir);
  saved = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  delete process.env.OMC_CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  process.env.XDG_CONFIG_HOME = join(root, 'xdg');
  process.env.OMC_HOME = join(root, 'omc-home');
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

/** The file a ConfigFile names in this test's temporary directories. */
function fileOf(file: ConfigFile): string {
  if (file === 'omc-config') return join(claudeDir, '.omc-config.json');
  if (file === 'omc-jsonc') return getConfigPaths().user;
  if (file === 'voice-calls') return join(claudeDir, '.omc', 'voice', 'calls.json');
  return getGlobalOmcConfigCandidates('config.json')[0];
}

describe('config-store', () => {
  it('keeps the BOM, comments and foreign keys when one key is set', () => {
    const file = fileOf('omc-jsonc');
    mkdirSync(dirname(file), { recursive: true });
    const original =
      '\uFEFF// managed by hand\n{\n  // keep me\n  "other": { "x": 1 },\n  "codeSimplifier": { "enabled": false }, /* block */\n  "list": [1, 2,],\n}\n';
    writeFileSync(file, original);

    const result = setConfigKey('omc-jsonc', 'codeSimplifier.enabled', true, { present: true, value: false });

    expect(result.status).toBe('changed');
    const text = readFileSync(file, 'utf8');
    expect(text.startsWith('\uFEFF')).toBe(true);
    expect(text).toContain('// managed by hand');
    expect(text).toContain('// keep me');
    expect(text).toContain('/* block */');
    expect(readConfigKey('omc-jsonc', 'other.x')).toEqual({ ok: true, present: true, value: 1 });
    expect(readConfigKey('omc-jsonc', 'codeSimplifier.enabled')).toEqual({ ok: true, present: true, value: true });
  });

  it.skipIf(process.platform === 'win32')('keeps a 0600 file at 0600', () => {
    const file = fileOf('omc-config');
    writeFileSync(file, '{}\n');
    chmodSync(file, 0o600);

    expect(setConfigKey('omc-config', 'a.b', 1, { present: false }).status).toBe('changed');
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it.skipIf(process.platform === 'win32')('writes through a symlink and keeps the link', () => {
    const real = join(root, 'real-config.json');
    writeFileSync(real, '{}\n');
    const link = fileOf('omc-config');
    symlinkSync(real, link);

    expect(setConfigKey('omc-config', 'a', 1, { present: false }).status).toBe('changed');
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(real, 'utf8'))).toEqual({ a: 1 });
  });

  it('leaves a broken file untouched and does not quote its content', () => {
    const file = fileOf('omc-config');
    const broken = '{"token": "SECRET-VALUE",';
    writeFileSync(file, broken);

    const set = setConfigKey('omc-config', 'a.b', 1, { present: false });
    const remove = removeConfigKey('omc-config', 'a.b', { present: false });
    const read = readConfigKey('omc-config', 'a.b');

    expect(set.status).toBe('failed');
    expect(remove.status).toBe('failed');
    expect(read.ok).toBe(false);
    expect(JSON.stringify([set, remove, read])).not.toContain('SECRET-VALUE');
    expect(readFileSync(file, 'utf8')).toBe(broken);
  });

  it('reads a missing file as absent and creates it inside a missing directory', () => {
    const file = fileOf('omc-jsonc');
    expect(existsSync(dirname(file))).toBe(false);

    expect(readConfigKey('omc-jsonc', 'a.b')).toEqual({ ok: true, present: false });
    expect(removeConfigKey('omc-jsonc', 'a.b', { present: false }).status).toBe('unchanged');
    expect(existsSync(dirname(file))).toBe(false);

    expect(setConfigKey('omc-jsonc', 'a.b', true, { present: false }).status).toBe('changed');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ a: { b: true } });
  });

  it('refuses when the file does not hold the expected value and writes nothing', () => {
    const file = fileOf('omc-config');
    const original = '{"a": {"b": false}}\n';
    writeFileSync(file, original);

    const result = setConfigKey('omc-config', 'a.b', true, { present: true, value: true });

    expect(result.status).toBe('refused');
    expect(readFileSync(file, 'utf8')).toBe(original);
  });

  it('fails when a parent key is not an object and writes nothing', () => {
    const file = fileOf('omc-config');
    writeFileSync(file, '{"a": 5}\n');

    expect(setConfigKey('omc-config', 'a.b', true, { present: false }).status).toBe('failed');
    expect(readFileSync(file, 'utf8')).toBe('{"a": 5}\n');
  });

  it('removes the last key of a nested object and leaves valid JSON', () => {
    const file = fileOf('omc-config');
    writeFileSync(file, '{\n  "nested": {\n    "only": 1\n  },\n  "keep": true\n}\n');

    expect(removeConfigKey('omc-config', 'nested.only', { present: true, value: 1 }).status).toBe('changed');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ nested: {}, keep: true });
    expect(readConfigKey('omc-config', 'nested.only')).toEqual({ ok: true, present: false });
  });

  it('removes the only key of an object with a trailing comma on the same line, comma included', () => {
    const file = fileOf('omc-jsonc');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '{ "only": true, }\n');

    expect(removeConfigKey('omc-jsonc', 'only', { present: true, value: true }).status).toBe('changed');
    expect(readFileSync(file, 'utf8')).toBe('{  }\n');
  });

  it('removes the only key of an object without a comma and keeps the braces on their lines', () => {
    const file = fileOf('omc-jsonc');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '{\n  "only": true\n}\n');

    expect(removeConfigKey('omc-jsonc', 'only', { present: true, value: true }).status).toBe('changed');
    expect(readFileSync(file, 'utf8')).toBe('{\n}\n');
  });

  it('removes the only key with a trailing comma from a CRLF file and keeps the CRLF line ends', () => {
    const file = fileOf('omc-jsonc');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '{\r\n  "only": true,\r\n}\r\n');

    expect(removeConfigKey('omc-jsonc', 'only', { present: true, value: true }).status).toBe('changed');
    expect(readFileSync(file, 'utf8')).toBe('{\r\n}\r\n');
  });

  it('removes a key that has a trailing comma and leaves valid JSON', () => {
    const file = fileOf('omc-jsonc');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '{\n  "only": true,\n}\n');

    expect(removeConfigKey('omc-jsonc', 'only', { present: true, value: true }).status).toBe('changed');
    expect(readConfigKey('omc-jsonc', 'only')).toEqual({ ok: true, present: false });
    expect(readFileSync(file, 'utf8')).toBe('{\n}\n');

    writeFileSync(file, '{\n  // kept\n  "a": 1,\n  "b": 2,\n}\n');
    expect(removeConfigKey('omc-jsonc', 'b', { present: true, value: 2 }).status).toBe('changed');
    expect(readFileSync(file, 'utf8')).toBe('{\n  // kept\n  "a": 1,\n}\n');
    expect(readConfigKey('omc-jsonc', 'b')).toEqual({ ok: true, present: false });
  });

  it('refuses to set a key that the file repeats, and leaves the file byte for byte', () => {
    const file = fileOf('omc-jsonc');
    mkdirSync(dirname(file), { recursive: true });
    const original = '{\n  "a": 1,\n  "a": 2\n}\n';
    writeFileSync(file, original);

    const result = setConfigKey('omc-jsonc', 'a', 3, { present: true, value: 2 });
    expect(result.status).toBe('failed');
    expect(result.message).toBe('a in omc-jsonc: "a" appears more than once; keep one and try again. Nothing was written');
    expect(readFileSync(file, 'utf8')).toBe(original);
    expect(readConfigKey('omc-jsonc', 'a')).toEqual({ ok: true, present: true, value: 2 });
  });

  it('refuses to remove a key whose parent object the file repeats, and leaves the file byte for byte', () => {
    const file = fileOf('omc-jsonc');
    mkdirSync(dirname(file), { recursive: true });
    const original = '{\n  "nested": {\n    "x": 1\n  },\n  "nested": {\n    "x": 2\n  }\n}\n';
    writeFileSync(file, original);

    const result = removeConfigKey('omc-jsonc', 'nested.x', { present: true, value: 2 });
    expect(result.status).toBe('failed');
    expect(result.message).toBe(
      'nested.x in omc-jsonc: "nested" appears more than once; keep one and try again. Nothing was written',
    );
    expect(readFileSync(file, 'utf8')).toBe(original);
    expect(readConfigKey('omc-jsonc', 'nested.x')).toEqual({ ok: true, present: true, value: 2 });
  });

  it('sets a key that is not repeated, although another key in the object is', () => {
    const file = fileOf('omc-jsonc');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '{\n  "a": 1,\n  "a": 2,\n  "b": 2\n}\n');

    expect(setConfigKey('omc-jsonc', 'b', 3, { present: true, value: 2 }).status).toBe('changed');
    expect(readFileSync(file, 'utf8')).toBe('{\n  "a": 1,\n  "a": 2,\n  "b": 3\n}\n');
    expect(readConfigKey('omc-jsonc', 'b')).toEqual({ ok: true, present: true, value: 3 });
  });

  it('removing a key keeps the comments beside the other keys', () => {
    const file = fileOf('omc-jsonc');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, '{\n  "a": 1, // note\n  "b": 2\n}\n');

    expect(removeConfigKey('omc-jsonc', 'b', { present: true, value: 2 }).status).toBe('changed');
    expect(readFileSync(file, 'utf8')).toBe('{\n  "a": 1 // note\n}\n');

    writeFileSync(file, '{\n  "a": 1, // note\n  "b": 2\n}\n');
    expect(removeConfigKey('omc-jsonc', 'a', { present: true, value: 1 }).status).toBe('changed');
    expect(readFileSync(file, 'utf8')).toContain('// note');
    expect(readConfigKey('omc-jsonc', 'a')).toEqual({ ok: true, present: false });
    expect(readConfigKey('omc-jsonc', 'b')).toEqual({ ok: true, present: true, value: 2 });
  });

  it('writes the global config at the OMC_HOME path', () => {
    const file = fileOf('global');

    expect(setConfigKey('global', 'codeSimplifier.enabled', true, { present: false }).status).toBe('changed');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ codeSimplifier: { enabled: true } });
  });

  it('reports failed and writes nothing while another writer holds the lock', () => {
    const file = fileOf('omc-config');
    const original = '{"keep": 1}\n';
    writeFileSync(file, original);
    const lock = acquireFileLockSync(`${file}.lock`);
    if (lock === null) throw new Error('test could not take the lock');

    try {
      const result = setConfigKey('omc-config', 'a.b', true, { present: false });
      expect(result.status).toBe('failed');
    } finally {
      releaseFileLockSync(lock);
    }
    expect(readFileSync(file, 'utf8')).toBe(original);
  }, 10_000);

  it('keeps both keys of two parallel writes', async () => {
    const CHILD = `
      const { setConfigKey } = await import(process.env.STORE_URL);
      for (let i = 0; i < 25; i++) {
        const r = setConfigKey('omc-config', process.env.PREFIX + '.k' + i, i, { present: false });
        if (r.status !== 'changed') { console.error(r.status, r.message); process.exit(1); }
      }
    `;
    const runWriter = (prefix: string): Promise<number | null> =>
      new Promise((resolvePromise, reject) => {
        const child = spawn(process.execPath, ['--import', TSX_LOADER, '--input-type=module', '--eval', CHILD], {
          env: { ...process.env, STORE_URL: pathToFileURL(STORE_MODULE).href, PREFIX: prefix },
          stdio: 'inherit',
        });
        child.once('error', reject);
        child.once('exit', (code) => resolvePromise(code));
      });

    const codes = await Promise.all([runWriter('left'), runWriter('right')]);

    expect(codes).toEqual([0, 0]);
    const doc = JSON.parse(readFileSync(fileOf('omc-config'), 'utf8')) as Record<string, Record<string, number>>;
    expect(Object.keys(doc.left)).toHaveLength(25);
    expect(Object.keys(doc.right)).toHaveLength(25);
  }, 60_000);
});

describe('panel options on config files', () => {
  const OPTION = 'voice-calls:defaultMode';
  const idle: FeatureAdapter = { read: () => ({ state: 'off' }), apply: async () => ({ ok: false, message: 'not used' }) };

  /** The registry's option for the default mode of the voice calls file: `classic` when it is off, `fast` when it is on. */
  function callsOption(): SettingEntry {
    const setting = REGISTRY.settings.find((candidate) => candidate.name === OPTION);
    if (setting === undefined) throw new Error(`the registry has no option ${OPTION}`);
    return setting;
  }

  /** The panel deps for one setting, with the registry's feature that owns it. */
  function depsFor(setting: SettingEntry): PanelDeps {
    const owner = REGISTRY.features.find((feature) => feature.id === setting.feature);
    if (owner === undefined) throw new Error(`the registry has no feature ${setting.feature}`);
    const registry: Registry = { features: [owner], settings: [setting], internal: [] };
    return {
      registry,
      env: {},
      cwd: root,
      home: root,
      adapters: { browser: idle, 'guard-set': idle, policy: idle, mobile: idle, gui: idle, telemetry: idle, hud: idle, wait: idle },
    };
  }

  function revisionOf(deps: PanelDeps): string {
    const control = loadPanelWith(deps)
      .features.flatMap((feature) => feature.settings)
      .find((setting) => setting.name === OPTION)?.control;
    if (control === undefined) throw new Error(`no option ${OPTION}`);
    return control.revision;
  }

  function stateOf(deps: PanelDeps): string | undefined {
    return loadPanelWith(deps)
      .features.flatMap((feature) => feature.settings)
      .find((setting) => setting.name === OPTION)?.control?.state;
  }

  function writeCalls(text: string): string {
    mkdirSync(join(claudeDir, '.omc', 'voice'), { recursive: true });
    const file = fileOf('voice-calls');
    writeFileSync(file, text);
    return file;
  }

  it('writes a text value and keeps the other keys of calls.json', async () => {
    const file = writeCalls(JSON.stringify({ provider: 'twilio', from: '+48500000000', defaultMode: 'classic' }, null, 2));
    const deps = depsFor(callsOption());

    const [result] = await applyChangesWith(deps, [{ target: { option: OPTION }, to: 'on', expected: revisionOf(deps) }]);

    expect(result.status).toBe('changed');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ provider: 'twilio', from: '+48500000000', defaultMode: 'fast' });
  });

  it('turning off writes the off value and keeps the other keys', async () => {
    const file = writeCalls(JSON.stringify({ provider: 'twilio', defaultMode: 'fast' }));
    const deps = depsFor(callsOption());
    expect(stateOf(deps)).toBe('on');

    const [result] = await applyChangesWith(deps, [{ target: { option: OPTION }, to: 'off', expected: revisionOf(deps) }]);

    expect(result.status).toBe('changed');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ provider: 'twilio', defaultMode: 'classic' });
  });

  it('a turn off does not create a missing calls file, and a turn on creates it private', async () => {
    const file = fileOf('voice-calls');
    const deps = depsFor(callsOption());
    expect(stateOf(deps)).toBe('off');

    const [off] = await applyChangesWith(deps, [{ target: { option: OPTION }, to: 'off', expected: revisionOf(deps) }]);
    expect(off.status).toBe('unchanged');
    expect(existsSync(file)).toBe(false);

    const [on] = await applyChangesWith(deps, [{ target: { option: OPTION }, to: 'on', expected: revisionOf(deps) }]);
    expect(on.status).toBe('changed');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ defaultMode: 'fast' });
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('reports a custom text value and does not overwrite it without force', async () => {
    const original = JSON.stringify({ defaultMode: 'realtime', provider: 'mock' });
    const file = writeCalls(original);
    const deps = depsFor(callsOption());
    expect(stateOf(deps)).toBe('custom');

    const [refused] = await applyChangesWith(deps, [{ target: { option: OPTION }, to: 'on', expected: revisionOf(deps) }]);
    expect(refused.status).toBe('refused');
    expect(readFileSync(file, 'utf8')).toBe(original);

    const [forced] = await applyChangesWith(deps, [{ target: { option: OPTION }, to: 'on', expected: revisionOf(deps), force: true }]);
    expect(forced.status).toBe('changed');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ defaultMode: 'fast', provider: 'mock' });
  });

  it('refuses a broken calls file as the other files are, without quoting it', async () => {
    const broken = '{"defaultMode": "SECRET-TEXT",';
    const file = writeCalls(broken);
    const deps = depsFor(callsOption());

    const [result] = await applyChangesWith(deps, [{ target: { option: OPTION }, to: 'on', expected: revisionOf(deps), force: true }]);

    expect(result.status).toBe('refused');
    expect(JSON.stringify(result)).not.toContain('SECRET-TEXT');
    expect(readFileSync(file, 'utf8')).toBe(broken);
    expect(setConfigKey('voice-calls', 'defaultMode', 'fast', { present: false }).status).toBe('failed');
  });

  it('a boolean option of a config file still creates its file when it is turned off', async () => {
    const file = fileOf('omc-jsonc');
    const deps = depsFor({
      kind: 'option',
      name: 'omc-jsonc:voiceTest.enabled',
      feature: 'voice-call',
      title: 'Voice test',
      summary: 'A boolean option.',
      switch: { kind: 'config', file: 'omc-jsonc', path: 'voiceTest.enabled', on: true, off: false },
      whenUnset: { state: 'on' },
      effects: [],
    });
    const name = 'omc-jsonc:voiceTest.enabled';
    const revision = loadPanelWith(deps)
      .features.flatMap((feature) => feature.settings)
      .find((setting) => setting.name === name)?.control?.revision;

    const [result] = await applyChangesWith(deps, [{ target: { option: name }, to: 'off', expected: revision ?? '' }]);

    expect(result.status).toBe('changed');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ voiceTest: { enabled: false } });
  });
});
