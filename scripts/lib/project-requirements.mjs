// The `requires` section of the project config (.claude/omc.jsonc): the names of the variables and programs the project needs.
// The project directory is found without git: the nearest directory from cwd upward that holds a .git entry, else cwd.
// It never throws, and it never returns the content of a file: a problem is reported by position only.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { stripJsonc } from './finalize-config.mjs';
import { missingBin, missingEnv, requirementProblems } from './requirement-names.mjs';
import { stripLeadingUtf8Bom } from './utf8-bom.mjs';

function projectDirectory(cwd) {
  const start = resolve(cwd);
  let dir = start;
  for (;;) {
    if (existsSync(join(dir, '.git'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return start;
    dir = parent;
  }
}

function unique(names) {
  return [...new Set(names ?? [])];
}

/** The requirements declared by the project at or above cwd. See project-requirements.d.mts for the four states. */
export function readProjectRequirements(cwd) {
  let path = '';
  try {
    path = join(projectDirectory(cwd), '.claude', 'omc.jsonc');
    if (!existsSync(path)) return { state: 'none' };
    const config = JSON.parse(stripJsonc(stripLeadingUtf8Bom(readFileSync(path, 'utf8'))));
    if (config === null || typeof config !== 'object' || Array.isArray(config)) return { state: 'unreadable', path };
    const section = config.requires;
    if (section === undefined) return { state: 'none' };
    const problems = requirementProblems(section);
    if (problems.length > 0) return { state: 'invalid', path, problems };
    return { state: 'ok', path, env: unique(section.env), bin: unique(section.bin) };
  } catch {
    return { state: 'unreadable', path };
  }
}

const NOTICE_WINDOW_MS = 10 * 60 * 1000;

function noticeHash(text) {
  return createHash('sha256').update(text).digest('hex');
}

/** The notice about the requires section: the names that are unset or not on PATH, or what is wrong with the file. Empty when nothing is missing. Names only, never a value. */
export function projectRequirementsNotice(cwd, env, platform) {
  const requirements = readProjectRequirements(cwd);
  if (requirements.state === 'unreadable') {
    return `${requirements.path} is not a valid JSON object, so its requires list was not checked. Correct the file.`;
  }
  if (requirements.state === 'invalid') {
    return `${requirements.path}: ${requirements.problems.join('; ')}. Correct the requires section.`;
  }
  if (requirements.state !== 'ok') return '';
  const missing = [
    ...missingEnv(requirements.env, env).map((name) => `variable ${name}`),
    ...missingBin(requirements.bin, env, platform).map((name) => `program ${name}`),
  ];
  if (missing.length === 0) return '';
  return `This project needs things that are missing here: ${missing.join(', ')}. Set or install them, then start again (list: requires in .claude/omc.jsonc).`;
}

/** Records that `text` was shown at `path` at time `now` (ms). A write error is ignored: the notice is then shown again. */
export function recordNotice(path, text, now) {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ hash: noticeHash(text), at: now }), { mode: 0o600 });
  } catch {
    // Ignored on purpose: a notice that is not recorded is shown again.
  }
}

/** True when `text` was recorded at `path` within the last 10 minutes before `now` (ms). */
export function noticeShown(path, text, now) {
  try {
    const record = JSON.parse(readFileSync(path, 'utf8'));
    const age = now - record.at;
    return record.hash === noticeHash(text) && age >= 0 && age < NOTICE_WINDOW_MS;
  } catch {
    return false;
  }
}
