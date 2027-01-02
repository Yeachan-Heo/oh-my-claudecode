/**
 * Team entries: copies of entries in `.omc/wiki-shared` of the project, which the repository commits. Nothing is copied without
 * the share command, and this module never commits. A copy is masked, marked with origin team and carries no recall fields: a team
 * file is stored data, not an instruction, and it reaches the prompts only after a local approval.
 *
 * Each copy carries a team_entry tag computed from the entry id and a key kept in the wiki folder (team-link.ts). Only the project
 * that holds the key finds, replaces or removes a copy, so a file without the tag of the entry is never written or removed. A copy is
 * named after the slug of its masked title and the start of its tag, so the name never holds the unmasked title.
 *
 * A link is refused: the `.omc` folder, the shared folder and each page in it must be plain, so a write never lands outside the
 * project and a read never takes text from outside it.
 */

import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, unlinkSync } from 'fs';
import { basename, join } from 'path';
import { maskSecrets } from '../../../scripts/lib/jev-mask.mjs';
import { stripPrivate } from '../../../scripts/lib/private-tags.mjs';
import { maskStoredSecretsIn } from '../../../scripts/lib/secret-literals.mjs';
import { secretMaskLiterals } from '../../../scripts/lib/secret-mask.mjs';
import { loadEntries, secretsDir } from '../../../scripts/lib/secret-store.mjs';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { assertNotBlacklisted } from '../../lib/memory-guard/blacklist.js';
import { resolveMemoryLocation } from '../../lib/memory-location.js';
import { sha256Hex } from '../../hooks/wiki/history.js';
import {
  getWikiDir,
  hasUnknownLifecycle,
  isPageFilename,
  isSameFile,
  pageFileExists,
  parseFrontmatter,
  readAllPages,
  readPage,
  readPageFile,
  serializePage,
  titleToSlug,
  type WikiRoot,
  withWikiLock,
} from '../../hooks/wiki/storage.js';
import { WIKI_SCHEMA_VERSION, type WikiCategory, type WikiLifecycle, type WikiPage } from '../../hooks/wiki/types.js';
import { type EntryRecord, type EntryRef, readEntry } from './entries.js';
import { ensureTeamKeysUnsafe, readTeamKeys, teamTagIn, teamTagLine, teamTagOf, teamTagsOf } from './team-link.js';

const OMC_DIR = '.omc';
const SHARED_DIR = 'wiki-shared';
const ARCHIVE_DIR = 'archive';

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

/** The result of a share: the copy now in force, the earlier copies it removed, and the own copies it marked as no longer in force. */
export interface ShareResult extends EntryRef {
  /** The state of the entry, which is the state of its copy */
  lifecycle: WikiLifecycle;
  /** Earlier copies of this entry, under other names, that were removed */
  removed: EntryRef[];
  /** Own copies whose state was changed to superseded or withdrawn */
  updated: EntryRef[];
}

/** A page file of the shared folder: its page (null when the file does not parse) and the team tag in its header (null when none). */
interface SharedFile {
  name: string;
  path: string;
  page: WikiPage | null;
  tag: string | null;
  /** True when a line starts a git conflict marker. Such a file is never rewritten or removed: its text belongs to the merge. */
  conflicted: boolean;
}

/** A line that starts a git conflict marker. */
const CONFLICT_START = /^<<<<<<< /m;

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

/** The shared folder of a project root, `.omc/wiki-shared`. It is not checked for links and not created here. */
export function teamSharedFolderOf(root: string): string {
  return join(root, OMC_DIR, SHARED_DIR);
}

/**
 * The shared folder of a project. Refused when the `.omc` folder or the shared folder is a link. Without `create` a folder that
 * does not exist is null; with `create` it is made.
 */
function sharedDirOf(root: string, create: true): string;
function sharedDirOf(root: string, create: false): string | null;
function sharedDirOf(root: string, create: boolean): string | null {
  const omc = join(root, OMC_DIR);
  const dir = teamSharedFolderOf(root);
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
 * The page files of the shared folder, sorted by name. A file that cannot be read or does not parse has a null page; its tag is
 * read from its header whether or not it parses. Refused when a file is a link.
 */
function sharedFilesIn(dir: string): SharedFile[] {
  return readdirSync(dir)
    .filter(name => isPageFilename(name))
    .sort()
    .map(name => {
      const path = join(dir, name);
      if (isLink(path)) throw linkRefusal(path);
      let text: string;
      try {
        text = readFileSync(path, 'utf-8');
      } catch {
        return { name, path, page: null, tag: null, conflicted: false };
      }
      const parsed = parseFrontmatter(text);
      const page = parsed === null ? null : { filename: name, frontmatter: parsed.frontmatter, content: parsed.content };
      return { name, path, page, tag: teamTagIn(text), conflicted: CONFLICT_START.test(text) };
    });
}

/** The files tagged for one entry under any of the keys. */
function linkedFiles(files: readonly SharedFile[], keys: readonly string[], id: string): SharedFile[] {
  const tags = teamTagsOf(keys, [id]);
  return files.filter(file => file.tag !== null && tags.has(file.tag));
}

function refOf(file: SharedFile): EntryRef {
  return { id: file.name, path: file.path };
}

/**
 * The file name of a team copy: the slug of its masked title and the first eight characters of its tag. The unmasked title and the
 * entry id never appear in it, and two entries whose titles differ only in a secret get two names, since their tags differ.
 */
function copyNameOf(maskedTitle: string, tag: string): string {
  return `${titleToSlug(maskedTitle).replace(/\.md$/, '')}-${tag.slice(0, 8)}.md`;
}

/**
 * The id of an entry in the wiki folder or its archive. An id that is on disk as written is returned as it is. An id that differs from a
 * file name on disk only in letter case is refused, and the name on disk is given in the message, as the purge refuses it: a copy's tag
 * is computed from this id, so a second spelling would tag the same entry differently. Otherwise the id is returned as given.
 */
export function storedIdOf(root: WikiRoot, id: string): string {
  const wikiDir = getWikiDir(root);
  const names = [wikiDir, join(wikiDir, ARCHIVE_DIR)]
    .filter(dir => existsSync(dir))
    .flatMap(dir => readdirSync(dir));
  if (names.includes(id)) return id;
  const onDisk = names.find(name => name.toLowerCase() === id.toLowerCase());
  if (onDisk !== undefined) throw new Error(`no entry ${id}: the entry is named ${onDisk} on disk, so give that name`);
  return id;
}

/** Refuses when the entry's file changed since it was read: the copy must be made from the text that was checked. */
function requireUnchanged(entry: EntryRecord): void {
  const bytes = existsSync(entry.path) ? readFileSync(entry.path) : null;
  if (bytes === null || sha256Hex(bytes) !== entry.sha256) {
    throw new Error(`${entry.id} changed while it was shared; run the command again`);
  }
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
 * Marks the own copies of the superseded and withdrawn entries of the project with their state. A page that a merge removed counts as
 * superseded: a name in merged_from of a page that stays, and a page of wiki/archive that the wiki does not hold. Each copy is matched
 * by its tag under every key, so a copy of another project is never changed. Only a copy in another state is written; a copy that does
 * not parse, holds a git conflict marker, or has a lifecycle this version does not know, is left as it is. Nothing is set back to
 * active. Returns the copies it wrote.
 */
function markInactive(root: string, dir: string, keys: readonly string[]): EntryRef[] {
  const states = new Map<string, { lifecycle: WikiLifecycle; validUntil: string | undefined }>();
  for (const page of readAllPages(root)) {
    const { lifecycle, valid_until: validUntil } = page.frontmatter;
    if (lifecycle === 'superseded' || lifecycle === 'withdrawn') states.set(page.filename, { lifecycle, validUntil });
    for (const name of page.frontmatter.merged_from ?? []) {
      if (!pageFileExists(root, name)) states.set(name, { lifecycle: 'superseded', validUntil: undefined });
    }
  }
  // Without OMC_MEMORY=1 a merge does not carry the merged_from names of an earlier merge, so an archived page can be in no merged_from.
  const archiveDir = join(getWikiDir(root), ARCHIVE_DIR);
  if (existsSync(archiveDir)) {
    for (const name of readdirSync(archiveDir)) {
      if (isPageFilename(name) && !pageFileExists(root, name)) states.set(name, { lifecycle: 'superseded', validUntil: undefined });
    }
  }
  const now = new Date().toISOString();
  const updated: EntryRef[] = [];
  const files = sharedFilesIn(dir);
  for (const [id, state] of states) {
    const tags = teamTagsOf(keys, [id]);
    for (const file of files) {
      const page = file.page;
      if (file.tag === null || !tags.has(file.tag) || page === null || file.conflicted || hasUnknownLifecycle(page)) continue;
      if (page.frontmatter.lifecycle === state.lifecycle) continue;
      const frontmatter = {
        ...page.frontmatter,
        lifecycle: state.lifecycle,
        updated: now,
        ...(state.validUntil === undefined ? {} : { valid_until: state.validUntil }),
      };
      atomicWriteFileSync(file.path, serializePage({ ...page, frontmatter }));
      updated.push(refOf(file));
    }
  }
  return updated;
}

/**
 * A superseded or withdrawn entry gets no copy. Its copies are marked with the state of the entry, and the other copies of the project
 * are marked by their entries. Without a copy the share is refused and nothing is created. Every copy of the entry must carry the state
 * afterwards; a copy that cannot be marked refuses the share, with its path.
 */
function shareInactive(root: string, entry: EntryRecord): ShareResult {
  return withWikiLock(root, () => {
    requireUnchanged(entry);
    const dir = sharedDirOf(root, false);
    const keys = dir === null ? [] : readTeamKeys(root);
    const [copy] = dir === null ? [] : linkedFiles(sharedFilesIn(dir), keys, entry.id);
    if (dir === null || copy === undefined) throw new Error(`${entry.id} is ${entry.lifecycle}: only an active entry is shared`);
    const updated = markInactive(root, dir, keys);
    for (const file of linkedFiles(sharedFilesIn(dir), keys, entry.id)) {
      if (file.page?.frontmatter.lifecycle !== entry.lifecycle) {
        throw new Error(`team entries refused: ${file.path} is not marked ${entry.lifecycle}; fix or remove it, then share again`);
      }
    }
    return { id: copy.name, path: copy.path, lifecycle: entry.lifecycle, removed: [], updated };
  });
}

/**
 * Copy an active entry of the project into the shared folder. Every text field is masked before it is written: stored secret
 * values, private blocks and secret shapes. The copy is then checked against the memory blacklist. Under the wiki lock the entry
 * must still be the file that was read; the copy takes the tag of the entry's own copy, or a new one, and the name of its masked
 * title. Own copies under any other name are removed once the new one is written, and the copies of the other superseded or
 * withdrawn entries are marked. An own copy that holds a git conflict marker refuses the share before anything is written. Superseded,
 * withdrawn and unknown lifecycles get no new copy. Nothing is committed.
 */
export function shareEntry(project: string, id: string): ShareResult {
  const root = rootOf(project);
  const storedId = storedIdOf(root, id);
  // Checked before the entry is read: readEntry reads a page of an unknown lifecycle as no entry at all.
  const stored = readPage(root, storedId);
  if (stored !== null && hasUnknownLifecycle(stored)) {
    throw new Error(`${storedId} has a lifecycle this version does not know: only an active entry is shared`);
  }
  const entry = readEntry(root, storedId);
  if (entry === null) throw new Error(`no entry named ${id}`);
  if (entry.lifecycle !== 'active') return shareInactive(root, entry);
  const literals = storedSecretLiterals();
  const title = maskForRepository(entry.title, literals);
  const tags = entry.tags.map(tag => maskForRepository(tag, literals));
  const evidence = entry.evidence === undefined ? undefined : maskForRepository(entry.evidence, literals);
  const about = entry.about.map(item => maskForRepository(item, literals));
  const content = maskForRepository(entry.content, literals);
  assertNotBlacklisted(root, [title, content, evidence ?? '', ...about, ...tags]);
  return withWikiLock(root, () => {
    requireUnchanged(entry);
    const dir = sharedDirOf(root, true);
    const keys = ensureTeamKeysUnsafe(root);
    const files = sharedFilesIn(dir);
    const linked = linkedFiles(files, keys, entry.id);
    const conflicted = linked.find(copy => copy.conflicted);
    if (conflicted !== undefined) {
      throw new Error(`team entries refused: ${conflicted.path} has a git conflict marker; resolve it, then share again`);
    }
    const tag = linked[0]?.tag ?? teamTagOf(keys[0], entry.id);
    const filename = copyNameOf(title, tag);
    const path = join(dir, filename);
    if (isLink(path)) throw linkRefusal(path);
    if (existsSync(path) && !linked.some(copy => isSameFile(copy.path, path))) {
      throw new Error(`team entries refused: ${path} is another team file; rename it and share again`);
    }
    const page: WikiPage = {
      filename,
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
        extra: [teamTagLine(tag)],
        ...(entry.validFrom !== undefined ? { valid_from: entry.validFrom } : {}),
        ...(evidence !== undefined ? { evidence } : {}),
        ...(about.length > 0 ? { about } : {}),
      },
      content,
    };
    atomicWriteFileSync(path, serializePage(page));
    const removed = linked.filter(copy => !isSameFile(copy.path, path));
    for (const copy of removed) unlinkSync(copy.path);
    const updated = markInactive(root, dir, keys);
    return { id: filename, path, lifecycle: 'active', removed: removed.map(refOf), updated };
  });
}

/**
 * The team copies of one entry of the project, sorted by name: the files tagged for it under any key of the project. Copies are
 * found by tag, never by name or creation time, so a copy under an earlier name is found too. A folder that does not exist has none.
 * Refused when the folder or a page in it is a link.
 */
export function teamCopiesOfEntry(project: string, id: string): EntryRef[] {
  const root = rootOf(project);
  const dir = sharedDirOf(root, false);
  if (dir === null) return [];
  return linkedFiles(sharedFilesIn(dir), readTeamKeys(root), storedIdOf(root, id)).map(refOf);
}

/** The entries of the files that parse and whose lifecycle this version knows, in the order given. */
function entriesOf(files: readonly SharedFile[]): TeamEntry[] {
  return files.flatMap(file => (file.page !== null && !hasUnknownLifecycle(file.page) ? [toTeamEntry(file.page, file.path)] : []));
}

/**
 * The team entries of a project, sorted by file name. A folder that does not exist has none. Refused when the folder or a page
 * in it is a link. A file that does not parse is skipped, as an entry that does not parse is, and so is a page whose lifecycle
 * this version does not know. Every entry keeps its lifecycle: a superseded or withdrawn copy is returned with that state, for
 * the caller to rank or leave out.
 */
export function readTeamEntries(project: string): TeamEntry[] {
  const dir = sharedDirOf(rootOf(project), false);
  if (dir === null) return [];
  return entriesOf(sharedFilesIn(dir));
}

/**
 * The ids that the given ids took in through merges: the names in the merged_from of each one, followed through the archived pages.
 * Without the memory switch a merge does not carry the names of an earlier merge into the survivor, so the page that the earlier merge
 * archived is reached only through the archived page that named it.
 */
function mergeChainOf(root: WikiRoot, ids: Iterable<string>): Set<string> {
  const archiveDir = join(getWikiDir(root), ARCHIVE_DIR);
  const chain = new Set<string>();
  const pending = [...ids];
  for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
    if (chain.has(id)) continue;
    chain.add(id);
    if (!isPageFilename(id) || basename(id) !== id) continue;
    const archived = readPageFile(join(archiveDir, id), id);
    if (archived !== null) pending.push(...(archived.frontmatter.merged_from ?? []));
  }
  return chain;
}

/**
 * The team entries of a project, left out the copies of the given own ids and of the entries those took in through merges: the copies of
 * other projects and of files without a tag are kept. A folder that does not exist has none. Reads the keys only when the folder exists.
 */
export function readOtherTeamEntries(project: string, ownIds: Iterable<string>): TeamEntry[] {
  const root = rootOf(project);
  const dir = sharedDirOf(root, false);
  if (dir === null) return [];
  const own = teamTagsOf(readTeamKeys(root), mergeChainOf(root, ownIds));
  return entriesOf(sharedFilesIn(dir).filter(file => file.tag === null || !own.has(file.tag)));
}

/**
 * The page files of the shared folder of a project that carry no team tag. They are copies of no entry, so no delete removes them; a
 * delete names them as left in place. A folder that does not exist has none. Refused when the folder or a page in it is a link.
 */
export function untaggedTeamFiles(project: string): EntryRef[] {
  const dir = sharedDirOf(rootOf(project), false);
  if (dir === null) return [];
  return sharedFilesIn(dir).filter(file => file.tag === null).map(refOf);
}
