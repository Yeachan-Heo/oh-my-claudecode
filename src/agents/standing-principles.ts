/**
 * Standing-principles projection shared by the native guidance generator and
 * the agent prompt loader.
 *
 * The canonical principle library is `skills/principles/SKILL.md`. This module
 * reads it through one bounded, contained parser, composes one lane's block, and
 * owns the marker-aware rule that keeps the block exactly once in a prompt body.
 */

import { closeSync, fstatSync, openSync, readSync, realpathSync } from 'fs';
import { dirname, isAbsolute, join, relative, resolve } from 'path';
import { parseFrontmatter } from '../utils/frontmatter.js';

export const PRINCIPLES_START_MARKER = '<!-- omc-native-guidance:principles:start -->';
export const PRINCIPLES_END_MARKER = '<!-- omc-native-guidance:principles:end -->';

/** Read a bounded regular file only when its real path stays inside root. */
export function readContainedFile(root: string, path: string): string | undefined {
  try {
    const resource = realpathSync(path);
    const rel = relative(root, resource);
    if (rel.startsWith('..') || isAbsolute(rel)) return undefined;
    const fd = openSync(resource, 'r');
    try {
      const maxBytes = 64 * 1024;
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size > maxBytes) return undefined;
      const bytes = Buffer.alloc(maxBytes + 1);
      let length = 0;
      while (length < bytes.length) {
        const count = readSync(fd, bytes, length, bytes.length - length, null);
        if (count === 0) break;
        length += count;
      }
      return length > maxBytes ? undefined : bytes.toString('utf8', 0, length).replace(/\r\n/g, '\n');
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

/**
 * Read the installed canonical principles resource from an explicit package
 * root. Compaction replaces the skill with a shim and keeps its full body in
 * `skill-bodies/`; the shim's `omc-full-body` pointer is followed only through
 * the same containment check.
 */
export function readCanonicalPrinciples(packageRoot: string): string {
  let root: string;
  try {
    root = realpathSync(packageRoot);
  } catch {
    throw new Error('Installed engineering principles resource unavailable');
  }
  const shimPath = join(root, 'skills', 'principles', 'SKILL.md');
  const shim = readContainedFile(root, shimPath);
  if (shim === undefined) throw new Error('Installed engineering principles resource unavailable');
  const archivedRel = parseFrontmatter(shim).metadata['omc-full-body'];
  const archived = typeof archivedRel === 'string' && archivedRel.trim()
    ? readContainedFile(root, resolve(dirname(realpathSync(shimPath)), archivedRel.trim()))
    : undefined;
  return archived ?? shim;
}

/** Strip YAML frontmatter and surrounding whitespace from markdown content. */
export function stripFrontmatter(content: string): string {
  return parseFrontmatter(content).body.trim();
}

export interface PrincipleLibrary {
  /** Section text (`### Title` through the section body), in canonical order. */
  readonly sections: ReadonlyMap<string, string>;
  /** Lane to principle titles, in distribution-map order. */
  readonly lanes: ReadonlyMap<string, readonly string[]>;
}

/** Parse the canonical library exactly: 24 sections, a distribution map, one common row. */
export function parsePrincipleLibrary(source: string): PrincipleLibrary {
  const invalid = () => new Error('Installed engineering principles catalog is invalid');
  const distribution = stripFrontmatter(source.replace(/\r\n/g, '\n')).split(/^## Distribution map\s*$/m);
  if (!distribution[0].startsWith('# Engineering Principles\n') || distribution.length !== 2) throw invalid();
  const sections = new Map<string, string>();
  for (const block of distribution[0].split(/^### /m).slice(1)) {
    const section = block.split(/^##? /m)[0].trim();
    const newline = section.indexOf('\n');
    const title = section.slice(0, newline).trim();
    if (newline < 0 || !title || !section.slice(newline).trim() || sections.has(title)) throw invalid();
    sections.set(title, `### ${section}`);
  }
  if (sections.size !== 24) throw invalid();
  const lanes = new Map<string, string[]>();
  for (const line of distribution[1].split(/^## /m)[0].split('\n')) {
    if (!line.startsWith('|')) continue;
    const cells = line.split('|').slice(1, -1).map(cell => cell.trim());
    if (cells.length !== 2) throw invalid();
    if (cells[0] === 'Lane' || /^-+$/.test(cells[0])) continue;
    const lane = cells[0].replace(/`/g, '');
    if (!/^(?:every lane|[a-z][a-z0-9-]*)$/.test(lane) || lanes.has(lane)) throw invalid();
    const titles: string[] = [];
    let remaining = cells[1];
    while (remaining) {
      // Full titles can contain commas; abbreviated labels must resolve uniquely.
      const full = [...sections.keys()].filter(title => remaining.toLowerCase() === title.toLowerCase()
        || remaining.toLowerCase().startsWith(`${title.toLowerCase()}, `));
      const label = full[0] ?? remaining.split(',')[0].trim();
      const matches = full.length ? full : [...sections.keys()].filter(title => title.toLowerCase().startsWith(label.toLowerCase()));
      if (!label || matches.length !== 1) throw invalid();
      titles.push(matches[0]);
      remaining = remaining.slice(label.length).replace(/^,\s*/, '').trim();
    }
    if (titles.length === 0) throw invalid();
    lanes.set(lane, titles);
  }
  if (!lanes.get('every lane')) throw invalid();
  return { sections, lanes };
}

/** Compose one lane's standing block from an already parsed library. */
export function composeStandingPrinciples(library: PrincipleLibrary, agentName: string): string {
  const common = library.lanes.get('every lane')!;
  const titles = new Set([...(library.lanes.get(agentName) ?? []), ...common]);
  return [
    '## Standing engineering principles',
    'Source: installed canonical principles resource. Apply the relevant guidance within the assigned scope.',
    'These instructions do not grant tools, nested delegation, or approval authority.',
    'Explicit user instructions and worker constraints still apply.',
    ...[...titles].map(title => library.sections.get(title)!),
  ].join('\n\n');
}

/** Read and parse the canonical library from an explicit package root. */
export function loadPrincipleLibrary(packageRoot: string): PrincipleLibrary {
  return parsePrincipleLibrary(readCanonicalPrinciples(packageRoot));
}

/** The one lane block for an agent, read from the installed canonical resource. */
export function loadStandingPrinciples(agentName: string, packageRoot: string): string {
  return composeStandingPrinciples(loadPrincipleLibrary(packageRoot), agentName);
}

export interface UnwrappedPrinciples {
  /** The composed block without markers. */
  readonly principles: string;
  /** The prompt with a leading marker-delimited or bare block removed. */
  readonly rest: string;
}

/**
 * The one marker-aware rule for a composed block: strip an optional leading
 * marker pair (rejecting malformed or duplicated markers), then an optional
 * bare block, and return what remains. Prompt bodies, esbuild-injected raw
 * prompts and archived bodies all pass through here, so the block is never
 * counted twice.
 */
export function unwrapStandingPrinciples(prompt: string, principles: string): UnwrappedPrinciples {
  let rest = prompt;
  const start = rest.indexOf(PRINCIPLES_START_MARKER);
  const end = rest.indexOf(PRINCIPLES_END_MARKER);
  if (start >= 0 || end >= 0) {
    if (start < 0 || end < start || rest.indexOf(PRINCIPLES_START_MARKER, start + 1) >= 0
      || rest.indexOf(PRINCIPLES_END_MARKER, end + 1) >= 0) {
      throw new Error('Native guidance markers are malformed or duplicated');
    }
    // Drop only the marker pair; content between valid markers is generated,
    // so a stale copy is replaced rather than blocking the load. One blank
    // line at the seam goes with it, leaving the authored text unchanged.
    const before = rest.slice(0, start);
    const after = rest.slice(end + PRINCIPLES_END_MARKER.length).replace(/^\n+/, '');
    rest = after ? `${before}${after}` : before.replace(/\n+$/, '');
  } else if (rest.startsWith(principles)) {
    rest = rest.slice(principles.length).replace(/^\n\n?/, '');
  }
  return { principles, rest };
}

/** Wrap a composed block between the generator's markers. */
export function wrapStandingPrinciples(principles: string): string {
  return `${PRINCIPLES_START_MARKER}\n${principles}\n${PRINCIPLES_END_MARKER}`;
}
