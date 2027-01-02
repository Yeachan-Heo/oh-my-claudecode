/**
 * Refs of the memory sources: what recall_search prints for a hit, and what memory_entry show opens. A ref is a kind, then its parts,
 * joined by `:`. Each part is percent-encoded, so no part holds `:` or a path separator, and every source has a kind of its own: a project
 * page, a branch page, a library page and a page of another project never share a ref.
 *
 *   project:<slug>           a page of this project's wiki
 *   branch:<branch>:<slug>   a page of the wiki of a linked worktree, by the branch it checks out
 *   library:<slug>           a page of the global library
 *   team:<slug>              an entry of the team folder
 *   other:<project>:<slug>   a page of another consented project, by its project identifier
 *   note:<id>                a note of this project's memory
 *   directive:<id>           a directive of this project's memory
 *   claude-note:<id>         a note of the Claude Code memory of this project
 *   notes:<folder>:<id>      a note of an allowed Claude Code notes folder, by the folder's name and the note's file name
 *
 * A slug is the file name of a page without `.md`. parseEntryRef returns null for anything else, so a ref that would name a file outside
 * its wiki folder is never read.
 */

import { execFileSync } from 'node:child_process';
import { basename, join, resolve } from 'node:path';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { resolveMemoryLocation } from '../../lib/memory-location.js';
import type { GlobalWiki } from '../../hooks/wiki/storage.js';
import { getOmcRoot, sameCanonicalPath } from '../../lib/worktree-paths.js';
import { listProjects, type ProjectEntry, ProjectRegistryError, projectStorageKey, resolveProject } from './projects.js';

export type EntryRef =
  | { kind: 'project' | 'library' | 'team'; slug: string }
  | { kind: 'branch'; branch: string; slug: string }
  | { kind: 'other'; project: string; slug: string }
  | { kind: 'note' | 'directive' | 'claude-note'; id: string }
  | { kind: 'notes'; folder: string; id: string };

/** The longest identifier part of a ref, in characters. */
const ID_MAX = 400;
/** The longest slug, in characters. */
const SLUG_MAX = 200;
/** The longest a git call may run, in milliseconds. */
const GIT_TIMEOUT_MS = 5000;

/** The ref of a source. */
export function encodeEntryRef(ref: EntryRef): string {
  switch (ref.kind) {
    case 'branch':
      return `branch:${encodePart(ref.branch)}:${encodePart(ref.slug)}`;
    case 'other':
      return `other:${encodePart(ref.project)}:${encodePart(ref.slug)}`;
    case 'note':
    case 'directive':
    case 'claude-note':
      return `${ref.kind}:${encodePart(ref.id)}`;
    case 'notes':
      return `notes:${encodePart(ref.folder)}:${encodePart(ref.id)}`;
    case 'project':
    case 'library':
    case 'team':
      return `${ref.kind}:${encodePart(ref.slug)}`;
  }
}

/** The ref named by a text, or null when it is not a ref of this grammar. */
export function parseEntryRef(text: string): EntryRef | null {
  const [kind = '', ...encoded] = text.split(':');
  const parts: string[] = [];
  for (const part of encoded) {
    const decoded = decodePart(part);
    if (decoded === null) return null;
    parts.push(decoded);
  }
  const [first = '', second = ''] = parts;
  switch (kind) {
    case 'project':
      return slugRef('project', parts);
    case 'library':
      return slugRef('library', parts);
    case 'team':
      return slugRef('team', parts);
    case 'branch':
      return parts.length === 2 && isId(first) && isSlug(second) ? { kind: 'branch', branch: first, slug: second } : null;
    case 'other':
      return parts.length === 2 && isId(first) && isSlug(second) ? { kind: 'other', project: first, slug: second } : null;
    case 'note':
      return idRef('note', parts);
    case 'directive':
      return idRef('directive', parts);
    case 'claude-note':
      return idRef('claude-note', parts);
    case 'notes':
      return parts.length === 2 && isId(first) && isId(second) ? { kind: 'notes', folder: first, id: second } : null;
    default:
      return null;
  }
}

/** The file name of the page a slug names in its wiki folder. */
export function pageFileOf(slug: string): string {
  return `${slug}.md`;
}

function encodePart(value: string): string {
  return encodeURIComponent(value);
}

function decodePart(part: string): string | null {
  try {
    return decodeURIComponent(part);
  } catch {
    return null;
  }
}

function slugRef(kind: 'project' | 'library' | 'team', parts: string[]): EntryRef | null {
  const [slug = ''] = parts;
  return parts.length === 1 && isSlug(slug) ? { kind, slug } : null;
}

function idRef(kind: 'note' | 'directive' | 'claude-note', parts: string[]): EntryRef | null {
  const [id = ''] = parts;
  return parts.length === 1 && isId(id) ? { kind, id } : null;
}

function hasControl(text: string): boolean {
  return [...text].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f);
}

function isId(id: string): boolean {
  return id !== '' && id.length <= ID_MAX && !hasControl(id);
}

/** A page name with no path part: not empty, not hidden, and no separator or `:` that a file name could not hold. */
function isSlug(slug: string): boolean {
  return isId(slug) && slug.length <= SLUG_MAX && !slug.startsWith('.') && !/[/\\:]/.test(slug);
}

/** The name of the branch a linked worktree checks out; its folder name when HEAD is detached. */
export function branchNameOf(root: string): string {
  try {
    const name = execFileSync('git', ['-C', root, 'symbolic-ref', '--short', '-q', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: GIT_TIMEOUT_MS,
    }).trim();
    return name === '' ? basename(root) : name;
  } catch {
    // A detached HEAD has no branch name, so the folder of the checkout names it.
    return basename(root);
  }
}

/** Whether a checkout is a linked worktree: its git directory is not the common one of its repository. A repository of its own is not. */
export function isLinkedWorktree(root: string): boolean {
  try {
    // Without --path-format, which git before 2.31 does not know. Git prints each path relative to `root` or absolute, so both are resolved against it.
    const [gitDir = '', commonDir = ''] = execFileSync('git', ['rev-parse', '--git-dir', '--git-common-dir'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: GIT_TIMEOUT_MS,
    }).trim().split(/\r?\n/);
    return gitDir !== '' && commonDir !== '' && !sameCanonicalPath(resolve(root, gitDir), resolve(root, commonDir));
  } catch {
    return false;
  }
}

/**
 * The wiki of the linked worktree that checks out `branch`, read where it is; null when no linked worktree of the repository has it, or
 * when more than one does: a detached checkout is named by its folder, so the name can answer for two checkouts.
 */
export function linkedWorktreeWikiOf(memoryRoot: string, branch: string): GlobalWiki | null {
  const matches = worktreePathsOf(memoryRoot).filter((path) => isLinkedWorktree(path) && branchNameOf(path) === branch);
  const [only, ...rest] = matches;
  if (only === undefined || rest.length > 0) return null;
  return { wikiDir: join(getOmcRoot(only), 'wiki'), project: only };
}

function worktreePathsOf(root: string): string[] {
  try {
    return execFileSync('git', ['-C', root, 'worktree', 'list', '--porcelain'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: GIT_TIMEOUT_MS,
    }).split(/\r?\n/).filter((line) => line.startsWith('worktree ')).map((line) => line.slice('worktree '.length));
  } catch {
    return [];
  }
}

/**
 * The checkout of another project whose consent is on and whose memory location is readable, or null. A project the registry does not
 * know, one without consent, and one whose registry cannot be read are all null.
 */
export function consentedCheckoutOf(projectId: string): string | null {
  let projects: ProjectEntry[];
  try {
    projects = listProjects();
  } catch (error) {
    if (error instanceof ProjectRegistryError) return null;
    throw error;
  }
  for (const project of projects) {
    if (project.id !== projectId || !project.consent) continue;
    const key = projectStorageKey(project);
    for (const checkout of project.paths) {
      if (memorySwitch('memory', process.env) && !resolveMemoryLocation(checkout.path, process.env).ok) continue;
      try {
        const resolved = resolveProject(checkout.path);
        if (resolved !== null && projectStorageKey(resolved) === key) return checkout.path;
      } catch (error) {
        if (error instanceof ProjectRegistryError) continue;
        throw error;
      }
    }
  }
  return null;
}
