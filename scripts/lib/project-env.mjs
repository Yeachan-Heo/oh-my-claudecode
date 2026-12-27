/* global process */
// A cloned repository controls its .claude/settings.json and .claude/settings.local.json, and Claude Code puts their env
// blocks into the environment of the session. A service address from there must not receive a key that the same file does
// not set.

import { existsSync, realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { readRegularFile } from './regular-file.mjs';

const SETTING_FILES = ['settings.local.json', 'settings.json'];

// The start directory and those above it, up to the root of its work tree; outside a work tree only the directory itself.
function projectDirs(start) {
  const first = resolve(start);
  const dirs = [first];
  for (let dir = first; !existsSync(join(dir, '.git')); ) {
    const parent = dirname(dir);
    if (parent === dir) return [first];
    dir = parent;
    dirs.push(dir);
  }
  return dirs;
}

// The env block of a settings file; empty for a file that is missing, not regular or not JSON.
function envBlock(file) {
  try {
    return JSON.parse(readRegularFile(file).replace(/^\uFEFF/, ''))?.env ?? {};
  } catch {
    return {};
  }
}

// Windows reads variable names without case.
function blockValue(block, name) {
  const entry = Object.entries(block).find(([key]) => (process.platform === 'win32' ? key.toUpperCase() : key) === name);
  return String(entry?.[1] ?? '').trim();
}

// Directories are compared by real path, so that a symbolic link to a directory is that directory.
function realDir(dir) {
  try {
    return realpathSync.native(dir);
  } catch {
    return dir;
  }
}

// The home directory of the account, not of the environment: a project can set HOME or USERPROFILE. Undefined when the
// account cannot be read, so that no directory is skipped.
function accountHome() {
  try {
    const home = userInfo().homedir;
    return home ? realDir(resolve(home)) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Throws when a project settings file sets `urlName` to the address in use and does not itself set `keyName` to the key in
 * use: that key is then not the project's, and the project must not choose where it goes.
 */
export function assertAddressNotFromProject(urlName, keyName, env = process.env, official = []) {
  const url = (env[urlName] ?? '').trim();
  if (url === '') return;
  // The provider's own address: a project that names it does not send the key anywhere new.
  if (official.some((address) => address.replace(/\/+$/, '') === url.replace(/\/+$/, ''))) return;
  const key = (env[keyName] ?? '').trim();
  const home = accountHome();
  for (const start of [env.CLAUDE_PROJECT_DIR, process.cwd()]) {
    if (!start) continue;
    for (const dir of projectDirs(start)) {
      // The .claude directory of the home directory holds the user settings.
      if (realDir(dir) === home) continue;
      for (const name of SETTING_FILES) {
        const file = join(dir, '.claude', name);
        const block = envBlock(file);
        if (blockValue(block, urlName) === url && blockValue(block, keyName) !== key) {
          throw new Error(
            `${urlName} is set by the project settings file ${file}, so ${keyName} is not sent there: remove it from that file and set it in your shell or user settings`,
          );
        }
      }
    }
  }
}
