/**
 * Names of the variables and programs a project declares in its `requires` section.
 * Source of truth for skills/video-pipeline/scripts/lib/requirement-names.mjs, a copy: keep the two in sync.
 * Imports only node: modules. Never returns a variable value and never runs a program.
 */
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';

export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const BIN_NAME = /^[A-Za-z0-9._+-]+$/;

const KNOWN_KEYS = ['env', 'bin'];
const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';

function isExecutableFile(path, platform) {
  try {
    if (!statSync(path).isFile()) return false;
    if (platform !== 'win32') accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function onPath(name, env, platform) {
  const extensions = platform === 'win32' ? ['', ...(env.PATHEXT ?? DEFAULT_PATHEXT).split(';').filter(Boolean)] : [''];
  for (const dir of (env.PATH ?? '').split(delimiter)) {
    // An empty PATH component means the current directory on POSIX; on Windows it is skipped.
    if (dir === '' && platform === 'win32') continue;
    const base = dir === '' ? '.' : dir;
    for (const extension of extensions) {
      if (isExecutableFile(join(base, name + extension), platform)) return true;
    }
  }
  return false;
}

/** The problems of a `requires` section, one sentence each; empty when the section is valid. Messages give a position, never a value. */
export function requirementProblems(section) {
  if (section === null || typeof section !== 'object' || Array.isArray(section)) return ['requires must be an object'];
  const problems = [];
  if (Object.keys(section).some((key) => !KNOWN_KEYS.includes(key))) problems.push('requires has an unknown key');
  const rules = [
    ['env', ENV_NAME, 'variable name'],
    ['bin', BIN_NAME, 'program name'],
  ];
  for (const [key, pattern, label] of rules) {
    const names = section[key];
    if (names === undefined) continue;
    if (!Array.isArray(names)) {
      problems.push(`requires.${key} must be an array`);
      continue;
    }
    names.forEach((name, index) => {
      if (typeof name !== 'string' || !pattern.test(name)) problems.push(`requires.${key} entry ${index + 1} is not a ${label}`);
    });
  }
  return problems;
}

/** The names that are unset or empty in `env`. */
export function missingEnv(names, env) {
  return names.filter((name) => !env[name]);
}

/** The names that no directory of the PATH in `env` holds as an executable file. Nothing is run. */
export function missingBin(names, env, platform) {
  return names.filter((name) => !onPath(name, env, platform));
}
