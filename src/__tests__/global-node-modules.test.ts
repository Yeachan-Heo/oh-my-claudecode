import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import Module from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addGlobalNodeModulesToPath,
  nodeInstallGlobalRoots,
} from '../../scripts/lib/global-node-modules.mjs';

// Module._initPaths reads NODE_PATH at the call; the tests reset it so the search paths of this process are the test's own.
const initPaths = (Module as unknown as { _initPaths(): void })._initPaths;

let tmp: string;
let savedNodePath: string | undefined;
let savedPrefix: string | undefined;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'omc-global-napi-'));
  savedNodePath = process.env.NODE_PATH;
  savedPrefix = process.env.npm_config_prefix;
  delete process.env.NODE_PATH;
});

afterEach(() => {
  if (savedNodePath === undefined) delete process.env.NODE_PATH;
  else process.env.NODE_PATH = savedNodePath;
  if (savedPrefix === undefined) delete process.env.npm_config_prefix;
  else process.env.npm_config_prefix = savedPrefix;
  initPaths();
  rmSync(tmp, { recursive: true, force: true });
});

/** A root that holds @ast-grep/napi the way a global install does: <root>/@ast-grep/napi/package.json. */
function stubNapi(root: string): void {
  const pkg = join(root, '@ast-grep', 'napi');
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@ast-grep/napi', version: '0.0.0-test', main: 'index.js' }));
  writeFileSync(join(pkg, 'index.js'), "module.exports = { stub: 'global' };\n");
}

describe('nodeInstallGlobalRoots', () => {
  it('reads the prefix above the node binary on POSIX, without asking npm', () => {
    const execPath = join(tmp, 'prefix', 'bin', 'node');
    expect(nodeInstallGlobalRoots({ execPath, platform: 'linux', env: {} })).toEqual([join(tmp, 'prefix', 'lib', 'node_modules')]);
  });

  it('reads the node folder and the npm prefix under APPDATA on Windows', () => {
    const execPath = join(tmp, 'node', 'node.exe');
    const appdata = join(tmp, 'appdata');
    expect(nodeInstallGlobalRoots({ execPath, platform: 'win32', env: { APPDATA: appdata } })).toEqual([
      join(tmp, 'node', 'node_modules'),
      join(appdata, 'npm', 'node_modules'),
    ]);
  });
});

describe('addGlobalNodeModulesToPath', () => {
  it('puts the install-prefix root that holds @ast-grep/napi on NODE_PATH, so a CommonJS require from outside the repo resolves it', () => {
    const root = join(tmp, 'global');
    stubNapi(root);
    const npmRoot = vi.fn(() => {
      throw new Error('npm root -g must not run when the install prefix holds the package');
    });

    const added = addGlobalNodeModulesToPath({ resolvable: () => false, candidates: [join(tmp, 'missing'), root], npmRoot });

    expect(added).toBe(root);
    expect(npmRoot).not.toHaveBeenCalled();
    expect(process.env.NODE_PATH?.split(delimiter)).toContain(root);
    const fromOutside = createRequire(join(tmp, 'outside', 'probe.js'));
    expect(fromOutside('@ast-grep/napi')).toEqual({ stub: 'global' });
  });

  it('changes nothing when @ast-grep/napi already resolves', () => {
    const npmRoot = vi.fn(() => null);
    const added = addGlobalNodeModulesToPath({ resolvable: () => true, candidates: [], npmRoot });
    expect(added).toBeNull();
    expect(npmRoot).not.toHaveBeenCalled();
    expect(process.env.NODE_PATH).toBeUndefined();
  });

  it('asks npm root -g only as the backup, within the time it is given', () => {
    const root = join(tmp, 'npm-global');
    stubNapi(root);
    const npmRoot = vi.fn(() => root);

    const added = addGlobalNodeModulesToPath({ resolvable: () => false, candidates: [join(tmp, 'missing')], npmRoot, timeoutMs: 700 });

    expect(added).toBe(root);
    expect(npmRoot).toHaveBeenCalledTimes(1);
    expect(npmRoot).toHaveBeenCalledWith(700);
    expect(process.env.NODE_PATH?.split(delimiter)).toContain(root);
  });

  it('changes nothing when npm names a root that holds no @ast-grep/napi', () => {
    const empty = join(tmp, 'npm-empty');
    mkdirSync(empty, { recursive: true });
    const added = addGlobalNodeModulesToPath({ resolvable: () => false, candidates: [], npmRoot: () => empty });
    expect(added).toBeNull();
    expect(process.env.NODE_PATH).toBeUndefined();
  });

  it('reads npm root -g from the real npm command under a private prefix', async () => {
    // A fresh module instance: the npm root is cached per module, and the tests above do not ask npm.
    vi.resetModules();
    const prefix = join(tmp, 'prefix');
    const expected = process.platform === 'win32' ? join(prefix, 'node_modules') : join(prefix, 'lib', 'node_modules');
    stubNapi(expected);
    process.env.npm_config_prefix = prefix;
    const fresh = await import('../../scripts/lib/global-node-modules.mjs');

    expect(fresh.npmGlobalRoot(5000)).toBe(expected);
    expect(fresh.addGlobalNodeModulesToPath({ resolvable: () => false, candidates: [] })).toBe(expected);
    expect(process.env.NODE_PATH?.split(delimiter)).toContain(expected);
  }, 20_000);
});
