// The `requires` section of the project config (.claude/omc.jsonc): the names of the variables and programs the project needs.
// The project directory is found without git: the nearest directory from cwd upward that holds a .git entry, else cwd.
// It never throws, and it never returns the content of a file: a problem is reported by position only.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { stripJsonc } from './finalize-config.mjs';
import { requirementProblems } from './requirement-names.mjs';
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
