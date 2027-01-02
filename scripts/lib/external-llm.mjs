/* global process */
// The one reader of security.disableExternalLLM for the scripts. Mirrors isExternalLLMDisabled() in src/lib/security-config.ts,
// the setting vision_describe refuses on: OMC_SECURITY=strict, or disableExternalLLM true in the user config
// (claude-omc/config.jsonc) or in a project config (.claude/omc.jsonc). The files are read raw, so only a value the user wrote counts.
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { stripJsoncComments } from './agent-model-config.mjs';
import { readRegularFile } from './regular-file.mjs';

// The root of the git checkout `dir` lies in: the nearest directory at or above it with a `.git` entry (a directory, or a file in a
// linked worktree), or null outside git. It walks up and starts no git process.
function checkoutRootOf(dir) {
  for (let current = resolve(dir); ; current = dirname(current)) {
    if (existsSync(join(current, '.git'))) return current;
    if (dirname(current) === current) return null;
  }
}

// The security section of one config file says disableExternalLLM: true. A file that cannot be read or parsed says nothing, as in
// src/lib/security-config.ts loadSecurityFromConfigFiles.
function hasDisabledExternalLlm(path) {
  if (!existsSync(path)) return false;
  try {
    return JSON.parse(stripJsoncComments(readRegularFile(path, 'utf8')))?.security?.disableExternalLLM === true;
  } catch {
    return false;
  }
}

/**
 * True when external LLM use is off for this environment. `cwd` is a directory whose project config counts, or undefined: a hook
 * passes its payload cwd, and jev/config.ts passes the git top level. The project config is read from CLAUDE_PROJECT_DIR, `cwd` and
 * the process working directory, and from the root of the git checkout each of them lies in: either file that disables external use
 * is enough, so a switch in a checkout's root also covers a session started in one of its subdirectories.
 */
export function externalLlmDisabled(cwd, env = process.env) {
  const dirs = [env.CLAUDE_PROJECT_DIR, cwd, process.cwd()].filter(Boolean);
  const roots = dirs.map(checkoutRootOf).filter(Boolean);
  return externalLlmDisabledIn([...new Set([...dirs, ...roots])], env);
}

/** The same check with the project config read from `projectDirs` only, for a caller whose process serves more than one project. */
export function externalLlmDisabledIn(projectDirs, env = process.env) {
  if (env.OMC_SECURITY === 'strict') return true;
  const configDir = process.platform === 'win32'
    ? env.APPDATA || join(homedir(), 'AppData', 'Roaming')
    : env.XDG_CONFIG_HOME || join(homedir(), '.config');
  const files = [join(configDir, 'claude-omc', 'config.jsonc'), ...projectDirs.map((dir) => join(dir, '.claude', 'omc.jsonc'))];
  return files.some(hasDisabledExternalLlm);
}
