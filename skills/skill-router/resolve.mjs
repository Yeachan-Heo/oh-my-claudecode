import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { skillStateDenialForName } from '../../scripts/lib/skill-state-gates.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const SLUG = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const CATALOG_ENTRY = /^- `([a-z][a-z0-9]*(?:-[a-z0-9]+)*)` — /gm;

function catalogNames(scriptDir = SCRIPT_DIR) {
  const catalog = readFileSync(resolve(scriptDir, 'catalog.md'), 'utf8');
  return new Set([...catalog.matchAll(CATALOG_ENTRY)].map((match) => match[1]));
}

function frontmatterValue(file, key) {
  const source = readFileSync(file, 'utf8');
  const block = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(source)?.[1] ?? '';
  const match = new RegExp(`^${key}:\\s*(?:"([^"]*)"|'([^']*)'|([^\\s#]+))?\\s*$`, 'm').exec(block);
  return match?.[1] ?? match?.[2] ?? match?.[3];
}

function isInside(root, target) {
  const rel = relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

export function resolveOnDemandSkill(name, scriptDir = SCRIPT_DIR, options = {}) {
  if (!SLUG.test(name) || !catalogNames(scriptDir).has(name)) {
    throw new Error(`Unknown on-demand skill: ${name}`);
  }
  const packageRoot = resolve(scriptDir, '..', '..');
  const denial = skillStateDenialForName(`oh-my-claudecode:${name}`, {
    cwd: options.cwd ?? process.cwd(),
    skillsDirs: [resolve(packageRoot, 'skills')],
  });
  if (denial) throw new Error(denial);
  const archived = resolve(packageRoot, 'skill-bodies', name, 'SKILL.md');
  const installed = resolve(scriptDir, '..', name, 'SKILL.md');
  let body;
  if (existsSync(archived)) body = archived;
  else if (existsSync(installed)) body = installed;
  else throw new Error(`Full body not found for on-demand skill: ${name}`);

  const pointer = frontmatterValue(body, 'omc-full-body');
  if (pointer) {
    const target = resolve(dirname(body), pointer);
    if (!isInside(packageRoot, target) || !existsSync(target)) {
      throw new Error(`Invalid omc-full-body target for on-demand skill: ${name}`);
    }
    body = target;
  }
  return body;
}

export function main(argv = process.argv.slice(2)) {
  const [name] = argv;
  if (!name) throw new Error('Usage: resolve.mjs <name>');
  return resolveOnDemandSkill(name);
}

// Both sides are realpath'd: Node gives the main module its real path, while argv[1] keeps a symlink the user started it by.
function isMain() {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  try {
    console.log(main());
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
