// Project configuration of the finalize gate: the `finalize` section of `.claude/omc.jsonc`.
// Plain JavaScript so the Stop hook and the TypeScript CLI share one reader.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/** Removes // and block comments and trailing commas outside strings. */
export function stripJsonc(text) {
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
  return out.replace(/,(\s*[}\]])/g, '$1');
}

export function projectConfigPath(cwd) {
  return join(cwd, '.claude', 'omc.jsonc');
}

/** The parsed project config object, or {} when the file is missing. A malformed file throws. */
export function readProjectConfigObject(cwd) {
  const path = projectConfigPath(cwd);
  if (!existsSync(path)) return {};
  return JSON.parse(stripJsonc(readFileSync(path, 'utf8')));
}

/** The `finalize` section of the project config, or null when there is none. */
export function readProjectFinalizeSection(cwd) {
  return readProjectConfigObject(cwd).finalize ?? null;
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
