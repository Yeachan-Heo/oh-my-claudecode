#!/usr/bin/env tsx
/**
 * Build/verify deterministic native guidance projections.
 *
 * Usage:
 *   tsx scripts/build-native-guidance.ts           write projected blocks
 *   tsx scripts/build-native-guidance.ts --check   fail (exit 1) on drift
 *
 * An optional positional root overrides the repository root (default: the
 * directory containing this script). Tests use it to run the real generator
 * against a sandboxed tree, the same way the loaders take an explicit
 * packageRoot.
 *
 * Principles project from `skills/principles/SKILL.md` into every
 * `agents/<lane>.md` body. The playbook catalog projects from
 * `skills/map/playbooks/index.json` into each owner `skills/<owner>/SKILL.md`
 * and `skills/map/SKILL.md`. Only marker-delimited blocks are written; agent
 * task text, frontmatter, and every authored skill line stay untouched.
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPrincipleLibrary } from '../src/agents/standing-principles.js';
import {
  parseGuidanceBlock,
  PLAYBOOKS_END_MARKER,
  PLAYBOOKS_START_MARKER,
  PRINCIPLES_END_MARKER,
  PRINCIPLES_START_MARKER,
  projectStandingPrinciples,
  renderPlaybookCatalogSection,
  writeGuidanceBlock,
} from '../src/agents/native-guidance.js';
import { loadPlaybookCatalog } from '../src/features/builtin-skills/playbooks.js';
import { parseFrontmatter } from '../src/utils/frontmatter.js';

const options = process.argv.slice(2);
const checkMode = options.includes('--check');
const rootOption = options.find(option => !option.startsWith('--'));
const REPO_ROOT = rootOption
  ? resolve(rootOption)
  : join(fileURLToPath(new URL('.', import.meta.url)), '..');
const AGENTS_DIR = join(REPO_ROOT, 'agents');
const SKILLS_DIR = join(REPO_ROOT, 'skills');

interface Target {
  readonly path: string;
  readonly projected: string;
}

function fail(message: string): never {
  console.error(`native-guidance: ${message}`);
  process.exit(1);
}

function plan(): Target[] {
  const library = loadPrincipleLibrary(REPO_ROOT);
  const catalog = loadPlaybookCatalog(SKILLS_DIR);
  const targets: Target[] = [];

  // Every input's marker pairs are validated while planning, before the first
  // write, so one malformed target cannot leave a partial rewrite behind.
  const authored = (path: string): string => {
    const source = readFileSync(path, 'utf8');
    parseGuidanceBlock(source, PRINCIPLES_START_MARKER, PRINCIPLES_END_MARKER);
    parseGuidanceBlock(source, PLAYBOOKS_START_MARKER, PLAYBOOKS_END_MARKER);
    return source;
  };

  for (const file of readdirSync(AGENTS_DIR).filter(name => name.endsWith('.md')).sort()) {
    const path = join(AGENTS_DIR, file);
    const source = authored(path);
    const parsed = parseFrontmatter(source);
    const name = parsed.metadata.name?.trim() || basename(file, '.md');
    if (!parsed.body.trim()) fail(`agent ${file} has no body to project into`);
    const content = projectStandingPrinciples(library, name)
      .split('\n').slice(1, -1).join('\n');
    targets.push({ path, projected: writeGuidanceBlock(source, PRINCIPLES_START_MARKER, PRINCIPLES_END_MARKER, content) });
  }

  const owners = new Set(['map', ...Object.values(catalog.recipes).map(recipe => recipe.owner)]);
  for (const owner of [...owners].sort()) {
    const path = join(SKILLS_DIR, owner, 'SKILL.md');
    if (!existsSync(path)) fail(`owner skill ${owner} has no SKILL.md`);
    const section = renderPlaybookCatalogSection(owner, catalog);
    if (!section) fail(`owner skill ${owner} owns no recipes`);
    targets.push({ path, projected: writeGuidanceBlock(authored(path), PLAYBOOKS_START_MARKER, PLAYBOOKS_END_MARKER, section) });
  }
  return targets;
}

function main(): number {
  let targets: Target[];
  try {
    targets = plan();
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }

  const stale: string[] = [];
  for (const target of targets) {
    const current = readFileSync(target.path, 'utf8');
    if (current !== target.projected) {
      stale.push(target.path.slice(REPO_ROOT.length + 1).replace(/\\/g, '/'));
      if (!checkMode) writeFileSync(target.path, target.projected);
    }
  }

  if (checkMode) {
    if (stale.length > 0) {
      console.error(`native-guidance: stale projections: ${stale.join(', ')}`);
      console.error('native-guidance: run `npm run native-guidance:build` to regenerate.');
      return 1;
    }
    console.log(`native-guidance: ${targets.length} projections fresh.`);
    return 0;
  }
  for (const path of stale) console.log(`native-guidance: wrote ${path}`);
  console.log(`native-guidance: ${targets.length - stale.length} unchanged, ${stale.length} written.`);
  return 0;
}

process.exit(main());
