import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import Module from 'node:module';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addGlobalNodeModulesToPath,
  globalSearchNote,
  nodeInstallGlobalRoots,
} from '../../scripts/lib/global-node-modules.mjs';

// Module._initPaths reads NODE_PATH at the call; the tests reset it so the search paths of this process are the test's own.
const initPaths = (Module as unknown as { _initPaths(): void })._initPaths;

let tmp: string;
let savedNodePath: string | undefined;
let savedPrefix: string | undefined;

beforeEach(() => {
  tmp = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-global-napi-')));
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

/** The memory file of the test: the real one lives in the grep context state directory of the user. */
function memoryFile(): string {
  return join(tmp, 'state', 'napi-root.json');
}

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

    const added = addGlobalNodeModulesToPath({ resolvable: () => false, candidates: [join(tmp, 'missing'), root], npmRoot, memoryFile: memoryFile() });

    expect(added).toBe(root);
    expect(npmRoot).not.toHaveBeenCalled();
    expect(process.env.NODE_PATH?.split(delimiter)).toContain(root);
    const fromOutside = createRequire(join(tmp, 'outside', 'probe.js'));
    expect(fromOutside('@ast-grep/napi')).toEqual({ stub: 'global' });
  });

  it('changes nothing when @ast-grep/napi already resolves', () => {
    const npmRoot = vi.fn(() => null);
    const added = addGlobalNodeModulesToPath({ resolvable: () => true, candidates: [], npmRoot, memoryFile: memoryFile() });
    expect(added).toBeNull();
    expect(npmRoot).not.toHaveBeenCalled();
    expect(process.env.NODE_PATH).toBeUndefined();
  });

  it('asks npm root -g only as the backup, within the time it is given, and the hook keeps its 1 s by default', () => {
    const root = join(tmp, 'npm-global');
    stubNapi(root);
    const npmRoot = vi.fn(() => root);

    const added = addGlobalNodeModulesToPath({ resolvable: () => false, candidates: [join(tmp, 'missing')], npmRoot, timeoutMs: 700, memoryFile: memoryFile() });

    expect(added).toBe(root);
    expect(npmRoot).toHaveBeenCalledTimes(1);
    expect(npmRoot).toHaveBeenCalledWith(700);
    expect(process.env.NODE_PATH?.split(delimiter)).toContain(root);

    // A memory file that does not exist: the root remembered above must not answer for the default budget.
    const defaults = vi.fn(() => null);
    addGlobalNodeModulesToPath({ resolvable: () => false, candidates: [], npmRoot: defaults, memoryFile: join(tmp, 'none', 'napi-root.json') });
    expect(defaults).toHaveBeenCalledWith(1000);
  });

  it('changes nothing when npm names a root that holds no @ast-grep/napi', () => {
    const empty = join(tmp, 'npm-empty');
    mkdirSync(empty, { recursive: true });
    const added = addGlobalNodeModulesToPath({ resolvable: () => false, candidates: [], npmRoot: () => empty, memoryFile: memoryFile() });
    expect(added).toBeNull();
    expect(process.env.NODE_PATH).toBeUndefined();
  });

  it('says where it looked when npm does not answer in time', () => {
    const prefix = join(tmp, 'prefix', 'lib', 'node_modules');
    const added = addGlobalNodeModulesToPath({ resolvable: () => false, candidates: [prefix], npmRoot: () => null, memoryFile: memoryFile() });
    expect(added).toBeNull();
    expect(globalSearchNote()).toBe(`looked in Node install roots ${prefix}; npm root -g: did not answer within 1000 ms`);
  });

  it('remembers the root that npm named, and uses it without asking npm again', () => {
    const root = join(tmp, 'npm-global');
    stubNapi(root);
    addGlobalNodeModulesToPath({ resolvable: () => false, candidates: [], npmRoot: () => root, memoryFile: memoryFile() });
    expect(JSON.parse(readFileSync(memoryFile(), 'utf8'))).toEqual({ root });

    // A later process: the install prefix holds nothing and npm must not run.
    process.env.NODE_PATH = '';
    const npmRoot = vi.fn(() => {
      throw new Error('npm root -g must not run when the remembered root holds the package');
    });
    expect(addGlobalNodeModulesToPath({ resolvable: () => false, candidates: [], npmRoot, memoryFile: memoryFile() })).toBe(root);
    expect(npmRoot).not.toHaveBeenCalled();
  });

  it('asks npm again when the remembered root no longer holds the package', () => {
    const stale = join(tmp, 'removed');
    const root = join(tmp, 'npm-global');
    stubNapi(root);
    mkdirSync(join(tmp, 'state'), { recursive: true });
    writeFileSync(memoryFile(), JSON.stringify({ root: stale }));

    const npmRoot = vi.fn(() => root);
    expect(addGlobalNodeModulesToPath({ resolvable: () => false, candidates: [], npmRoot, memoryFile: memoryFile() })).toBe(root);
    expect(npmRoot).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFileSync(memoryFile(), 'utf8'))).toEqual({ root });
  });

  it('reads no memory when its state directory is not a directory of its own', () => {
    // The state directory is a file here: nothing is read from it, and the search goes on to npm.
    writeFileSync(join(tmp, 'state'), 'not a directory');
    const npmRoot = vi.fn(() => null);
    expect(addGlobalNodeModulesToPath({ resolvable: () => false, candidates: [], npmRoot, memoryFile: memoryFile() })).toBeNull();
    expect(npmRoot).toHaveBeenCalledTimes(1);
    expect(process.env.NODE_PATH).toBeUndefined();
  });

  it('reads npm root -g from the real npm command under a private prefix, with a 5 s budget passed in', async () => {
    // A fresh module instance: the npm root is cached per module, and the tests above do not ask npm.
    vi.resetModules();
    const prefix = join(tmp, 'prefix');
    const expected = process.platform === 'win32' ? join(prefix, 'node_modules') : join(prefix, 'lib', 'node_modules');
    stubNapi(expected);
    process.env.npm_config_prefix = prefix;
    const fresh = await import('../../scripts/lib/global-node-modules.mjs');

    expect(fresh.npmGlobalRoot(5000, 5000)).toBe(expected);
    expect(fresh.addGlobalNodeModulesToPath({ resolvable: () => false, candidates: [], timeoutMs: 5000, memoryFile: memoryFile() })).toBe(expected);
    expect(process.env.NODE_PATH?.split(delimiter)).toContain(expected);
  }, 20_000);

  it('floors a fractional budget, so npm root -g still answers with the real root', async () => {
    // A fractional timeout makes execSync throw; the root would then be cached as '' for the whole process.
    vi.resetModules();
    const prefix = join(tmp, 'prefix');
    const expected = process.platform === 'win32' ? join(prefix, 'node_modules') : join(prefix, 'lib', 'node_modules');
    stubNapi(expected);
    process.env.npm_config_prefix = prefix;
    const fresh = await import('../../scripts/lib/global-node-modules.mjs');

    expect(fresh.npmGlobalRoot(5000.5, 5000.5)).toBe(expected);
  }, 20_000);
});
