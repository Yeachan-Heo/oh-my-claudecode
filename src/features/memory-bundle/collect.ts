/**
 * Collects the memory set of a project into bundle elements: the custom notes and user directives of the project memory, the wiki
 * pages, the wiki claims (only when asked for, see CollectOptions), the project skills, the notepad, and (with the events database) the observations and summaries.
 *
 * Text leaves the project masked: private blocks are removed and the known credential shapes are replaced. An element's id is derived
 * from its masked text, so the same element has the same id on every device and in every import.
 */
import { type Dirent, existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { directiveId } from '../../hooks/project-memory/directive-lifecycle.js';
import { noteId } from '../../hooks/project-memory/note-id.js';
import { resolveSessionMemoryRoot } from '../../hooks/project-memory/root.js';
import { loadProjectMemory } from '../../hooks/project-memory/storage.js';
import type { CustomNote, UserDirective } from '../../hooks/project-memory/types.js';
import { type Claim, listClaims } from '../../hooks/wiki/claims.js';
import { readHistoryRows, readSnapshotBytes } from '../../hooks/wiki/history.js';
import { getWikiDir, type GlobalWiki, parseFrontmatter, readAllPages, serializePage } from '../../hooks/wiki/storage.js';
import type { WikiPage, WikiPageFrontmatter } from '../../hooks/wiki/types.js';
import { getNotepadPath } from '../../hooks/notepad/index.js';
import { resolveMemoryLocation } from '../../lib/memory-location.js';
import { getOmcRoot, OmcPaths } from '../../lib/worktree-paths.js';
import {
  closeEvents,
  eventsDbPath,
  observationRowsOnRecord,
  observationStoreUnavailableReason,
  openEvents,
  sessionSummaryRows,
} from '../../../scripts/lib/observation-store.mjs';
import { offRecordEverSync } from '../../../scripts/lib/off-record-gate.mjs';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { stripPrivate } from '../../../scripts/lib/private-tags.mjs';
import { providerLib } from '../../../scripts/lib/provider-lib.mjs';
import {
  type BundleElement,
  type BundleHistoryEntry,
  elementsOf,
  historyRowOf,
  isConceptPath,
  KIND_DIR,
  refreshBundleIndex,
  renderConcept,
  sha256,
} from './bundle.js';

// Loaded through provider-lib: a relative require from this file names the wrong folder in bridge/cli.cjs, where import.meta.url points.
const { maskSpecific } = providerLib('redact.cjs') as {
  maskSpecific: (text: string) => string;
};

/** Observations and summaries read from the events database in one export. */
const EVENT_ROW_LIMIT = 100_000;

export interface CollectOptions {
  /** Mask the text of the elements (default true). The conflict copies of a sync keep the unmasked local text. */
  masked?: boolean;
  /** Read the observations and summaries (default true). */
  events?: boolean;
  /** Receives what the bundle does not carry, as `path: reason`. */
  skipped?: string[];
  /** Receives the locations of the skill files and folders and of the notepad that cannot be read, instead of failing the collection. */
  unreadable?: string[];
  /** Carries the stored versions of each wiki page in its element (`meta.history`), masked with the rest. Default false. */
  includeHistory?: boolean;
  /** Carries the wiki claims as `claim` elements. Default false: a claim leaves the project only when the sync says it may. */
  includeClaims?: boolean;
}

/** The ISO time of a stored time (epoch milliseconds or an ISO string); the epoch when it cannot be read. */
export function isoOf(value: unknown): string {
  const ms = typeof value === 'number' ? value : Date.parse(String(value));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : new Date(0).toISOString();
}

/** The text as it leaves the project: private blocks removed, then the known credential shapes masked. */
export function maskBundleText(text: string): string {
  return maskSpecific(stripPrivate(String(text ?? '')));
}

/** The id of a note as the bundle sees it: derived from its masked text. */
export function noteElementId(entry: Pick<CustomNote, 'timestamp' | 'category' | 'content'>): string {
  return noteId({ ...entry, content: maskBundleText(entry.content) });
}

export function directiveElementId(directive: UserDirective): string {
  return `dir-${directiveId(directive).replace(/[^A-Za-z0-9_-]/g, '-')}`;
}

/** The id of a directive as the bundle sees it: derived from its masked text. */
export function directiveBundleId(directive: UserDirective): string {
  return directiveElementId({ ...directive, directive: maskBundleText(directive.directive) });
}

function noteElement(entry: CustomNote): BundleElement {
  return {
    kind: 'note',
    id: noteElementId(entry),
    updated: isoOf(entry.timestamp),
    body: entry.content,
    meta: { timestamp: entry.timestamp, source: entry.source, category: entry.category },
  };
}

function directiveElement(directive: UserDirective): BundleElement {
  return {
    kind: 'directive',
    id: directiveBundleId(directive),
    updated: isoOf(directive.timestamp),
    body: directive.directive,
    meta: { ...directive },
  };
}

function wikiElement(page: WikiPage, history: BundleHistoryEntry[] | undefined): BundleElement {
  return {
    kind: 'wiki',
    id: page.filename.replace(/\.md$/, ''),
    updated: isoOf(page.frontmatter.updated),
    body: page.content,
    meta: { frontmatter: page.frontmatter, ...(history !== undefined ? { history } : {}) },
  };
}

/** A wiki page as a bundle element, without its stored versions. */
export function pageElement(page: WikiPage): BundleElement {
  return wikiElement(page, undefined);
}

/**
 * A wiki claim as a bundle element. Its recall summary is left out: it is an approval, and an approval stays on the device that gave it.
 * The element id carries a prefix, so it never takes the id of a wiki page with the same name.
 */
function claimElement(claim: Claim): BundleElement {
  const frontmatter = { ...claim.frontmatter };
  delete frontmatter.recall_summary;
  return {
    kind: 'claim',
    id: `claim-${claim.frontmatter.id}`,
    updated: isoOf(claim.frontmatter.updated_at),
    body: claim.text,
    meta: { frontmatter },
  };
}

/**
 * The stored versions of a wiki page, oldest first. A stored version carries its bytes; a marker row carries none. A version whose bytes are
 * gone is left out and named in `skipped`.
 */
function historyEntriesOf(wikiDir: string, filename: string, skipped: string[]): BundleHistoryEntry[] {
  const entries: BundleHistoryEntry[] = [];
  for (const row of readHistoryRows(wikiDir, filename)) {
    if (row.merged !== undefined) {
      entries.push(historyRowOf(row));
      continue;
    }
    const bytes = readSnapshotBytes(wikiDir, filename, row.revision);
    if (bytes === null) {
      skipped.push(`${filename} version ${row.revision}: stored text is missing, the version is not in the bundle`);
      continue;
    }
    entries.push({ ...historyRowOf(row), text: bytes.toString('utf-8') });
  }
  return entries;
}

function fileTime(path: string): string {
  return statSync(path).mtime.toISOString();
}

/** The folder of the project skills: `.omc/skills` under the root of the working tree, also when OMC_STATE_DIR moves the state. */
export function skillsDirOf(projectRoot: string): string {
  return join(projectRoot, OmcPaths.SKILLS);
}

/**
 * The path segments of a skill location from a bundle: a skill folder, then the file inside it, for example `.omc/skills/deploy/SKILL.md`.
 * Throws for anything else, so an import never writes outside the skill folders.
 */
export function skillSegmentsOf(location: unknown): string[] {
  const root = SKILL_ROOTS.find((candidate) => typeof location === 'string' && location.startsWith(`${candidate}/`));
  if (typeof location !== 'string' || root === undefined) throw new Error(`skill location ${JSON.stringify(location)} is not in a skill folder`);
  const inside = location.slice(root.length + 1).split('/');
  const unsafe = inside.some((part) => part === '' || part === '.' || part === '..' || part.includes('\\'));
  if (unsafe || !inside[inside.length - 1].endsWith('.md')) throw new Error(`skill location ${JSON.stringify(location)} points outside its skill folder`);
  return [...root.split('/'), ...inside];
}

function lstatOrNull(path: string) {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

/** Whether a path is a regular file once its links are followed: false for a folder, a broken or looping link, or one that cannot be read. */
function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * The file a skill location names under the project root. Throws when a path component on the way is a symbolic link, so a write
 * cannot leave the skill folder.
 */
export function skillPathOf(projectRoot: string, location: unknown): string {
  const segments = skillSegmentsOf(location);
  let current = projectRoot;
  for (const segment of segments) {
    current = join(current, segment);
    const stat = lstatOrNull(current);
    if (stat?.isSymbolicLink()) throw new Error(`skill location ${JSON.stringify(location)} goes through a symbolic link`);
    if (stat === null) break;
  }
  return join(projectRoot, ...segments);
}

/** The skill folders the learner reads under the project root, in its order. Bundle locations always use `/`. */
const SKILL_ROOTS = [OmcPaths.SKILLS, '.agents/skills'];
/** How deep the skill folders are searched; the learner's MAX_RECURSION_DEPTH. */
const SKILL_DEPTH = 10;

/** The skill folders under the project root that are symbolic links themselves: the bundle leaves them out whole. */
export function leftOutSkillRoots(projectRoot: string): string[] {
  return SKILL_ROOTS.filter((rel) => lstatOrNull(join(projectRoot, rel))?.isSymbolicLink() === true);
}

/**
 * The bundle id of a skill file: its location without `.md`, the leading dot of the skill folder dropped and the separators made `--`, so
 * `.omc/skills/review.md` is `omc--skills--review`. Two skill folders with the same file path get two ids. The same file has the same id
 * on every device, and the id is a file name the bundle and the skill folder can hold. Empty when nothing is left. When the characters
 * replaced for the file name (or a collapsed `..`) changed the name, a digest of the location is appended, so two different locations
 * never give one id, for example `部署` and `测试`.
 */
function skillIdOf(location: string): string {
  const plain = location.slice(0, -'.md'.length).replace(/^\./, '').split('/').join('--');
  const id = plain.replace(/[^A-Za-z0-9._-]/g, '-').replace(/\.{2,}/g, '.');
  return id === plain ? id : `${id}-${sha256(location).slice(0, 12)}`;
}

/** The note for a symbolic link that is skipped: its content is not read, and the skills an earlier bundle sent from it are kept. */
const LINK_SKIPPED =
  'symbolic link: its content is not read; skills an earlier bundle sent from it are kept, except one whose file is gone from an existing target';

/**
 * The skill files the learner finds under the project root: `.md` files at any depth of the skill folders, read as the learner reads them.
 * A symbolic link named like a skill, or whose target is not a regular file (a folder, a broken or looping link), is not followed; it is added to
 * `skipped`, with the other entries the bundle cannot carry. A folder that cannot be read fails the walk, unless `unreadable` is given: then its
 * location is named there and its files are left out.
 */
function projectSkillFiles(
  projectRoot: string,
  skipped: string[],
  unreadable: string[] | undefined,
): Array<{ id: string; path: string; location: string }> {
  const found: Array<{ id: string; path: string; location: string }> = [];
  const leftOut = leftOutSkillRoots(projectRoot);
  for (const rel of SKILL_ROOTS) {
    const root = join(projectRoot, rel);
    // A skill folder that is itself a symbolic link is left out whole: its files are not the project's, and the import refuses to write there.
    if (leftOut.includes(rel)) {
      skipped.push(`${root}: ${LINK_SKIPPED}`);
      continue;
    }
    const walk = (dir: string, depth: number): void => {
      if (depth > SKILL_DEPTH || !existsSync(dir)) return;
      let entries: Dirent[];
      try {
        entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      } catch (error) {
        if (unreadable === undefined) throw error;
        unreadable.push(join(rel, relative(root, dir)).split(sep).join('/'));
        return;
      }
      for (const entry of entries) {
        const path = join(dir, entry.name);
        if (entry.isSymbolicLink()) {
          if (entry.name.endsWith('.md') || !isRegularFile(path)) skipped.push(`${path}: ${LINK_SKIPPED}`);
        } else if (entry.isDirectory()) {
          walk(path, depth + 1);
        } else if (entry.isFile() && entry.name.endsWith('.md')) {
          const location = `${rel}/${relative(root, path).split(sep).join('/')}`;
          const id = skillIdOf(location);
          if (id === '') skipped.push(`${path}: no bundle id`);
          else found.push({ id, path, location });
        }
      }
    };
    walk(root, 0);
  }
  return found;
}

/** The text of a file. A file that cannot be read fails the collection, unless `unreadable` is given: then it is named there and left out. */
function readTextOf(path: string, name: string, unreadable: string[] | undefined): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch (error) {
    if (unreadable === undefined) throw error;
    unreadable.push(name);
    return undefined;
  }
}

function skillElements(projectRoot: string, skipped: string[], unreadable: string[] | undefined): BundleElement[] {
  const elements: BundleElement[] = [];
  for (const { id, path, location } of projectSkillFiles(projectRoot, skipped, unreadable)) {
    const body = readTextOf(path, location, unreadable);
    if (body !== undefined) elements.push({ kind: 'skill', id, updated: fileTime(path), body, meta: { location } });
  }
  return elements;
}

/**
 * The root that holds the project memory of `projectRoot`. Under OMC_MEMORY=1 it is the root of resolveSessionMemoryRoot, so a linked
 * worktree reads and writes the project memory of its main worktree; otherwise it is `projectRoot` itself. Throws
 * `Memory location refused: ...` when the memory location is refused, before anything is read or written.
 */
export function projectMemoryRootOf(projectRoot: string): string {
  if (!memorySwitch('memory', process.env)) return projectRoot;
  const session = resolveSessionMemoryRoot(projectRoot);
  if (!session.ok) throw new Error(`Memory location refused: ${session.reason}`);
  return session.root;
}

/**
 * The .omc that holds the snapshots, the import journals, the sync state and the events database of `projectRoot`. Under OMC_MEMORY=1 it is
 * the .omc of its memory location (resolveMemoryLocation), so a linked worktree keeps them in its main worktree and they outlive
 * `git worktree remove`; the observer writes the observations to the same database. Otherwise getOmcRoot. Throws
 * `Memory location refused: ...` as projectMemoryRootOf does.
 */
export function memoryOmcRootOf(projectRoot: string): string {
  if (!memorySwitch('memory', process.env)) return getOmcRoot(projectRoot);
  const location = resolveMemoryLocation(projectRoot, process.env);
  if (!location.ok) throw new Error(`Memory location refused: ${location.reason}`);
  return location.omcRoot;
}

/** The notepad, or none when it does not exist. A refused memory location throws with its reason, from getNotepadPath. */
function notepadElement(projectRoot: string, unreadable: string[] | undefined): BundleElement | null {
  const path = getNotepadPath(projectRoot);
  if (!existsSync(path)) return null;
  const body = readTextOf(path, 'notepad', unreadable);
  return body === undefined ? null : { kind: 'notepad', id: 'notepad', updated: fileTime(path), body, meta: {} };
}

function observationElements(omcRoot: string): BundleElement[] {
  // No events database means no observations. A database that cannot be read is an error: exporting without it would look complete.
  if (!existsSync(eventsDbPath(omcRoot))) return [];
  const db = openEvents(omcRoot, { create: false });
  if (!db) throw new Error(`the observations cannot be read: ${observationStoreUnavailableReason() ?? 'unknown reason'}`);
  try {
    // A session that was ever off-record leaves the export before the row limit, so its rows neither go out nor use the limit up.
    const isOff = (session: string): boolean => offRecordEverSync(session);
    const observations: BundleElement[] = observationRowsOnRecord(db, EVENT_ROW_LIMIT, isOff).map((row) => ({
      kind: 'observation' as const,
      id: `obs-${row.id}`,
      updated: isoOf(row.ts),
      body: row.narrative,
      meta: { session: row.session, ts: row.ts, type: row.type, title: row.title, files: row.files, concepts: row.concepts },
    }));
    // The observer batches of the sessions on record, newest first, at most EVENT_ROW_LIMIT. Each batch keeps its element id and fields, so an
    // older version reads it as before. The extract of a session is not a batch and never leaves the computer. The sessions are not cut
    // short here: the limit applies to the batches.
    const batches = sessionSummaryRows(db, { limit: Number.POSITIVE_INFINITY, isOff })
      .flatMap((session) => session.batches.map((batch) => ({ ...batch, session: session.session })))
      .sort((a, b) => b.ts - a.ts || b.id - a.id)
      .slice(0, EVENT_ROW_LIMIT);
    const summaries: BundleElement[] = batches.map((row) => ({
      kind: 'summary' as const,
      id: `sum-${row.id}`,
      updated: isoOf(row.ts),
      body: [
        '## Investigated', row.investigated, '', '## Learned', row.learned, '', '## Completed', row.completed, '', '## Notes', row.notes, '',
      ].join('\n'),
      meta: {
        session: row.session,
        ts: row.ts,
        investigated: row.investigated,
        learned: row.learned,
        completed: row.completed,
        notes: row.notes,
      },
    }));
    return [...observations, ...summaries];
  } finally {
    closeEvents(db);
  }
}

/** The text fields of an element, or of a live directive or wiki frontmatter, masked at any depth. */
export function maskValue(value: unknown): unknown {
  if (typeof value === 'string') return maskBundleText(value);
  if (Array.isArray(value)) return value.map(maskValue);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, maskValue(child)]));
  }
  return value;
}

/**
 * A stored version as the bundle carries it, masked as the page is: the frontmatter field by field and the body as text. A secret right after a
 * line break in a quoted field is then masked too, which a pass over the serialized text would miss. The bytes are kept when nothing changes.
 * A text without a readable frontmatter is masked whole; an import refuses it anyway.
 */
function maskedVersionText(filename: string, text: string): string {
  const parsed = parseFrontmatter(text);
  if (parsed === null) return maskBundleText(text);
  const frontmatter = maskValue(parsed.frontmatter) as WikiPageFrontmatter;
  const content = maskBundleText(parsed.content);
  if (content === parsed.content && JSON.stringify(frontmatter) === JSON.stringify(parsed.frontmatter)) return text;
  return serializePage({ filename, frontmatter, content });
}

/** The stored versions of a wiki page, each masked by `maskedVersionText`; their other fields are masked as the rest of the element. */
function maskHistoryOf(filename: string, history: BundleHistoryEntry[]): BundleHistoryEntry[] {
  return history.map(({ text, ...row }) => ({
    ...(maskValue(row) as Omit<BundleHistoryEntry, 'text'>),
    ...(text === undefined ? {} : { text: maskedVersionText(filename, text) }),
  }));
}

export function maskElement(element: BundleElement): BundleElement {
  const meta = Object.fromEntries(
    Object.entries(element.meta).map(([key, value]): [string, unknown] => [
      key,
      element.kind === 'wiki' && key === 'history' && Array.isArray(value)
        ? maskHistoryOf(`${element.id}.md`, value as BundleHistoryEntry[])
        : maskValue(value),
    ]),
  );
  return { ...element, body: maskBundleText(element.body), meta };
}

/** Every element of the memory set of `projectRoot`. Order: notes, directives, wiki, skills, notepad, observations. */
export async function collectElements(projectRoot: string, options: CollectOptions = {}): Promise<BundleElement[]> {
  const memory = await loadProjectMemory(projectMemoryRootOf(projectRoot));
  const pages = await readAllPages(projectRoot);
  const skipped = options.skipped ?? [];
  const notepad = notepadElement(projectRoot, options.unreadable);
  const wikiDir = options.includeHistory === true ? getWikiDir(projectRoot) : undefined;
  const elements: BundleElement[] = [
    ...(memory?.customNotes ?? []).map(noteElement),
    ...(memory?.userDirectives ?? []).map(directiveElement),
    ...pages.map((page) => wikiElement(page, wikiDir === undefined ? undefined : historyEntriesOf(wikiDir, page.filename, skipped))),
    ...(options.includeClaims === true ? listClaims(projectRoot).map(claimElement) : []),
    ...skillElements(projectRoot, skipped, options.unreadable),
    ...(notepad ? [notepad] : []),
    ...(options.events === false ? [] : observationElements(memoryOmcRootOf(projectRoot))),
  ];
  return options.masked === false ? elements : elements.map(maskElement);
}

/**
 * The skills of an earlier bundle that sit under a symbolic link now, on the way from the project root to the skill file. They stay in the
 * bundle as they were, so the write does not delete them from the folder; the import of the bundle still leaves them out with a warning.
 * While a link's target exists, a skill whose file is gone from it leaves the bundle. A link that is broken or loops keeps all of them; for a
 * link to a skill file, broken means its target's folder is gone. The earlier bundle is read only while a skill folder holds a link, and a
 * concept that cannot be read is skipped with a warning naming its path.
 */
function carriedSkillsOf(projectRoot: string, previous: Map<string, string> | undefined, skipped: string[]): BundleElement[] {
  if (previous === undefined || !hasSkillLink(projectRoot)) return [];
  const carried: BundleElement[] = [];
  for (const [path, text] of previous) {
    if (!isConceptPath(path) || !path.startsWith(`${KIND_DIR.skill}/`)) continue;
    let elements: BundleElement[];
    try {
      elements = elementsOf(new Map([[path, text]]));
    } catch (error) {
      skipped.push(`${path}: unreadable skill in the earlier bundle, skipped and removed from the bundle: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    for (const element of elements) {
      const location = element.meta.location;
      if (element.kind !== 'skill' || typeof location !== 'string') continue;
      const file = join(projectRoot, location);
      const links = linksOnWayOf(projectRoot, location);
      if (links.length > 0 && (!isGone(file) || links.some((link) => isBrokenLink(link, file)))) carried.push(element);
    }
  }
  return carried;
}

/**
 * The symbolic links on the way from the project root to a skill location: the skill folder, the folders between it and the file, then the
 * file itself when it is a link.
 */
function linksOnWayOf(projectRoot: string, location: string): string[] {
  const root = SKILL_ROOTS.find((candidate) => location.startsWith(`${candidate}/`));
  if (root === undefined) return [];
  const links: string[] = [];
  let current = join(projectRoot, root);
  if (lstatOrNull(current)?.isSymbolicLink()) links.push(current);
  for (const segment of location.slice(root.length + 1).split('/')) {
    current = join(current, segment);
    if (lstatOrNull(current)?.isSymbolicLink()) links.push(current);
  }
  return links;
}

/**
 * Whether a path is known to be gone: its stat says the file or a folder on the way is missing. Any other stat failure leaves it unknown, and
 * the skill it names keeps its copy.
 */
function isGone(path: string): boolean {
  try {
    statSync(path);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

/** The most links followed on the way to a skill file before the chain counts as a loop. */
const LINK_HOPS_LIMIT = 40;

/**
 * Whether a link on the way to a skill file is broken, so the skills behind it stay in the bundle. A folder link is broken when its target is
 * gone. A link to the skill file itself is followed, link by link, to the first target that is not a link: it is broken when the folder of that
 * target is gone, or when the chain loops. A file gone from an existing folder is not a broken link, so its skill leaves the bundle.
 */
function isBrokenLink(link: string, file: string): boolean {
  if (link !== file) return !existsSync(link);
  let current = link;
  for (let hop = 0; hop < LINK_HOPS_LIMIT; hop++) {
    try {
      if (!lstatSync(current).isSymbolicLink()) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return true;
      return !existsSync(dirname(current));
    }
    current = resolve(dirname(current), readlinkSync(current));
  }
  return true;
}

/** Whether a symbolic link stands in a skill folder now: a skill folder itself, or a link at any depth the learner searches. */
export function hasSkillLink(projectRoot: string): boolean {
  const linkBelow = (dir: string, depth: number): boolean => {
    if (depth > SKILL_DEPTH || !existsSync(dir)) return false;
    return readdirSync(dir, { withFileTypes: true }).some((entry) => entry.isSymbolicLink() || (entry.isDirectory() && linkBelow(join(dir, entry.name), depth + 1)));
  };
  return SKILL_ROOTS.some((rel) => lstatOrNull(join(projectRoot, rel))?.isSymbolicLink() === true || linkBelow(join(projectRoot, rel), 0));
}

/**
 * The bundle files of the memory set of `projectRoot`: one concept file per element, the indexes and the log. Element ids are
 * unique within their folder; a repeated id gets a numeric suffix.
 */
export async function buildMemoryBundle(options: {
  projectRoot: string;
  bundleId: string;
  now?: Date;
  skipped?: string[];
  /** The bundle this one replaces in the same folder. Its skills under a skill folder that is now left out are carried over, not dropped. */
  previous?: Map<string, string>;
  /** Carries the stored versions of each wiki page (see CollectOptions). Default false: the bundle has no `history` then. */
  includeHistory?: boolean;
  /** Carries the wiki claims (see CollectOptions). Default false. */
  includeClaims?: boolean;
}): Promise<Map<string, string>> {
  const at = (options.now ?? new Date()).toISOString();
  const files = new Map<string, string>();
  const skipped = options.skipped ?? [];
  const collected = await collectElements(options.projectRoot, { skipped, includeHistory: options.includeHistory, includeClaims: options.includeClaims });
  const elements = [...collected, ...carriedSkillsOf(options.projectRoot, options.previous, skipped)];
  for (const element of elements) {
    const dir = KIND_DIR[element.kind];
    let id = element.id;
    for (let n = 2; files.has(`${dir}/${id}.md`); n++) id = `${element.id}-${n}`;
    files.set(`${dir}/${id}.md`, renderConcept({ ...element, id }, options.bundleId, at));
  }
  refreshBundleIndex(files, { bundleId: options.bundleId, complete: true });
  return files;
}

/**
 * The global library as a bundle of its own, written in a device folder beside the project bundle: its pages as masked wiki elements, without
 * their stored versions. The bundle id is the device id.
 */
export function buildGlobalBundle(wiki: GlobalWiki, bundleId: string, now: Date): Map<string, string> {
  const at = now.toISOString();
  const files = new Map<string, string>();
  for (const page of readAllPages(wiki)) {
    const element = maskElement(pageElement(page));
    files.set(`${KIND_DIR[element.kind]}/${element.id}.md`, renderConcept(element, bundleId, at));
  }
  refreshBundleIndex(files, { bundleId, complete: true });
  return files;
}
