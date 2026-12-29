// Makes the better-sqlite3 native module of the plugin load in the Node that runs Claude Code, and prints one status line.
// Claude Code installs the plugin's dependencies with the lockfile it finds first (bun.lock here), without falling back to
// npm when Bun is missing, and it never runs build scripts. So a user without Bun can have no node_modules at all; a plugin
// copy in the plugin cache gets them from npm here. Always exits 0: setup goes on, and the line says how to fix it.

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getClaudeConfigDir } from './lib/config-dir.mjs';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

const PACKAGE = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const MODULE_DIR = join(PACKAGE, 'node_modules', 'better-sqlite3');
const BINARY = join(MODULE_DIR, 'build', 'Release', 'better_sqlite3.node');
// The message is printed alone, so that the last line of stderr is the error and not Node's stack trace.
const PROBE = "try { new (require('better-sqlite3'))(':memory:').close(); } catch (error) { console.error(error.message); process.exit(1); }";
const NPM_CI = ['ci', '--omit=dev', '--ignore-scripts=false', '--no-audit', '--no-fund'];
const NPM_REBUILD = ['rebuild', 'better-sqlite3', '--ignore-scripts=false'];
const NPM_TIMEOUT_MS = 240_000;

function probe() {
  return spawnSync(process.execPath, ['-e', PROBE], {
    cwd: PACKAGE,
    timeout: 20_000,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
    encoding: 'utf8',
  });
}

function npm(args) {
  const options = {
    cwd: PACKAGE,
    timeout: NPM_TIMEOUT_MS,
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  };
  // The arguments are fixed strings, so the Windows shell sees fixed text.
  return process.platform === 'win32'
    ? spawnSync(`npm ${args.join(' ')}`, { ...options, shell: true })
    : spawnSync('npm', args, options);
}

// The last line of stderr; npm not in PATH leaves stderr empty and sets result.error instead.
function failureDetail(result) {
  const lines = (result.stderr ?? '').trim().split('\n');
  return lines[lines.length - 1].trim() || result.error?.message || `exit code ${result.status}`;
}

// Only a plugin copy that Claude Code placed in its cache gets npm. A developer checkout is never changed.
function isPluginCopy() {
  if (existsSync(join(PACKAGE, '.git')) || existsSync(join(PACKAGE, 'node_modules'))) return false;
  if (!existsSync(join(PACKAGE, 'package-lock.json'))) return false;
  try {
    const cache = realpathSync(join(getClaudeConfigDir(), 'plugins', 'cache'));
    const inside = relative(cache, realpathSync(PACKAGE));
    return inside !== '' && !isAbsolute(inside) && inside.split(sep)[0] !== '..';
  } catch {
    return false;
  }
}

function installDependencies() {
  // node_modules did not exist before this call, so removing it on failure removes only what npm created here.
  npm(NPM_CI);
  if (probe().status === 0) {
    console.log('better-sqlite3: built');
    return;
  }
  rmSync(join(PACKAGE, 'node_modules'), { recursive: true, force: true });
  console.log(`better-sqlite3: package missing in ${PACKAGE}. Run "npm ci --omit=dev" in that directory, or install Bun and update the plugin`);
}

function rebuild() {
  // The rebuild can delete a binary that works for another Node version, so keep a copy and put it back on failure.
  const backupDir = mkdtempSync(join(tmpdir(), 'omc-better-sqlite3-'));
  const backup = join(backupDir, 'better_sqlite3.node');
  const hadBinary = existsSync(BINARY);
  try {
    if (hadBinary) copyFileSync(BINARY, backup);
    const rebuilt = npm(NPM_REBUILD);
    const check = probe();
    if (check.status === 0) {
      console.log('better-sqlite3: built');
      return;
    }
    if (hadBinary) {
      mkdirSync(dirname(BINARY), { recursive: true });
      copyFileSync(backup, BINARY);
    }
    const reason = failureDetail(rebuilt.status === 0 ? check : rebuilt);
    console.log(`better-sqlite3: not built (${reason}). Setup continues. To retry, run "npm rebuild better-sqlite3 --ignore-scripts=false" in "${PACKAGE}"`);
  } finally {
    rmSync(backupDir, { recursive: true, force: true });
  }
}

function main() {
  hardenWindowsExeSearch();
  if (probe().status === 0) {
    console.log('better-sqlite3: ready');
    return;
  }
  if (existsSync(join(MODULE_DIR, 'package.json'))) {
    rebuild();
    return;
  }
  if (isPluginCopy()) {
    installDependencies();
    return;
  }
  console.log(`better-sqlite3: package missing in ${PACKAGE}; reinstall or update the plugin`);
}

try {
  main();
} catch (error) {
  console.log(`better-sqlite3: not built (${error instanceof Error ? error.message : String(error)}). Setup continues.`);
}
