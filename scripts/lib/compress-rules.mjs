/**
 * Rules file of the tool-result compression (OMC_COMPRESS_OUTPUT, scripts/post-tool-verifier.mjs). A rule matches a tool and,
 * for Bash, a command regex. Its chain of methods cuts the masked result before the command filters and the generic
 * compressor. Two files hold rules: the user file and the project file, read in that order, and the first matching rule
 * wins. The project file takes effect only after `omc compress trust` has stored its sha256 in the trust file, so a
 * repository cannot hide results from the model by its own file.
 *
 * The file is JSON: `{"rules": [{"match": {"tool": "Bash", "command": "^make "}, "chain": ["ansi", {"cap": {"head": 5, "tail": 5}}]}]}`.
 * A rule with `"passthrough": true` and no chain keeps its result unchanged and stops the later rules.
 * Methods are the entries of METHODS; a method takes no argument (a string in the chain) or one argument (a one-key object).
 * The compiler and the matcher are in compress-rules-compile.mjs (no Node imports, the Jev hook uses them too).
 *
 * The idea of the method chain comes from the documentation of rtk (Apache-2.0); no code or text is copied from it.
 */

import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';

import { withStateFileLockAtPathSync } from './atomic-write.mjs';
import { parseRulesText } from './compress-rules-compile.mjs';
import { readRegularFile, writeRegularFile } from './regular-file.mjs';
import { safeSegment } from './tool-output-compress.mjs';

export { applyCompressRules, findCompressRule, METHODS, parseRulesText } from './compress-rules-compile.mjs';

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const hashText = (text) => createHash('sha256').update(text, 'utf8').digest('hex');

/** Reads and checks one rules file. Throws when it is missing, is not a regular file or does not check. */
export function readRulesFile(file, source) {
  return parseRulesText(readRegularFile(file), { source, file });
}

// The project directory of a call: the nearest directory upward from `start` that has an `.omc` or `.git` entry, or `start`
// itself when none has one. The hook and `omc compress` both call it, so a call from a subdirectory finds the root's file.
function projectRootOf(start) {
  const from = resolve(start);
  for (let dir = from; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.omc')) || existsSync(join(dir, '.git'))) return dir;
    if (dirname(dir) === dir) return from;
  }
}

/** The three files of a project: the user rules, the project rules and the trust file. */
export function ruleFilePaths({ projectDir = process.cwd(), home = homedir() } = {}) {
  const configDir = process.platform === 'win32'
    ? process.env.APPDATA || join(home, 'AppData', 'Roaming')
    : process.env.XDG_CONFIG_HOME || join(home, '.config');
  return {
    user: join(configDir, 'claude-omc', 'compress-rules.json'),
    project: join(projectRootOf(projectDir), '.omc', 'compress-rules.json'),
    trust: join(home, '.omc', 'state', 'compress-trust.json'),
  };
}

function readTrustDocument(file) {
  if (!existsSync(file)) return { trusted: [] };
  const document = JSON.parse(readRegularFile(file));
  if (!isPlainObject(document) || !Array.isArray(document.trusted)) throw new Error(`${file}: not a trust file`);
  return document;
}

/**
 * Stores the sha256 of the project rules file in the trust file, under a lock. The file is checked first: an invalid file is
 * not trusted. Returns `{ sha256, path }`. Throws when the file is missing or does not check, or when the trust file is corrupt.
 */
export function trustRuleFile(projectFile, trustFile, now = new Date()) {
  const text = readRegularFile(projectFile);
  parseRulesText(text, { source: 'project', file: projectFile });
  const sha256 = hashText(text);
  mkdirSync(dirname(trustFile), { recursive: true, mode: 0o700 });
  const { acquired } = withStateFileLockAtPathSync(`${trustFile}.lock`, () => {
    const trusted = readTrustDocument(trustFile).trusted.filter((entry) => entry?.sha256 !== sha256);
    trusted.push({ sha256, path: projectFile, trustedAt: now.toISOString() });
    writeRegularFile(trustFile, `${JSON.stringify({ trusted }, null, 2)}\n`, 0o600);
  }, true);
  if (!acquired) throw new Error(`${trustFile}: the trust file is locked or its lock could not be released`);
  return { sha256, path: projectFile };
}

// The sha256 values of the trust file. A missing or corrupt trust file trusts nothing.
function trustedHashes(file) {
  try {
    return new Set(readTrustDocument(file).trusted.map((entry) => entry?.sha256));
  } catch {
    return new Set();
  }
}

/**
 * The rules in force: the user rules, then the project rules when the project file is trusted. `notices` are lines for the
 * model (once per session, see claimCompressNotice): an untrusted or invalid file is skipped and named, the rest still applies.
 */
export function loadCompressRules(paths) {
  const rules = [];
  const notices = [];
  const collect = (label, load) => {
    try {
      rules.push(...load());
    } catch (error) {
      notices.push(`[omc-compress] ${label} rules not applied: ${error.message}`);
    }
  };
  if (existsSync(paths.user)) collect('user', () => readRulesFile(paths.user, 'user'));
  if (existsSync(paths.project)) {
    collect('project', () => {
      const text = readRegularFile(paths.project);
      if (!trustedHashes(paths.trust).has(hashText(text))) {
        notices.push('[omc-compress] project rules not applied: not trusted (run omc compress trust)');
        return [];
      }
      return parseRulesText(text, { source: 'project', file: paths.project });
    });
  }
  return { rules, notices };
}

/**
 * Claims the once-per-session notice of the rules. Returns true for the first call of a session and false after it, so the
 * line reaches the model once per session.
 */
export function claimCompressNotice(stateRoot, session) {
  const dir = join(stateRoot, 'state', 'compress');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    closeSync(openSync(join(dir, `${safeSegment(session)}.rules-notice`), 'wx', 0o600));
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  }
}
