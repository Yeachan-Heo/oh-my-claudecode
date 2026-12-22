/**
 * Native guidance projections shared by the skill loader, the compact-shim
 * installer, and the build generator.
 *
 * The canonical sources stay `skills/principles/SKILL.md` and
 * `skills/map/playbooks/index.json`. Marker handling lives here; the principle
 * library parser and composition live in `standing-principles.ts` and are
 * reused, never duplicated.
 */

import type { PlaybookCatalog } from '../features/builtin-skills/playbooks.js';
import {
  PRINCIPLES_END_MARKER,
  PRINCIPLES_START_MARKER,
  composeStandingPrinciples,
  wrapStandingPrinciples,
  type PrincipleLibrary,
} from './standing-principles.js';

export { PRINCIPLES_END_MARKER, PRINCIPLES_START_MARKER } from './standing-principles.js';

export const PLAYBOOKS_START_MARKER = '<!-- omc-native-guidance:playbooks:start -->';
export const PLAYBOOKS_END_MARKER = '<!-- omc-native-guidance:playbooks:end -->';

/** The marker-wrapped principles block for one lane. */
export function projectStandingPrinciples(library: PrincipleLibrary, agentName: string): string {
  return wrapStandingPrinciples(composeStandingPrinciples(library, agentName));
}

export interface GuidanceBlock {
  /** Block text between the marker lines. */
  readonly content: string;
  /** Everything before the opening marker line. */
  readonly before: string;
  /** Everything after the closing marker line. */
  readonly after: string;
}

/**
 * Split one marker-delimited block out of a document. Missing, duplicated,
 * nested, reordered, or half marker pairs throw, so a malformed projection is
 * a hard error instead of a silent rewrite.
 */
export function parseGuidanceBlock(
  document: string,
  startMarker: string,
  endMarker: string,
): GuidanceBlock | undefined {
  const start = document.indexOf(startMarker);
  const end = document.indexOf(endMarker);
  if (start < 0 && end < 0) return undefined;
  const malformed = () => new Error(`Malformed native guidance markers: ${startMarker}`);
  if (start < 0 || end < 0 || end < start) throw malformed();
  if (document.indexOf(startMarker, start + 1) >= 0 || document.indexOf(endMarker, end + 1) >= 0) {
    throw malformed();
  }
  const startLineEnd = document.indexOf('\n', start);
  if (startLineEnd < 0 || document.slice(start, startLineEnd).trim() !== startMarker) throw malformed();
  const endLineStart = document.lastIndexOf('\n', end) + 1;
  const endLineEnd = document.indexOf('\n', end);
  const endLine = document.slice(endLineStart, endLineEnd < 0 ? undefined : endLineEnd);
  if (endLine.trim() !== endMarker) throw malformed();
  return {
    content: document.slice(startLineEnd + 1, endLineStart),
    before: document.slice(0, start),
    after: endLineEnd < 0 ? '' : document.slice(endLineEnd + 1),
  };
}

/** Replace or append one marker-delimited block, preserving all authored text around it. */
export function writeGuidanceBlock(
  document: string,
  startMarker: string,
  endMarker: string,
  content: string,
): string {
  const block = `${startMarker}\n${content}\n${endMarker}`;
  const existing = parseGuidanceBlock(document, startMarker, endMarker);
  if (!existing) return `${document.replace(/\n*$/, '\n\n')}${block}\n`;
  return `${existing.before}${block}\n${existing.after}`;
}

/**
 * Read a projected block from a body and verify it is not stale against the
 * canonical content. Returns undefined when the body has no block.
 */
export function readGuidanceBlock(
  document: string,
  startMarker: string,
  endMarker: string,
  canonical: string,
): string | undefined {
  const block = parseGuidanceBlock(document, startMarker, endMarker);
  if (!block) return undefined;
  if (block.content.replace(/\n$/, '') !== canonical.replace(/\n$/, '')) {
    throw new Error(`Stale native guidance block: ${startMarker}; run \`npm run native-guidance:build\``);
  }
  return block.content;
}

function selectorRules(): string[] {
  return [
    'Direct Skill invocations must inspect the invocation arguments. A bare `--playbook ID` or `--playbook=ID` selects exactly one listed recipe. Quoted or escaped flags, backtick spans, and text after a bare `--` remain literal task text.',
    'Read the selected resource as additional instructions before proceeding. Missing, unknown, conflicting, or wrong-owner selections are errors; do not fall back to the ordinary workflow. Without an explicit selector, keep the ordinary skill behavior.',
    'Selection does not execute a workflow, change state, grant permissions, or provide approval. Preserve the requested scope and any --review restriction.',
  ];
}

/**
 * The full catalog section for one owner's uncompressed body. Recipe paths are
 * relative to that skill's directory: an owner reads `../map/playbooks/<id>.md`,
 * and map itself reads `playbooks/<id>.md`.
 */
export function renderPlaybookCatalogSection(owner: string, catalog: PlaybookCatalog): string {
  const recipes = Object.entries(catalog.recipes)
    .filter(([, recipe]) => owner === 'map' || recipe.owner === owner)
    .sort(([left], [right]) => left.localeCompare(right));
  if (recipes.length === 0) return '';
  const prefix = owner === 'map' ? 'playbooks' : '../map/playbooks';
  return [
    '## Bundled playbooks',
    `Catalog: \`${prefix}/index.json\` relative to this skill directory.`,
    ...recipes.map(([id, recipe]) => `- \`--playbook ${id}\`: read \`${prefix}/${id}.md\` (native owner \`${recipe.owner}\`).`),
    ...selectorRules(),
  ].join('\n');
}

/**
 * The bounded selector kept in a compacted shim: both selector forms, which
 * task text stays literal, the error and ordinary-behavior rules, the catalog
 * and resource pointers relative to this skill directory, and the
 * non-execution and scope rules. Only catalog-owning skills get it; the shim
 * frontmatter carries the skill name.
 */
export function renderPlaybookSelector(owner: string, catalog: PlaybookCatalog): string {
  const owned = Object.entries(catalog.recipes)
    .filter(([, recipe]) => owner === 'map' || recipe.owner === owner);
  if (owned.length === 0) return '';
  const prefix = owner === 'map' ? 'playbooks' : '../map/playbooks';
  return `--playbook ID or --playbook=ID: read ${prefix}/index.json, then ${prefix}/<ID>.md (both relative to this skill directory) before proceeding. Quoted, escaped, or backticked flags and text after bare -- stay literal. Missing, unknown, conflicting, or wrong-owner: error, never ordinary fallback. No selector: ordinary behavior. No execution, state, permission, or approval; keep scope and --review.`;
}
