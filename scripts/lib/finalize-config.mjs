// Project configuration of the finalize gate: the `finalize` section of `.claude/omc.jsonc`. The Stop hook, the CLI and the
// ultragoal gate all read it through readProjectFinalizeSection, so they agree on the same section. Plain JavaScript so the
// standalone hook can import it.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { commandProblems, gitTop } from './finalize-receipts.mjs';
import { stripLeadingUtf8Bom } from './utf8-bom.mjs';

const FINALIZE_KEYS = ['commands', 'requirePr', 'requireReview'];
// Control characters (C0, DEL and C1) are removed from the messages about the config: a key or a fragment of the file can carry
// an escape sequence, and the message reaches the terminal and the hook output as it is.
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/g;

/** The text without control characters, for a message about the config. */
export function stripControlChars(text) {
  return String(text).replace(CONTROL_CHARS_RE, '');
}

// Comments are removed first, string-aware. The trailing-comma pass then runs on comment-free text, so a comma inside a
// string literal (grep -E 'foo{1,}', echo [a,]) is never touched.
function stripComments(text) {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      out += ch;
      if (ch === '\\') out += text[++i] ?? '';
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') { inString = true; out += ch; continue; }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 1;
      continue;
    }
    out += ch;
  }
  return out;
}

/** Removes // and block comments and trailing commas outside strings. */
export function stripJsonc(text) {
  const noComments = stripComments(text);
  const closing = /\s*[}\]]/y;
  let out = '';
  let inString = false;
  for (let i = 0; i < noComments.length; i++) {
    const ch = noComments[i];
    if (inString) {
      out += ch;
      if (ch === '\\') out += noComments[++i] ?? '';
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    if (ch === ',') {
      closing.lastIndex = i + 1;
      if (closing.test(noComments)) continue;
    }
    out += ch;
  }
  return out;
}

/** The project directory of the finalize gate: the git top-level of cwd, or cwd itself outside a repository. */
export function projectRoot(cwd) {
  return gitTop(cwd) ?? resolve(cwd);
}

export function projectConfigPath(cwd) {
  return join(projectRoot(cwd), '.claude', 'omc.jsonc');
}

/**
 * The parsed project config object, or {} when the file is missing. A file that cannot be parsed, or whose top level is not an
 * object, throws with its path: a broken config must not read as no config.
 */
export function readProjectConfigObject(cwd) {
  const path = projectConfigPath(cwd);
  if (!existsSync(path)) return {};
  let config;
  try {
    config = JSON.parse(stripJsonc(stripLeadingUtf8Bom(readFileSync(path, 'utf8'))));
  } catch (error) {
    throw new Error(stripControlChars(`${path} cannot be read: ${error instanceof Error ? error.message : String(error)}`));
  }
  if (config === null || typeof config !== 'object' || Array.isArray(config)) throw new Error(`${path} cannot be read: the top level must be an object`);
  return config;
}

/**
 * The `finalize` section of the project config, or null when there is none. A malformed config or section throws (see
 * readProjectConfigObject): callers report it, they do not treat it as no section.
 */
export function readProjectFinalizeSection(cwd) {
  const section = readProjectConfigObject(cwd).finalize;
  if (section === undefined || section === null) return null;
  const problems = finalizeSectionProblems(section);
  if (problems.length > 0) throw new Error(`${projectConfigPath(cwd)} cannot be read: ${problems.join('; ')}`);
  return section;
}

/**
 * The problems of a `finalize` section, one sentence each; empty when the section is valid. Commands are checked by the rules of
 * the runner (commandProblems); an absent `commands` reads as no commands. An unknown key is a problem: a misspelt flag would otherwise be ignored by the gate.
 */
export function finalizeSectionProblems(section) {
  if (section === null || typeof section !== 'object' || Array.isArray(section)) return ['the finalize section must be an object'];
  const problems = Object.keys(section).filter((key) => !FINALIZE_KEYS.includes(key)).map((key) => `finalize has an unknown key ${key}`);
  if (section.commands !== undefined) {
    if (Array.isArray(section.commands)) problems.push(...commandProblems(section.commands).map((problem) => problem.reason));
    else problems.push('finalize.commands must be an array');
  }
  for (const key of ['requirePr', 'requireReview']) {
    if (section[key] !== undefined && typeof section[key] !== 'boolean') problems.push(`finalize.${key} must be a boolean`);
  }
  return problems.map(stripControlChars);
}

/**
 * Writes the `finalize` section into `.claude/omc.jsonc`. It never replaces an existing section.
 * The file is rewritten as plain JSON, so its comments are not kept.
 */
export function writeFinalizeSection(cwd, section) {
  const config = readProjectConfigObject(cwd);
  if (config.finalize !== undefined) {
    throw new Error(`${projectConfigPath(cwd)} already has a finalize section; edit or remove it before running init again.`);
  }
  config.finalize = section;
  const path = projectConfigPath(cwd);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(config, null, 2)}\n`);
}

const PROPOSED = [
  ['test', 'unit', 'unit'],
  ['lint', 'lint', 'types-lint'],
  ['typecheck', 'typecheck', 'types-lint'],
  ['build', 'build', undefined],
];

/** Proposed finalize commands from the scripts of a package.json object. Nothing is written here. */
export function proposeFinalizeCommands(packageJson) {
  const scripts = packageJson?.scripts ?? {};
  const proposal = [];
  for (const [script, name, lane] of PROPOSED) {
    if (typeof scripts[script] !== 'string') continue;
    const entry = { name, run: `npm run ${script}` };
    if (lane !== undefined) entry.lane = lane;
    proposal.push(entry);
  }
  return proposal;
}
