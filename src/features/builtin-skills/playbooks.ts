/** Recipe selection design re-expressed from pstack 0.15.51, Lauren Tan (MIT).
 * Provenance lives in skills/map/playbooks/index.json and docs/CREDITS.md.
 * This module returns instructions. It never runs a workflow or mutates mode state.
 */
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { maskInvocationScope } from './runtime-guidance.js';

export interface PlaybookRecipe {
  readonly owner: string;
  readonly resource: string;
  readonly source: string;
}

export interface PlaybookCatalog {
  readonly schemaVersion: 1;
  readonly upstream: Readonly<{
    name: string;
    version: string;
    commit: string;
    author: string;
    license: string;
  }>;
  readonly recipes: Readonly<Record<string, PlaybookRecipe>>;
}

export interface SelectedSkillPlaybook extends PlaybookRecipe {
  readonly id: string;
  readonly instructions: string;
}

type SelectionErrorCode = 'invalid-arguments' | 'conflicting-playbooks' | 'unknown-playbook'
  | 'owner-mismatch' | 'invalid-catalog' | 'resource-unavailable';

export class PlaybookSelectionError extends Error {
  readonly code: SelectionErrorCode;

  constructor(code: SelectionErrorCode, message: string) {
    super(message);
    this.name = 'PlaybookSelectionError';
    this.code = code;
  }
}

const SLUG = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/** Only bare option tokens select recipes; quoted and escaped task text stays literal. */
export function parsePlaybookInvocation(args: string): string | undefined {
  const masked = maskInvocationScope(args);
  const end = /(?:^|\s)--(?=\s|$)/.exec(masked)?.index ?? args.length;
  const flags = [...masked.slice(0, end).matchAll(/(?:^|\s)--playbook(?==|\s|$)/g)];
  if (flags.length > 1) {
    throw new PlaybookSelectionError('conflicting-playbooks', 'Select exactly one --playbook ID.');
  }
  if (flags.length === 0) return undefined;
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(args)) {
    throw new PlaybookSelectionError('invalid-arguments', 'Control characters are not valid playbook arguments.');
  }
  const flag = flags[0];
  let offset = flag.index! + flag[0].length;
  if (args[offset] === '=') offset += 1;
  else while (/\s/.test(args[offset] ?? '') && offset < end) offset += 1;
  const value = /^(?:"([^"]*)"|'([^']*)'|([^\s]+))(?=\s|$)/.exec(args.slice(offset, end));
  const id = value?.[1] ?? value?.[2] ?? value?.[3];
  if (!id || !slug(id)) {
    throw new PlaybookSelectionError('invalid-arguments', '--playbook requires one lowercase kebab-case ID, optionally in single or double quotes.');
  }
  return id;
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function slug(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 64 && SLUG.test(value);
}

function containedFile(skillsDir: string, resource: string, within: string = skillsDir): string {
  try {
    const root = realpathSync(skillsDir);
    const file = realpathSync(join(skillsDir, resource));
    for (const boundary of [root, realpathSync(within)]) {
      const path = relative(boundary, file);
      if (path === '..' || path.startsWith('../') || path.startsWith('..\\') || isAbsolute(path)) {
        throw new PlaybookSelectionError('invalid-catalog', 'A playbook resource resolves outside its bundled directory.');
      }
    }
    if (!statSync(file).isFile()) throw new Error('Not a file');
    return file;
  } catch (error) {
    if (error instanceof PlaybookSelectionError) throw error;
    throw new PlaybookSelectionError('resource-unavailable', `Bundled playbook resource is unavailable: ${resource}`);
  }
}

/** The shipped catalog file anchors the module; the skills root is three directories above it. */
const DEFAULT_CATALOG = fileURLToPath(new URL('../../../skills/map/playbooks/index.json', import.meta.url));
const DEFAULT_SKILLS_DIR = dirname(dirname(dirname(DEFAULT_CATALOG)));

/** Read and freeze the bundled catalog; no scheduler, install, or upstream checkout is needed. */
export function loadPlaybookCatalog(
  skillsDir: string = DEFAULT_SKILLS_DIR,
): PlaybookCatalog {
  const index = containedFile(skillsDir, 'map/playbooks/index.json');
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(index, 'utf8'));
  } catch {
    throw new PlaybookSelectionError('invalid-catalog', 'The bundled playbook index is not valid JSON.');
  }
  if (!object(raw) || raw.schemaVersion !== 1 || !object(raw.upstream) || !object(raw.recipes)
    || Object.keys(raw.recipes).length !== 22) {
    throw new PlaybookSelectionError('invalid-catalog', 'Expected the version 1 bundled 22-recipe catalog.');
  }
  const upstream = raw.upstream;
  if (upstream.name !== 'pstack' || upstream.license !== 'MIT'
    || typeof upstream.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(upstream.version)
    || typeof upstream.commit !== 'string' || !/^[a-f0-9]{40}$/.test(upstream.commit)
    || typeof upstream.author !== 'string' || upstream.author.trim() === '') {
    throw new PlaybookSelectionError('invalid-catalog', 'Expected pinned upstream source metadata.');
  }
  const recipes: Record<string, PlaybookRecipe> = Object.create(null) as Record<string, PlaybookRecipe>;
  for (const [id, recipe] of Object.entries(raw.recipes)) {
    if (!slug(id) || !object(recipe) || !slug(recipe.owner) || recipe.owner === 'map'
      || recipe.resource !== `skills/map/playbooks/${id}.md`
      || recipe.source !== `skills/poteto-mode/playbooks/${id}.md`) {
      throw new PlaybookSelectionError('invalid-catalog', 'Recipe IDs, native owners, and relative paths must agree.');
    }
    recipes[id] = Object.freeze({ owner: recipe.owner, resource: recipe.resource, source: recipe.source });
  }
  return Object.freeze({
    schemaVersion: 1,
    upstream: Object.freeze({ name: upstream.name, version: upstream.version, commit: upstream.commit, author: upstream.author, license: upstream.license }),
    recipes: Object.freeze(recipes),
  });
}

/** A default invocation returns nothing. Explicit selection returns only one resource's instructions. */
export function selectSkillPlaybook(
  skillName: string,
  args: string,
  skillsDir?: string,
): SelectedSkillPlaybook | undefined {
  const id = parsePlaybookInvocation(args);
  if (id === undefined) return undefined;
  const directory = skillsDir ?? DEFAULT_SKILLS_DIR;
  const catalog = loadPlaybookCatalog(directory);
  const recipe = catalog.recipes[id];
  if (!recipe) throw new PlaybookSelectionError('unknown-playbook', `Unknown bundled playbook: ${id}`);
  const owner = skillName.trim().toLowerCase().replace(/^omc-(plan|review)$/, '$1');
  if (owner !== 'map' && owner !== recipe.owner) {
    throw new PlaybookSelectionError('owner-mismatch', `Playbook ${id} belongs to ${recipe.owner}; select it through map or its native owner.`);
  }
  containedFile(directory, `${recipe.owner}/SKILL.md`);
  const resource = containedFile(directory, recipe.resource.slice('skills/'.length), join(directory, 'map', 'playbooks'));
  let instructions: string;
  try {
    instructions = readFileSync(resource, 'utf8');
  } catch {
    throw new PlaybookSelectionError('resource-unavailable', `Cannot read the selected recipe: ${id}`);
  }
  if (!instructions.trim()) throw new PlaybookSelectionError('resource-unavailable', `The selected recipe is empty: ${id}`);
  return Object.freeze({ id, ...recipe, instructions });
}
