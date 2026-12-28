/**
 * scripts/rebuild-better-sqlite3.mjs: the status line and the npm calls for each state of the plugin directory. Each case
 * copies the script into a temporary plugin-like directory, with a fake module that loads only when `ok` exists beside it,
 * and a fake npm first in PATH that records its arguments. The cases with a fake npm run on POSIX only (the fake is a shell script).
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT_FILES = [
  'scripts/rebuild-better-sqlite3.mjs',
  'scripts/lib/config-dir.mjs',
  'scripts/lib/windows-search.mjs',
];
const NPM_CI_ARGS = 'ci --omit=dev --ignore-scripts=false --no-audit --no-fund';
const NPM_REBUILD_ARGS = 'rebuild better-sqlite3 --ignore-scripts=false';
const MARKET = 'omc-test-market';
const VERSION = '0.0.0-test';
const posix = process.platform === 'win32' ? it.skip : it;

const MODULE_FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'better-sqlite3', version: '0.0.0-test', main: 'index.js' }),
  'index.js': [
    "const { existsSync } = require('node:fs');",
    "const { join } = require('node:path');",
    "if (!existsSync(join(__dirname, 'ok'))) throw new Error('fake binding is not built');",
    'module.exports = class Database { close() {} };',
    '',
  ].join('\n'),
};

// Runs in the package directory. `build` makes the module load, `fail` leaves a partial module and removes the build directory
// the way node-gyp does before it compiles, then exits 1; any other mode does nothing.
const FAKE_NPM = `#!/bin/sh
echo "$*" >> "$FAKE_NPM_LOG"
case "$FAKE_NPM_MODE" in
  build)
    mkdir -p node_modules/better-sqlite3
    cp -R "$FAKE_NPM_SOURCE/." node_modules/better-sqlite3/
    touch node_modules/better-sqlite3/ok
    ;;
  fail)
    rm -rf node_modules/better-sqlite3/build
    mkdir -p node_modules/better-sqlite3
    echo partial > node_modules/better-sqlite3/index.js
    echo 'first line of the failure' >&2
    echo 'npm ERR! fake failure' >&2
    exit 1
    ;;
esac
exit 0
`;

interface Layout {
  // The package directory lies in <config dir>/plugins/cache, as a plugin copy does.
  cache: boolean;
  lock?: boolean;
  git?: boolean;
  modules: 'none' | 'no-module' | 'broken' | 'working';
  // The binary of a broken module, with contents that show whether it was put back.
  binary?: boolean;
}

interface Case {
  pkg: string;
  root: string;
  configDir: string;
  binDir: string;
  npmLog: string;
  source: string;
}

let base: string;

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), 'omc-rebuild-sqlite-'));
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

function writeModule(dir: string): void {
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(MODULE_FILES)) writeFileSync(join(dir, name), text);
}

function makeCase(name: string, layout: Layout): Case {
  const root = join(base, name);
  const configDir = join(root, 'config');
  const pkg = layout.cache
    ? join(configDir, 'plugins', 'cache', MARKET, 'oh-my-claudecode', VERSION)
    : join(root, 'checkout');
  for (const file of SCRIPT_FILES) {
    mkdirSync(dirname(join(pkg, file)), { recursive: true });
    copyFileSync(join(REPO, file), join(pkg, file));
  }
  if (layout.lock !== false) writeFileSync(join(pkg, 'package-lock.json'), '{}\n');
  if (layout.git) mkdirSync(join(pkg, '.git'), { recursive: true });

  const source = join(root, 'module-source');
  writeModule(source);
  const moduleDir = join(pkg, 'node_modules', 'better-sqlite3');
  if (layout.modules === 'no-module') mkdirSync(join(pkg, 'node_modules', 'other-package'), { recursive: true });
  if (layout.modules === 'broken' || layout.modules === 'working') writeModule(moduleDir);
  if (layout.modules === 'working') writeFileSync(join(moduleDir, 'ok'), '');
  if (layout.binary) {
    const binary = join(moduleDir, 'build', 'Release', 'better_sqlite3.node');
    mkdirSync(dirname(binary), { recursive: true });
    writeFileSync(binary, 'previous binary');
  }

  const binDir = join(root, 'bin');
  mkdirSync(binDir, { recursive: true });
  const npmPath = join(binDir, 'npm');
  writeFileSync(npmPath, FAKE_NPM);
  chmodSync(npmPath, 0o755);

  return { pkg, root, configDir, binDir, npmLog: join(root, 'npm.log'), source };
}

function runScript(c: Case, npmMode: 'build' | 'fail' | 'noop' = 'noop') {
  const result = spawnSync(process.execPath, [join(c.pkg, 'scripts', 'rebuild-better-sqlite3.mjs')], {
    cwd: c.root,
    encoding: 'utf8',
    timeout: 120_000,
    env: {
      ...process.env,
      CLAUDE_CONFIG_DIR: c.configDir,
      PATH: `${c.binDir}${delimiter}${process.env.PATH ?? ''}`,
      FAKE_NPM_MODE: npmMode,
      FAKE_NPM_LOG: c.npmLog,
      FAKE_NPM_SOURCE: c.source,
    },
  });
  const npmCalls = existsSync(c.npmLog) ? readFileSync(c.npmLog, 'utf8').trim().split('\n') : [];
  return {
    status: result.status,
    stdout: result.stdout.trim(),
    npmCalls,
    // The script reports the real path of its directory.
    pkgReal: realpathSync(c.pkg),
  };
}

describe('rebuild-better-sqlite3 script', () => {
  it('prints ready when the module already loads', () => {
    const run = runScript(makeCase('ready', { cache: false, modules: 'working' }));
    expect(run.stdout).toBe('better-sqlite3: ready');
    expect(run.npmCalls).toEqual([]);
    expect(run.status).toBe(0);
  });

  posix('rebuilds a broken module with npm rebuild and prints built', () => {
    const run = runScript(makeCase('rebuild-built', { cache: false, modules: 'broken' }), 'build');
    expect(run.stdout).toBe('better-sqlite3: built');
    expect(run.npmCalls).toEqual([NPM_REBUILD_ARGS]);
    expect(run.status).toBe(0);
  });

  posix('prints not built with the last stderr line, and puts the previous binary back', () => {
    const c = makeCase('rebuild-fail', { cache: false, modules: 'broken', binary: true });
    const run = runScript(c, 'fail');
    expect(run.stdout).toBe(
      `better-sqlite3: not built (npm ERR! fake failure). Setup continues. To retry, run "npm rebuild better-sqlite3 --ignore-scripts=false" in "${run.pkgReal}"`,
    );
    expect(run.npmCalls).toEqual([NPM_REBUILD_ARGS]);
    expect(run.status).toBe(0);
    expect(
      readFileSync(join(c.pkg, 'node_modules', 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node'), 'utf8'),
    ).toBe('previous binary');
  });

  posix('prints not built when npm exits 0 and the module still does not load', () => {
    const run = runScript(makeCase('rebuild-noop', { cache: false, modules: 'broken' }), 'noop');
    expect(run.stdout).toBe(
      `better-sqlite3: not built (fake binding is not built). Setup continues. To retry, run "npm rebuild better-sqlite3 --ignore-scripts=false" in "${run.pkgReal}"`,
    );
    expect(run.npmCalls).toEqual([NPM_REBUILD_ARGS]);
    expect(run.status).toBe(0);
  });

  posix('starts no npm when node_modules has no better-sqlite3', () => {
    const run = runScript(makeCase('no-module', { cache: true, modules: 'no-module' }), 'build');
    expect(run.stdout).toBe(`better-sqlite3: package missing in ${run.pkgReal}; reinstall or update the plugin`);
    expect(run.npmCalls).toEqual([]);
    expect(run.status).toBe(0);
  });

  posix('starts no npm in a developer checkout, which has .git', () => {
    const c = makeCase('git-checkout', { cache: true, git: true, modules: 'none' });
    const run = runScript(c, 'build');
    expect(run.stdout).toBe(`better-sqlite3: package missing in ${run.pkgReal}; reinstall or update the plugin`);
    expect(run.npmCalls).toEqual([]);
    expect(existsSync(join(c.pkg, 'node_modules'))).toBe(false);
    expect(run.status).toBe(0);
  });

  posix('starts no npm outside the plugin cache', () => {
    const run = runScript(makeCase('outside-cache', { cache: false, modules: 'none' }), 'build');
    expect(run.stdout).toBe(`better-sqlite3: package missing in ${run.pkgReal}; reinstall or update the plugin`);
    expect(run.npmCalls).toEqual([]);
    expect(run.status).toBe(0);
  });

  posix('starts no npm in a plugin copy without package-lock.json', () => {
    const run = runScript(makeCase('no-lock', { cache: true, lock: false, modules: 'none' }), 'build');
    expect(run.stdout).toBe(`better-sqlite3: package missing in ${run.pkgReal}; reinstall or update the plugin`);
    expect(run.npmCalls).toEqual([]);
    expect(run.status).toBe(0);
  });

  posix('runs npm ci in a plugin copy with no node_modules and prints built', () => {
    const c = makeCase('ci-built', { cache: true, modules: 'none' });
    const run = runScript(c, 'build');
    expect(run.stdout).toBe('better-sqlite3: built');
    expect(run.npmCalls).toEqual([NPM_CI_ARGS]);
    expect(existsSync(join(c.pkg, 'node_modules', 'better-sqlite3', 'ok'))).toBe(true);
    expect(run.status).toBe(0);
  });

  posix('removes the node_modules it created when npm ci fails', () => {
    const c = makeCase('ci-fail', { cache: true, modules: 'none' });
    const run = runScript(c, 'fail');
    expect(run.stdout).toBe(
      `better-sqlite3: package missing in ${run.pkgReal}. Run "npm ci --omit=dev" in that directory, or install Bun and update the plugin`,
    );
    expect(run.npmCalls).toEqual([NPM_CI_ARGS]);
    expect(existsSync(join(c.pkg, 'node_modules'))).toBe(false);
    expect(run.status).toBe(0);
  });
});
