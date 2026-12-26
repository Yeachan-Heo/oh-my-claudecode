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
import type { ConfigFile } from '../types.js';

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
