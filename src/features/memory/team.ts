/**
 * Team entries: copies of active entries in `.omc/wiki-shared` of the project, which the repository commits. Nothing is copied
 * without the share command, and this module never commits. A copy is masked, marked with origin team and carries no recall
 * fields: a team file is stored data, not an instruction, and it reaches the prompts only after a local approval.
 *
 * A link is refused: the `.omc` folder, the shared folder and each page in it must be plain, so a write never lands outside the
 * project and a read never takes text from outside it.
 */

import { existsSync, lstatSync, mkdirSync, readdirSync } from 'fs';
import { join } from 'path';
import { maskSecrets } from '../../../scripts/lib/jev-mask.mjs';
import { stripPrivate } from '../../../scripts/lib/private-tags.mjs';
import { maskStoredSecretsIn } from '../../../scripts/lib/secret-literals.mjs';
import { secretMaskLiterals } from '../../../scripts/lib/secret-mask.mjs';
import { loadEntries, secretsDir } from '../../../scripts/lib/secret-store.mjs';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { assertNotBlacklisted } from '../../lib/memory-guard/blacklist.js';
import { resolveMemoryLocation } from '../../lib/memory-location.js';
import { isPageFilename, readPageFile, serializePage, withWikiLock } from '../../hooks/wiki/storage.js';
import { WIKI_SCHEMA_VERSION, type WikiCategory, type WikiLifecycle, type WikiPage } from '../../hooks/wiki/types.js';
import { type EntryRef, readEntry } from './entries.js';

const OMC_DIR = '.omc';
const SHARED_DIR = 'wiki-shared';

/** A team entry read from the shared folder. Its recall fields are left out on purpose: they never come from a team file. */
export interface TeamEntry {
  /** File name inside the shared folder */
  id: string;
  /** Absolute path of the file */
  path: string;
  title: string;
  /** Markdown after the frontmatter, as stored */
  content: string;
  category: WikiCategory;
  tags: string[];
  /** Short quote or link the entry rests on */
  evidence: string | undefined;
  /** Files, issue numbers or components the entry is about */
  about: string[];
  /** Day from which the decision holds, YYYY-MM-DD */
  validFrom: string | undefined;
  lifecycle: WikiLifecycle;
}

function rootOf(project: string): string {
  if (project.trim() === '') throw new Error('team entries need a project directory, not an empty path');
  const location = resolveMemoryLocation(project, process.env);
  if (!location.ok) throw new Error(location.reason);
  return location.projectRoot;
}

/** Whether the path is a link, without following it. A path that does not exist is not a link. */
function isLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function linkRefusal(path: string): Error {
  return new Error(`team entries refused: ${path} is a link; the shared folder holds only plain files`);
}

/**
 * The shared folder of a project. Refused when the `.omc` folder or the shared folder is a link. Without `create` a folder that
 * does not exist is null; with `create` it is made.
 */
function sharedDirOf(root: string, create: true): string;
function sharedDirOf(root: string, create: false): string | null;
function sharedDirOf(root: string, create: boolean): string | null {
  const omc = join(root, OMC_DIR);
  const dir = join(omc, SHARED_DIR);
  if (isLink(omc) || isLink(dir)) throw linkRefusal(dir);
  if (!existsSync(dir)) {
    if (!create) return null;
    mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function toTeamEntry(page: WikiPage, path: string): TeamEntry {
  const fm = page.frontmatter;
  return {
    id: page.filename,
    path,
    title: fm.title,
    content: page.content,
    category: fm.category,
    tags: fm.tags,
    evidence: fm.evidence,
    about: fm.about ?? [],
    validFrom: fm.valid_from,
    lifecycle: fm.lifecycle ?? 'active',
  };
}

/**
 * The stored secret values as the literals the copy is masked with. A store that cannot be read refuses the copy: a value it holds
 * could then reach the repository unmasked.
 */
function storedSecretLiterals(): string[] {
  try {
    return secretMaskLiterals(loadEntries(secretsDir(process.env)));
  } catch {
    throw new Error('team entries refused: the secret store cannot be read, so the copy cannot be masked');
  }
}

/**
 * The text as it may reach the repository: stored secret values, private blocks and secret shapes masked, in the order memory
 * publishing uses (memory-publish/guard.ts).
 */
function maskForRepository(text: string, literals: string[]): string {
  return maskSecrets(stripPrivate(maskStoredSecretsIn(text, literals)));
}

/**
 * Copy an active entry of the project into the shared folder. Every text field is masked before it is written: stored secret
 * values, private blocks and secret shapes. The copy is then checked against the memory blacklist. An existing team file with the
 * same name is replaced. Superseded and withdrawn entries are not shared. Nothing is committed.
 */
export function shareEntry(project: string, id: string): EntryRef {
  const entry = readEntry(project, id);
  if (entry === null) throw new Error(`no entry named ${id}`);
  if (entry.lifecycle !== 'active') throw new Error(`${entry.id} is ${entry.lifecycle}: only an active entry is shared`);
  const root = rootOf(project);
  const literals = storedSecretLiterals();
  const title = maskForRepository(entry.title, literals);
  const tags = entry.tags.map(tag => maskForRepository(tag, literals));
  const evidence = entry.evidence === undefined ? undefined : maskForRepository(entry.evidence, literals);
  const about = entry.about.map(item => maskForRepository(item, literals));
  const content = maskForRepository(entry.content, literals);
  assertNotBlacklisted(root, [title, content, evidence ?? '', ...about, ...tags]);
  const page: WikiPage = {
    filename: entry.id,
    frontmatter: {
      title,
      tags,
      created: entry.created,
      updated: new Date().toISOString(),
      sources: [],
      links: [],
      category: entry.category,
      confidence: 'medium',
      schemaVersion: WIKI_SCHEMA_VERSION,
      origin: 'team',
      ...(entry.validFrom !== undefined ? { valid_from: entry.validFrom } : {}),
      ...(evidence !== undefined ? { evidence } : {}),
      ...(about.length > 0 ? { about } : {}),
    },
    content,
  };
  return withWikiLock(root, () => {
    const dir = sharedDirOf(root, true);
    const path = join(dir, entry.id);
    if (isLink(path)) throw linkRefusal(path);
    atomicWriteFileSync(path, serializePage(page));
    return { id: entry.id, path };
  });
}

/**
 * The team entries of a project, sorted by file name. A folder that does not exist has none. Refused when the folder or a page
 * in it is a link. A file that does not parse is skipped, as an entry that does not parse is. Every entry keeps its lifecycle: a
 * superseded or withdrawn copy is returned with that state, for the caller to rank or leave out.
 */
export function readTeamEntries(project: string): TeamEntry[] {
  const dir = sharedDirOf(rootOf(project), false);
  if (dir === null) return [];
  const entries: TeamEntry[] = [];
  for (const name of readdirSync(dir).filter(name => isPageFilename(name)).sort()) {
    const path = join(dir, name);
    if (isLink(path)) throw linkRefusal(path);
    const page = readPageFile(path, name);
    if (page !== null) entries.push(toTeamEntry(page, path));
  }
  return entries;
}
