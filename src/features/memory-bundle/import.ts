/**
 * Import of a memory bundle into a project. The bundle is linted first and a critical issue refuses it. Each element is written
 * through the existing paths (project memory, wiki pages, wiki claim records, skill and notepad files, the events database) only when the live element
 * differs from the bundle once both are masked the same way. A live element that holds a secret or a private block, and that the bundle
 * changes, is kept as it is: the bundle's version goes to the sync conflicts folder and the import warns with the element's name. Under the claims
 * sharing (claimsSharedHere) a claim that is newer here than in the bundle is kept the same way, and a claim this device deleted is not imported (see claimDeletionsTrackedHere). `--prune` removes what an earlier import of the same bundle created and the bundle no longer has; an element changed
 * locally since that import is spared. An element that cannot be read is spared too, with a warning. Under OMC_MEMORY=1 a skill is per checkout:
 * its journal entry names the checkout that wrote it, and a prune removes only the skills its own checkout's imports created.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, utimesSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { getNotepadPath } from '../../hooks/notepad/index.js';
import { SCHEMA_VERSION } from '../../hooks/project-memory/constants.js';
import { globalWikiDir } from '../../hooks/wiki/memory-index.js';
import { MEMORY_STORES } from '../memory/stores.js';
import { getMemoryPath, loadProjectMemory, saveProjectMemory, withProjectMemoryLock } from '../../hooks/project-memory/storage.js';
import type { CustomNote, ProjectMemory, UserDirective } from '../../hooks/project-memory/types.js';
import { STATE_KEYS } from '../../hooks/wiki/lifecycle.js';
import {
  deletePage,
  getWikiDir,
  isSameFile,
  pageFileExists,
  parseFrontmatter,
  readPage,
  serializePage,
  updateIndexUnsafe,
  withWikiLock,
  writePageUnsafe,
} from '../../hooks/wiki/storage.js';
import { CLAIM_ID_PATTERN, type Claim, type ClaimFrontmatter, parseClaim, readClaim, serializeClaim, writeClaimUnsafe } from '../../hooks/wiki/claims.js';
import { type HistoryRow, historyDirFor, readHistoryRows, revisionAfterRows, sha256Hex, unsafePageFilename } from '../../hooks/wiki/history.js';
import type { WikiPage, WikiPageFrontmatter } from '../../hooks/wiki/types.js';
import { type BlacklistTarget, assertNoBlacklistedField, assertNotBlacklistedInWiki } from '../../lib/memory-guard/blacklist.js';
import { checkoutIdentity } from '../../lib/memory-location.js';
import {
  closeEvents,
  insertObservation,
  insertSummary,
  observationRows,
  observationStoreUnavailableReason,
  openEvents,
  sessionSummaryAccess,
  summaryRows,
} from '../../../scripts/lib/observation-store.mjs';
import {
  type BundleElement,
  type BundleHistoryEntry,
  canonicalJson,
  corpusDigest,
  elementsOf,
  historyOf,
  historyRowOf,
  isConceptPath,
  rootIndexData,
  versionOf,
} from './bundle.js';
import {
  collectElements,
  directiveBundleId,
  maskBundleText,
  maskValue,
  memoryOmcRootOf,
  noteElementId,
  projectMemoryRootOf,
  skillPathOf,
  skillSegmentsOf,
} from './collect.js';
import { memorySwitch } from '../../../scripts/lib/memory-switch.cjs';
import { lintBundle, type LintResult } from './lint.js';

const EVENT_ROW_LIMIT = 100_000;

export interface ImportOptions {
  projectRoot: string;
  /** The bundle files, from a directory or from the JSON form. */
  files: Map<string, string>;
  dryRun?: boolean;
  prune?: boolean;
  /** Keys of deleted entries that the caller takes back (the sync's acceptReturned): their deletion markers do not hold them out of this import. */
  restoredKeys?: readonly string[];
}

export interface ImportReport {
  /** 0 done, 1 done with warnings or a prune was refused, 2 the bundle was refused. */
  code: 0 | 1 | 2;
  /** Why the bundle was refused: a critical lint issue, an unreadable bundle, a checkout that git cannot name, or a memory location that is refused (`Memory location refused: ...`). */
  refused?: string;
  /** Why the prune was refused. */
  pruneRefused?: string;
  /** Elements created or updated (a dry run: the ones it would write is in `wouldWrite`). */
  written: number;
  unchanged: number;
  /** The elements a real import would write (dry run only). */
  wouldWrite: number;
  /** Elements removed by --prune, or null when no prune ran. */
  removed: number | null;
  /** Skill and notepad elements whose file could not be written: the file is left as it was. */
  failed: BundleElement[];
  /** Parts of the bundle that were not imported, and why. */
  warnings: string[];
  lint: LintResult;
}

/** Elements of kinds that --prune can remove: the ones an import writes into the project memory, the wiki and the skills. */
const PRUNABLE = new Set(['note', 'directive', 'wiki', 'skill']);

/**
 * The file a prunable element writes: a wiki page's file or a skill's file. Undefined for the other kinds, and for a skill whose location
 * cannot be written (it goes through a symbolic link).
 */
function fileOf(projectRoot: string, entry: { kind: string; id: string; location?: unknown }): string | undefined {
  if (entry.kind === 'wiki') return join(getWikiDir(projectRoot), `${entry.id}.md`);
  if (entry.kind !== 'skill' || typeof entry.location !== 'string') return undefined;
  try {
    return skillPathOf(projectRoot, entry.location);
  } catch {
    return undefined;
  }
}

/**
 * Throws `BLACKLISTED:<id>` when a text the bundle would write matches an entry (OMC_MEMORY_GUARD=1). Called before the first write, so one
 * text refuses the whole bundle. Notes and directives are checked as the project memory holds them, wiki pages as their frontmatter, body and
 * stored versions.
 */
function assertBundleNotBlacklisted(target: BlacklistTarget, elements: BundleElement[]): void {
  for (const element of elements) {
    if (element.kind === 'note') assertNoBlacklistedField(target, { category: element.meta.category, content: element.body });
    else if (element.kind === 'directive') assertNoBlacklistedField(target, { ...element.meta, directive: element.body });
    else if (element.kind === 'claim') assertNoBlacklistedField(target, { ...(element.meta.frontmatter as object), content: element.body });
    else if (element.kind === 'wiki') {
      assertNoBlacklistedField(target, { ...(element.meta.frontmatter as object), content: element.body });
      for (const entry of historyOf(element) ?? []) {
        if (entry.text !== undefined) assertNoBlacklistedField(target, { content: entry.text });
      }
    }
    else assertNotBlacklistedInWiki(target, [element.body, ...Object.values(element.meta).filter((value): value is string => typeof value === 'string')]);
  }
}

/**
 * Why the blacklist refuses the bundle, or undefined when it does not. The sync asks before it writes any conflict copy. A bundle written
 * into the global library is checked against the library's list and the list of the project it comes from (see BlacklistTarget).
 */
export function blacklistRefusalOf(target: BlacklistTarget, files: Map<string, string>): string | undefined {
  try {
    assertBundleNotBlacklisted(target, elementsOf(files));
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

/**
 * The recall approval belongs to this device: a bundle does not carry it over, and a page keeps the approval it has here (a new page has none).
 */
function withLocalRecall(frontmatter: WikiPageFrontmatter, live: WikiPageFrontmatter | null): WikiPageFrontmatter {
  const next: WikiPageFrontmatter = { ...frontmatter };
  delete next.recall;
  delete next.recall_summary;
  if (live?.recall !== undefined) next.recall = live.recall;
  if (live?.recall_summary !== undefined) next.recall_summary = live.recall_summary;
  return next;
}

/** The file that holds the index of a page's stored versions, as hooks/wiki/history.ts writes it. */
const HISTORY_INDEX = 'index.jsonl';

/**
 * The stored versions of a wiki page element, checked before the first write: each version's text has a readable frontmatter, and the page name
 * is one its history can hold. Undefined when the element carries no history.
 */
function historyOfPage(element: BundleElement): BundleHistoryEntry[] | undefined {
  const entries = historyOf(element);
  if (entries === undefined) return undefined;
  if (unsafePageFilename(`${element.id}.md`)) throw new Error(`wiki page ${element.id} has a name its history cannot hold`);
  for (const entry of entries) {
    if (entry.text !== undefined && parseFrontmatter(entry.text) === null) {
      throw new Error(`wiki page ${element.id} version ${entry.revision} has no readable frontmatter`);
    }
  }
  return entries;
}

/**
 * A stored version as an import writes it. The recall approval belongs to this device, so a version takes none from the bundle; a version with
 * no approval keeps its bytes.
 */
function versionTextOf(filename: string, text: string): string {
  const parsed = parseFrontmatter(text);
  if (parsed === null) throw new Error(`wiki page ${filename} has a stored version without a readable frontmatter`);
  if (parsed.frontmatter.recall === undefined && parsed.frontmatter.recall_summary === undefined) return text;
  return serializePage({ filename, frontmatter: withLocalRecall(parsed.frontmatter, null), content: parsed.content });
}

/**
 * Adds the stored versions of a bundle page that this project does not hold: the versions older than its current one, or every version when the
 * page is new here. A version the project holds stays as it is, and a marker row is taken only into an empty history, since its range would
 * otherwise split a history the project already has. MUST be called inside withWikiLock.
 */
function restoreHistoryUnsafe(projectRoot: string, filename: string, entries: BundleHistoryEntry[]): void {
  const wikiDir = getWikiDir(projectRoot);
  const local = readHistoryRows(wikiDir, filename);
  const page = readPage(projectRoot, filename);
  // A newer version than the current one would take a number the next write stores the current version under, so it is not taken.
  const current = page === null ? Number.POSITIVE_INFINITY : (page.frontmatter.revision ?? revisionAfterRows(local));
  const held = new Set(local.map((row) => row.revision));
  const fresh = local.length === 0;
  const incoming = entries.filter((entry) => !held.has(entry.revision) && entry.revision < current && (entry.text !== undefined || fresh));
  if (incoming.length === 0) return;
  const dir = historyDirFor(wikiDir, filename);
  mkdirSync(dir, { recursive: true });
  const rows: HistoryRow[] = [...local];
  for (const entry of incoming) {
    const row: HistoryRow = historyRowOf(entry);
    if (entry.text !== undefined) {
      const text = versionTextOf(filename, entry.text);
      atomicWriteFileSync(join(dir, `${entry.revision}.md`), text);
      row.sha256 = sha256Hex(text);
    }
    rows.push(row);
  }
  rows.sort((a, b) => a.revision - b.revision);
  atomicWriteFileSync(join(dir, HISTORY_INDEX), `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
}

/** What an import did to one element. */
type Outcome = 'created' | 'updated' | 'unchanged';

/** An element an import created or wrote, with the version it wrote. */
interface JournalEntry {
  kind: string;
  id: string;
  /** The body and meta it wrote, so a local change to either is noticed. */
  version: string;
  /** The skill location of a skill entry: the file a prune removes. */
  location?: string;
  /** The checkout that wrote a skill entry (see skillCheckoutOf). Absent on entries of earlier versions: those are the main worktree's. */
  checkout?: string;
}

/** The journal of the imports into this project, by bundle id. */
type Journal = Record<string, JournalEntry[]>;

const keyOf = (entry: { kind: string; id: string }): string => `${entry.kind}:${entry.id}`;

/** The checkout of the main worktree. It is also the checkout of an `.omc` that no other checkout shares (without OMC_MEMORY=1). */
export const MAIN_CHECKOUT = '.';

/**
 * The checkout that skill entries of the journal and the sync state belong to. Under OMC_MEMORY=1 the worktrees of a memory share one `.omc`, so
 * each checkout keeps its own skills' entries (its skill files are its own), named by its identity (see checkoutIdentity). Otherwise every
 * checkout has an `.omc` of its own, and every entry is the main checkout's, as it was before the shared location. Null when git cannot name the
 * checkout under OMC_MEMORY=1: the caller refuses, and writes nothing under the main checkout's name.
 */
export function skillCheckoutOf(projectRoot: string): string | null {
  return memorySwitch('memory', process.env) ? checkoutIdentity(projectRoot) : MAIN_CHECKOUT;
}

/** The checkout a journal entry belongs to. An entry without one is an entry of the main worktree, as the journals of earlier versions are. */
const checkoutOfEntry = (entry: { checkout?: string }): string => entry.checkout ?? MAIN_CHECKOUT;

/**
 * The key of a journal entry, or of an element, of one checkout: a skill is keyed with its checkout, since every checkout has its own skill
 * files. The other kinds are shared by the checkouts of a memory, so their key is `kind:id`.
 */
function journalKeyOf(entry: { kind: string; id: string }, checkout: string): string {
  return entry.kind === 'skill' ? `${keyOf(entry)}@${checkout}` : keyOf(entry);
}

/**
 * The key of an element in the comparisons and in the sync state: `kind:id`, except a skill, which is keyed by its location. The bundle
 * gives a second skill file with the same folder name a suffixed id, so the id would not pair the same file on two devices.
 */
export function syncKeyOf(element: Pick<BundleElement, 'kind' | 'id' | 'meta'>): string {
  return element.kind === 'skill' ? `skill:${String(element.meta.location)}` : `${element.kind}:${element.id}`;
}

/**
 * What this device shares beyond the project elements. Both are off until the user turns them on for the project, and the choice is kept there.
 * Each consent covers sending and taking: a device without it neither sends nor imports that part.
 */
export interface SyncConsent {
  /** The stored versions of the wiki pages (the `history` of each page), as the bundle carries them. */
  history: boolean;
  /** The wiki claims, sent and taken as `claim` elements. An update of OMC never starts sending them: this consent must be given. */
  claims: boolean;
  /** The global library, sent and taken as the `global/` folder of a device folder. */
  global: boolean;
}

/** The kind of a memory entry that a deletion marker names: a page of the project wiki, or of the global library. */
export type SyncScope = 'project' | 'global';

/** The folder of the sync state of a project: its consents, deletion markers, base and conflict copies. */
export function syncDirOf(projectRoot: string): string {
  return join(memoryOmcRootOf(projectRoot), 'state', 'memory-sync');
}

export function consentFile(projectRoot: string): string {
  return join(syncDirOf(projectRoot), 'consent.json');
}

/** The version base of the sync, in `base.json`: what each device folder held at its last pull from it. */
export function baseFile(projectRoot: string): string {
  return join(syncDirOf(projectRoot), 'base.json');
}

const NO_CONSENT: SyncConsent = { history: false, claims: false, global: false };

/** The consents the user gave for this project. A missing file keeps none; an unreadable one keeps none as well. */
export function consentOf(projectRoot: string): SyncConsent {
  const file = consentFile(projectRoot);
  if (!existsSync(file)) return { ...NO_CONSENT };
  try {
    const stored = JSON.parse(readFileSync(file, 'utf8')) as Partial<SyncConsent>;
    return { history: stored.history === true, claims: stored.claims === true, global: stored.global === true };
  } catch {
    return { ...NO_CONSENT };
  }
}

/**
 * Whether the wiki claims travel for this project: the register lists them in its sync scope (an answer other than `no`), and the user gave the
 * claims consent. Sending and taking both need it, so a device without the consent neither sends nor imports a claim.
 */
export function claimsSharedWith(consent: SyncConsent): boolean {
  const store = MEMORY_STORES.find((candidate) => candidate.id === 'wiki-claims');
  return store !== undefined && store.sync.kind !== 'no' && consent.claims;
}

/**
 * Whether this project shares its wiki claims: with the claims consent (see claimsSharedWith). Only then does a sync send or take a claim, and an
 * import keep a newer claim here, with the bundle's version as a conflict copy.
 */
export function claimsSharedHere(projectRoot: string): boolean {
  return claimsSharedWith(consentOf(projectRoot));
}

const CLAIM_KEY_PREFIX = 'claim:';
const CONFLICT_SIDES = ['local', 'incoming'] as const;

function isClaimKey(key: string): boolean {
  return key.startsWith(CLAIM_KEY_PREFIX);
}

/** True when the deletion markers of the project hold a claim key. An unreadable file holds none here: the sync reads it and reports it. */
function markersHoldClaim(projectRoot: string): boolean {
  try {
    return [...readMarkers(markersFileOf(projectRoot, 'project')).keys()].some(isClaimKey);
  } catch {
    return false;
  }
}

/** True when the version base of the project holds a claim key in a device folder. An unreadable file holds none here. */
function baseHoldsClaim(projectRoot: string): boolean {
  const file = baseFile(projectRoot);
  if (!existsSync(file)) return false;
  try {
    const stored = JSON.parse(readFileSync(file, 'utf8')) as { devices?: Record<string, Record<string, unknown>> };
    return Object.values(stored.devices ?? {}).some((base) => Object.keys(base).some(isClaimKey));
  } catch {
    return false;
  }
}

/** True when a conflict copy of a claim is kept: its name holds the safe form of the claim key, after the side. Unreadable holds none here. */
function conflictsHoldClaim(projectRoot: string): boolean {
  const dir = join(syncDirOf(projectRoot), 'conflicts');
  if (!existsSync(dir)) return false;
  try {
    return readdirSync(dir).some((name) => CONFLICT_SIDES.some((side) => name.includes(`-${side}-${safeName(CLAIM_KEY_PREFIX)}`)));
  } catch {
    return false;
  }
}

/**
 * Whether the project already holds claim sync state: a claim key in its deletion markers or its version base, or a conflict copy of a claim. A
 * project that never synced its claims holds none.
 */
function claimSyncStateHeld(projectRoot: string): boolean {
  return markersHoldClaim(projectRoot) || baseHoldsClaim(projectRoot) || conflictsHoldClaim(projectRoot);
}

/**
 * Whether a claim's deletion is tracked here: its deletion marker is written and its conflict copies are removed by a purge, and an import does not
 * take the claim back. That is so with the claims sharing (claimsSharedHere), and also when the project already holds claim sync state, so a claim
 * deleted while the consent is off does not come back once the consent is given again.
 */
export function claimDeletionsTrackedHere(projectRoot: string): boolean {
  return claimsSharedHere(projectRoot) || claimSyncStateHeld(projectRoot);
}

/**
 * The file of the deletion markers of a scope: a project's markers stay in its memory folder, the global library's beside the library, so every
 * project of this device reads the same global markers.
 */
export function markersFileOf(projectRoot: string | null, scope: SyncScope): string {
  if (scope === 'global') return join(dirname(globalWikiDir()), 'deleted.json');
  if (projectRoot === null) throw new Error('a project entry needs its project root');
  return join(syncDirOf(projectRoot), 'deleted.json');
}

/**
 * The deletion markers of one file: the sync key of each deleted page and the digest of its masked version. No text, and no other field: the
 * file stays on this device. Unreadable markers throw, so a sync never imports an entry it cannot tell apart from a deleted one.
 */
export function readMarkers(file: string): Map<string, string> {
  const markers = new Map<string, string>();
  if (!existsSync(file)) return markers;
  const stored = JSON.parse(readFileSync(file, 'utf8')) as { entries?: Array<{ key?: unknown; version?: unknown }> };
  for (const entry of stored.entries ?? []) {
    if (typeof entry.key === 'string' && typeof entry.version === 'string') markers.set(entry.key, entry.version);
  }
  return markers;
}

/**
 * The version of an element as the sync compares it: its digest without `meta.history`. The history has its own consent, so a change of history
 * alone is not a change of the page. An element without history has the digest versionOf gives.
 */
export function shareVersionOf(element: Pick<BundleElement, 'body' | 'meta'>): string {
  if (element.meta.history === undefined) return versionOf(element);
  const meta = { ...element.meta };
  delete meta.history;
  return versionOf({ body: element.body, meta });
}

/**
 * The version a deletion marker keeps and a pull compares: the share version without the recall approval, which belongs to each device. A page
 * that comes back with the same text and another approval is still the deleted page. A claim's marker holds its text alone: a claim that comes back
 * withdrawn, superseded or corrected with the same text is still the deleted claim.
 */
export function markedVersionOf(element: Pick<BundleElement, 'kind' | 'body' | 'meta'>): string {
  if (element.kind === 'claim') return versionOf({ body: element.body, meta: {} });
  const frontmatter = element.meta.frontmatter as WikiPageFrontmatter | undefined;
  if (frontmatter === undefined) return shareVersionOf(element);
  const kept: WikiPageFrontmatter = { ...frontmatter };
  delete kept.recall;
  delete kept.recall_summary;
  return shareVersionOf({ body: element.body, meta: { ...element.meta, frontmatter: kept } });
}

/**
 * True when a deletion marker holds the deleted version of the element, as a pull compares it (see planConflicts in sync.ts). A marker written before
 * markedVersionOf kept the approval in its version, so a page is matched with the share version as well. A claim is matched by its text alone.
 */
export function isMarkedDeleted(marked: string | undefined, element: Pick<BundleElement, 'kind' | 'body' | 'meta'>): boolean {
  if (marked === undefined) return false;
  return marked === markedVersionOf(element) || (element.kind !== 'claim' && marked === shareVersionOf(element));
}

const UNREADABLE_MEMORY = 'the project memory file cannot be read; the notes and directives of the bundle were not imported';

function journalPath(omcRoot: string): string {
  return join(omcRoot, 'state', 'memory-import', 'bundles.json');
}

function readJournal(omcRoot: string): Journal {
  const path = journalPath(omcRoot);
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Journal;
  } catch {
    return {};
  }
}

function writeJournal(omcRoot: string, journal: Journal): void {
  mkdirSync(dirname(journalPath(omcRoot)), { recursive: true });
  atomicWriteFileSync(journalPath(omcRoot), `${JSON.stringify(journal, null, 2)}\n`);
}

/** An empty project memory, as a new project gets it. Its scan time is old, so the project is scanned on first use. */
export function emptyProjectMemory(projectRoot: string): ProjectMemory {
  return {
    version: SCHEMA_VERSION,
    lastScanned: 1,
    projectRoot,
    techStack: { languages: [], frameworks: [], packageManager: null, runtime: null },
    build: { buildCommand: null, testCommand: null, lintCommand: null, devCommand: null, scripts: {} },
    conventions: { namingStyle: null, importStyle: null, testPattern: null, fileOrganization: null },
    structure: { isMonorepo: false, workspaces: [], mainDirectories: [], gitBranches: null },
    customNotes: [],
    directoryMap: {},
    hotPaths: [],
    userDirectives: [],
  } as ProjectMemory;
}

/** Whether masking the whole value changes it: a text, or a text in one of its fields, holds a secret or a private block. */
const holdsPrivate = (value: unknown): boolean => canonicalJson(maskValue(value)) !== canonicalJson(value);

/**
 * A live element that the bundle changes and that the import keeps as it is: the warning names it with the reason, and the bundle's version goes to
 * the conflicts folder.
 */
interface KeptLocal {
  key: string;
  label: string;
  reason: string;
}

const PRIVATE_KEPT = 'it holds a secret or a private block that the bundle changes';
const NEWER_KEPT = "the local claim is newer than the bundle's (a higher revision or a later update)";

/** The part of a conflict copy name that comes from a device, a side or an element: safe for a file name. */
function safeName(text: string): string {
  return text.replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 80);
}

/**
 * The file name of a conflict copy: the run, the device, the side the text is from, and the element. The digest keeps two names apart
 * when the readable part is cut short. The sync and the import name their copies alike.
 */
export function copyName(stamp: string, device: string, side: 'local' | 'incoming', key: string): string {
  return `${stamp}-${safeName(device)}-${side}-${safeName(key)}-${createHash('sha256').update(key).digest('hex').slice(0, 12)}.md`;
}

/** The concept file text of each element of a bundle, by key: what a conflict copy keeps. */
function conceptTextsOf(files: Map<string, string>): Map<string, string> {
  const texts = new Map<string, string>();
  for (const path of [...files.keys()].filter(isConceptPath)) {
    const text = files.get(path) ?? '';
    const [element] = elementsOf(new Map([[path, text]]));
    texts.set(keyOf(element), text);
  }
  return texts;
}

/** Applies the note and directive elements to the project memory. Returns the outcome of each and whether the memory changed. */
function applyMemoryElements(memory: ProjectMemory, elements: BundleElement[], kept: KeptLocal[]): { outcome: Map<string, Outcome>; changed: boolean } {
  const outcome = new Map<string, Outcome>();
  let changed = false;
  for (const element of elements) {
    const key = keyOf(element);
    if (element.kind === 'note') {
      const entry: CustomNote = {
        timestamp: Number(element.meta.timestamp),
        source: element.meta.source === 'learned' ? 'learned' : 'manual',
        category: String(element.meta.category ?? ''),
        content: element.body,
      };
      // A note matches by the id the bundle gave it, or by the id its text has now: a hand-edited concept keeps its old id.
      const current = noteElementId(entry);
      const index = memory.customNotes.findIndex((note) => {
        const id = noteElementId(note);
        return id === element.id || id === current;
      });
      if (index === -1) {
        memory.customNotes.push(entry);
        outcome.set(key, 'created');
        changed = true;
      } else {
        const live = memory.customNotes[index];
        if (canonicalJson(maskValue(live)) === canonicalJson(entry)) {
          outcome.set(key, 'unchanged');
        } else if (holdsPrivate(live)) {
          outcome.set(key, 'unchanged');
          kept.push({ key, label: `note ${element.id}`, reason: PRIVATE_KEPT });
        } else {
          memory.customNotes[index] = entry;
          outcome.set(key, 'updated');
          changed = true;
        }
      }
    } else if (element.kind === 'directive') {
      // The directive text is the body of the concept; the meta holds the other fields.
      const directive: UserDirective = { ...(element.meta as unknown as UserDirective), directive: element.body };
      const current = directiveBundleId(directive);
      const index = memory.userDirectives.findIndex((entry) => {
        const id = directiveBundleId(entry);
        return id === element.id || id === current;
      });
      if (index === -1) {
        memory.userDirectives.push(directive);
        outcome.set(key, 'created');
        changed = true;
      } else {
        const live = memory.userDirectives[index];
        if (canonicalJson(maskValue(live)) === canonicalJson(directive)) {
          outcome.set(key, 'unchanged');
        } else if (holdsPrivate(live)) {
          outcome.set(key, 'unchanged');
          kept.push({ key, label: `directive ${element.id}`, reason: PRIVATE_KEPT });
        } else {
          memory.userDirectives[index] = directive;
          outcome.set(key, 'updated');
          changed = true;
        }
      }
    }
  }
  return { outcome, changed };
}

/** The project memory of `memoryRoot` (see projectMemoryRootOf), read under its lock. A real import creates the memory when missing. */
async function importMemoryElements(
  memoryRoot: string,
  elements: BundleElement[],
  dryRun: boolean,
  kept: KeptLocal[],
): Promise<{ outcome: Map<string, Outcome>; warning?: string }> {
  if (elements.length === 0) return { outcome: new Map() };
  const path = getMemoryPath(memoryRoot);
  // A memory file that exists but does not load is not replaced by an empty memory: the notes and directives are skipped instead.
  const unreadable = (stored: ProjectMemory | null): boolean => stored === null && existsSync(path);
  if (dryRun) {
    const stored = await loadProjectMemory(memoryRoot);
    if (unreadable(stored)) return { outcome: new Map(), warning: UNREADABLE_MEMORY };
    return { outcome: applyMemoryElements(stored ?? emptyProjectMemory(memoryRoot), elements, kept).outcome };
  }
  mkdirSync(dirname(path), { recursive: true });
  return withProjectMemoryLock(memoryRoot, async () => {
    const stored = await loadProjectMemory(memoryRoot);
    if (unreadable(stored)) return { outcome: new Map<string, Outcome>(), warning: UNREADABLE_MEMORY };
    const memory = stored ?? emptyProjectMemory(memoryRoot);
    const result = applyMemoryElements(memory, elements, kept);
    if (result.changed) await saveProjectMemory(memoryRoot, memory);
    return { outcome: result.outcome };
  });
}

/**
 * The frontmatter a bundle page takes over a live page. A supersede or a withdraw changes only the frontmatter, so a bundle made
 * before it has the same text and `updated`. Every lifecycle operation gives the pages whose state it changes a later `lifecycle_at`:
 * the bundle's state, also the fields it no longer has, is taken only with a later one.
 */
function withLiveState(live: WikiPageFrontmatter, incoming: WikiPageFrontmatter): WikiPageFrontmatter {
  const changedAt = (frontmatter: WikiPageFrontmatter): number =>
    frontmatter.lifecycle_at === undefined ? -Infinity : Date.parse(frontmatter.lifecycle_at);
  if (changedAt(incoming) > changedAt(live)) return incoming;
  return { ...incoming, ...Object.fromEntries(STATE_KEYS.map((key) => [key, live[key]])) } as WikiPageFrontmatter;
}

/** A frontmatter as the import compares it: `revision` counts the writes of one device (OMC_WIKI_HISTORY=1) and is not compared. */
function comparableFrontmatter(filename: string, frontmatter: WikiPageFrontmatter): string {
  return serializePage({ filename, frontmatter: { ...frontmatter, revision: undefined }, content: '' });
}

/** The wiki pages of the bundle: written when the live page differs in its body (once masked) or its frontmatter. */
function importWikiElements(
  projectRoot: string,
  elements: BundleElement[],
  dryRun: boolean,
  kept: KeptLocal[],
  warnings: string[],
): Map<string, Outcome> {
  const outcome = new Map<string, Outcome>();
  const toWrite: WikiPage[] = [];
  // The stored versions each page takes in. They are written under the same lock as the pages; a page kept whole takes none.
  const histories: Array<{ filename: string; entries: BundleHistoryEntry[] }> = [];
  for (const element of elements) {
    const key = keyOf(element);
    const frontmatter = element.meta.frontmatter as WikiPageFrontmatter;
    const filename = `${element.id}.md`;
    const history = historyOfPage(element);
    const live = readPage(projectRoot, filename);
    // A page that exists but cannot be read is not replaced, and it is not journalled as created by this import.
    if (live === null && pageFileExists(projectRoot, filename)) {
      warnings.push(`wiki page ${filename} was not imported: it cannot be read or its frontmatter is not valid`);
      continue;
    }
    if (live === null) {
      outcome.set(key, 'created');
      toWrite.push({ filename, frontmatter: withLocalRecall(frontmatter, null), content: element.body });
      if (history !== undefined) histories.push({ filename, entries: history });
      continue;
    }
    // A page whose masked form is the bundle's stays as it is. A page with a secret or a private block that the bundle changes is kept whole.
    const sameBody = maskBundleText(live.content) === element.body;
    const masked = maskValue(live.frontmatter) as WikiPageFrontmatter;
    const sameFrontmatter = comparableFrontmatter(filename, masked) === comparableFrontmatter(filename, withLiveState(masked, withLocalRecall(frontmatter, masked)));
    if (sameBody && sameFrontmatter) {
      outcome.set(key, 'unchanged');
      if (history !== undefined) histories.push({ filename, entries: history });
      continue;
    }
    if (holdsPrivate(live.content) || holdsPrivate(live.frontmatter)) {
      outcome.set(key, 'unchanged');
      kept.push({ key, label: `wiki page ${filename}`, reason: PRIVATE_KEPT });
      continue;
    }
    outcome.set(key, 'updated');
    toWrite.push({
      filename,
      frontmatter: sameFrontmatter ? live.frontmatter : withLiveState(live.frontmatter, withLocalRecall(frontmatter, live.frontmatter)),
      content: element.body,
    });
    if (history !== undefined) histories.push({ filename, entries: history });
  }
  if (!dryRun && (toWrite.length > 0 || histories.length > 0)) {
    withWikiLock(projectRoot, () => {
      // The history comes first: it is restored before the page is written, so the page's next version follows the restored ones.
      for (const { filename, entries } of histories) restoreHistoryUnsafe(projectRoot, filename, entries);
      for (const page of toWrite) writePageUnsafe(projectRoot, page);
      if (toWrite.length > 0) updateIndexUnsafe(projectRoot);
    });
  }
  return outcome;
}

/** A claim element as the record it stands for. */
function claimOf(element: BundleElement): Claim {
  return { frontmatter: element.meta.frontmatter as ClaimFrontmatter, text: element.body };
}

/**
 * The recall summary of a claim is an approval: a claim from a bundle takes none, and keeps the one it has here (a new claim has none).
 */
function withLocalClaimRecall(frontmatter: ClaimFrontmatter, live: ClaimFrontmatter | null): ClaimFrontmatter {
  const next: ClaimFrontmatter = { ...frontmatter };
  delete next.recall_summary;
  if (live?.recall_summary !== undefined) next.recall_summary = live.recall_summary;
  return next;
}

/**
 * Throws unless a claim element holds a record the import can write and read back with the id it names. Checked before the first write.
 */
function checkClaim(element: BundleElement): void {
  const id = (element.meta.frontmatter as Partial<ClaimFrontmatter> | undefined)?.id;
  if (typeof id !== 'string' || !CLAIM_ID_PATTERN.test(id)) throw new Error(`claim ${element.id} has no valid id`);
  if (parseClaim(serializeClaim(claimOf(element)))?.frontmatter.id !== id) throw new Error(`claim ${id} does not parse as a claim record`);
}

/** True when a local claim is newer than the bundle's: a higher revision, or a later update time. Such a claim is not replaced by an older one. */
function isNewerClaim(live: ClaimFrontmatter, incoming: ClaimFrontmatter): boolean {
  return live.revision > incoming.revision || Date.parse(live.updated_at) > Date.parse(incoming.updated_at);
}

/** True when this device deleted the element and the marker holds its version, as a pull compares it (see isMarkedDeleted). */
function deletedHere(markers: ReadonlyMap<string, string>, element: BundleElement): boolean {
  return isMarkedDeleted(markers.get(syncKeyOf(element)), element);
}

/**
 * The claim records of the bundle: written when the live record differs once masked, or is missing. A record that exists but cannot be read is not
 * replaced. A live record that holds a secret or a private block the bundle changes is kept whole. A claim this device deleted is not imported, and
 * `sharedMarkers` are the deletion markers of the project when a claim deletion is tracked here (claimDeletionsTrackedHere), null otherwise. Under the
 * claims sharing (`claimsShared`, see claimsSharedHere) a live record newer than the bundle's is kept as it is, with the bundle's version as a conflict
 * copy. Written under the wiki lock, as the pages are.
 */
function importClaimElements(
  projectRoot: string,
  elements: BundleElement[],
  dryRun: boolean,
  kept: KeptLocal[],
  warnings: string[],
  sharedMarkers: ReadonlyMap<string, string> | null,
  claimsShared: boolean,
): Map<string, Outcome> {
  const outcome = new Map<string, Outcome>();
  const toWrite: Claim[] = [];
  for (const element of elements) {
    const key = keyOf(element);
    const incoming = claimOf(element);
    const id = incoming.frontmatter.id;
    const live = readClaim(projectRoot, id);
    if (live === null && existsSync(join(getWikiDir(projectRoot), 'claims', `${id}.md`))) {
      warnings.push(`claim ${id} was not imported: it cannot be read or its record is not valid`);
      continue;
    }
    if (live === null && sharedMarkers !== null && deletedHere(sharedMarkers, element)) {
      warnings.push(`claim ${id} was not imported: this device deleted it`);
      continue;
    }
    if (live === null) {
      outcome.set(key, 'created');
      toWrite.push({ text: incoming.text, frontmatter: withLocalClaimRecall(incoming.frontmatter, null) });
      continue;
    }
    // Compared masked, as the bundle carries it.
    const masked = maskValue(live.frontmatter) as ClaimFrontmatter;
    const sameText = maskBundleText(live.text) === incoming.text;
    const sameFrontmatter = canonicalJson(masked) === canonicalJson(withLocalClaimRecall(incoming.frontmatter, masked));
    if (sameText && sameFrontmatter) {
      outcome.set(key, 'unchanged');
      continue;
    }
    if (holdsPrivate(live.text) || holdsPrivate(live.frontmatter)) {
      outcome.set(key, 'unchanged');
      kept.push({ key, label: `claim ${id}`, reason: PRIVATE_KEPT });
      continue;
    }
    if (claimsShared && isNewerClaim(live.frontmatter, incoming.frontmatter)) {
      outcome.set(key, 'unchanged');
      kept.push({ key, label: `claim ${id}`, reason: NEWER_KEPT });
      continue;
    }
    outcome.set(key, 'updated');
    toWrite.push({ text: incoming.text, frontmatter: withLocalClaimRecall(incoming.frontmatter, live.frontmatter) });
  }
  if (!dryRun && toWrite.length > 0) {
    withWikiLock(projectRoot, () => {
      for (const claim of toWrite) writeClaimUnsafe(projectRoot, claim);
    });
  }
  return outcome;
}

/** The skill files and the notepad: written when the live file differs once masked, keeping its lines that only masking changed. */
function importFileElements(
  projectRoot: string,
  elements: BundleElement[],
  dryRun: boolean,
  kept: KeptLocal[],
  warnings: string[],
  failed: BundleElement[],
): Map<string, Outcome> {
  const outcome = new Map<string, Outcome>();
  for (const element of elements) {
    const key = keyOf(element);
    const label = element.kind === 'skill' ? `skill ${String(element.meta.location)}` : element.kind;
    let target: string;
    if (element.kind === 'notepad') {
      target = getNotepadPath(projectRoot);
    } else {
      target = skillPathOf(projectRoot, element.meta.location);
    }
    let live: string | null;
    try {
      live = existsSync(target) ? readFileSync(target, 'utf8') : null;
    } catch (error) {
      // A file that cannot be read is not overwritten: the element is skipped and the warning names it.
      warnings.push(`${label} was not imported: it cannot be read (${(error as Error).message})`);
      continue;
    }
    if (live !== null && maskBundleText(live) === element.body) {
      outcome.set(key, 'unchanged');
      continue;
    }
    if (live !== null && holdsPrivate(live)) {
      outcome.set(key, 'unchanged');
      kept.push({ key, label, reason: PRIVATE_KEPT });
      continue;
    }
    if (!dryRun) {
      try {
        mkdirSync(dirname(target), { recursive: true });
        atomicWriteFileSync(target, element.body);
      } catch (error) {
        // A folder that cannot be written is skipped with a warning, so the journal and the other elements still go on. The element is
        // reported in `failed`, so the sync does not take its version as seen.
        warnings.push(`${label} was not imported: ${(error as Error).message}`);
        failed.push(element);
        continue;
      }
      // The file takes the bundle's time for the element, so a later sync compares it as the version it is, not as the time of this import.
      const updated = new Date(element.updated);
      if (!Number.isNaN(updated.getTime())) utimesSync(target, updated, updated);
    }
    outcome.set(key, live === null ? 'created' : 'updated');
  }
  return outcome;
}

/**
 * The observations and summaries: a row is added unless the store already has one with the same fields. A summary counts only when the store
 * wrote it: a session that was deleted or belongs to another producer refuses it, and the warning counts and names those sessions. Without an
 * observation store they are skipped with a warning; a dry run with no events database yet plans them into an empty store.
 */
function importEventElements(omcRoot: string, elements: BundleElement[], dryRun: boolean, warnings: string[]): Map<string, Outcome> {
  const outcome = new Map<string, Outcome>();
  if (elements.length === 0) return outcome;
  const reason = observationStoreUnavailableReason();
  if (reason !== null) {
    warnings.push(`${elements.length} observations and summaries were not imported: ${reason}`);
    return outcome;
  }
  const db = openEvents(omcRoot, { create: !dryRun });
  if (db === null) {
    for (const element of elements) outcome.set(keyOf(element), 'created');
    return outcome;
  }
  try {
    const rowKey = (kind: string, fields: unknown[]) => `${kind}\n${JSON.stringify(maskValue(fields))}`;
    // The live rows are compared masked, as the bundle carries them.
    const live = new Set<string>([
      ...observationRows(db, EVENT_ROW_LIMIT).map((row) => rowKey('observation', [row.session, row.ts, row.type, row.title, row.narrative])),
      ...summaryRows(db, EVENT_ROW_LIMIT).map((row) => rowKey('summary', [row.session, row.ts, row.investigated, row.learned, row.completed, row.notes])),
    ]);
    // The sessions of the summaries the store refused. They are counted and named in one warning; they are not written and not counted.
    const refused: string[] = [];
    for (const element of elements) {
      const meta = element.meta;
      const session = String(meta.session);
      const fields = element.kind === 'observation'
        ? [meta.session, meta.ts, meta.type, meta.title, element.body]
        : [meta.session, meta.ts, meta.investigated, meta.learned, meta.completed, meta.notes];
      if (live.has(rowKey(element.kind, fields))) {
        outcome.set(keyOf(element), 'unchanged');
        continue;
      }
      if (element.kind === 'observation') {
        if (!dryRun) {
          insertObservation(db, session, Number(meta.ts), {
            type: String(meta.type ?? ''),
            title: String(meta.title ?? ''),
            narrative: element.body,
            files: String(meta.files ?? ''),
            concepts: String(meta.concepts ?? ''),
          });
        }
      } else {
        // A dry run asks the question the write asks: whether the session takes an observer summary.
        const written = dryRun
          ? sessionSummaryAccess(db, session, 'observer').allowed
          : insertSummary(db, session, Number(meta.ts), {
            investigated: String(meta.investigated ?? ''),
            learned: String(meta.learned ?? ''),
            completed: String(meta.completed ?? ''),
            notes: String(meta.notes ?? ''),
          }) !== null;
        if (!written) {
          refused.push(session);
          continue;
        }
      }
      outcome.set(keyOf(element), 'created');
      live.add(rowKey(element.kind, fields));
    }
    if (refused.length > 0) {
      const sessions = [...new Set(refused)].join(', ');
      warnings.push(`${refused.length} summaries were not imported: their session was deleted or belongs to another producer (${sessions})`);
    }
  } finally {
    closeEvents(db);
  }
  return outcome;
}

/**
 * The version of every element the project holds now, by key: what a prune compares with the journal. The version covers the meta as well
 * as the body, so a changed recall, priority or tag counts as a change. The element is not masked, so a secret or a private block added after
 * the import counts as a change too. A skill or the notepad that cannot be read is left out and named in `unreadable`.
 */
async function localVersions(projectRoot: string, unreadable: string[] = []): Promise<Map<string, string | null>> {
  const versions = new Map<string, string | null>();
  for (const element of await collectElements(projectRoot, { events: false, masked: false, unreadable })) {
    const key = keyOf(element);
    // Two elements with one key (skill files `a/b.md` and `a--b.md` both give `omc--skills--a--b`) get no version: neither can be told apart.
    versions.set(key, versions.has(key) ? null : versionOf(element));
  }
  return versions;
}

/**
 * Removes the stale elements an import created. An element whose text or metadata changed since that import, or whose key two elements
 * share, is spared. So is one that cannot be read (a skill under an unreadable folder, a wiki page, the project memory) and one whose file
 * is the same file as a file the bundle holds under another name. So is a skill whose location differs from a location the bundle holds only
 * in letter case. Returns how many were removed and the keys that were spared, including one the system refused to remove. The project
 * memory is read and written at `memoryRoot`.
 */
async function removeStaleElements(
  projectRoot: string,
  memoryRoot: string,
  stale: JournalEntry[],
  presentPaths: string[],
  presentLocations: string[],
  warnings: string[],
): Promise<{ removed: number; spared: Set<string> }> {
  const unreadable: string[] = [];
  const versions = await localVersions(projectRoot, unreadable);
  for (const name of unreadable) warnings.push(`${name} cannot be read: --prune leaves it in place`);
  const memoryUnreadable = existsSync(getMemoryPath(memoryRoot)) && (await loadProjectMemory(memoryRoot)) === null;
  if (memoryUnreadable) warnings.push('the project memory file cannot be read: --prune leaves its notes and directives in place');
  const spared = new Set<string>();
  const isUnreadable = (entry: JournalEntry): boolean => {
    if (entry.kind === 'note' || entry.kind === 'directive') return memoryUnreadable;
    if (entry.kind === 'wiki') {
      const unread = versions.get(keyOf(entry)) === undefined && pageFileExists(projectRoot, `${entry.id}.md`);
      if (unread) warnings.push(`wiki page ${entry.id}.md cannot be read: --prune leaves it in place`);
      return unread;
    }
    const location = typeof entry.location === 'string' ? entry.location : '';
    return unreadable.some((name) => location === name || location.startsWith(`${name}/`));
  };
  const removable = stale.filter((entry) => {
    const key = keyOf(entry);
    if (isUnreadable(entry)) {
      spared.add(key);
      return false;
    }
    const version = versions.get(key);
    if (version === undefined) return false;
    // Letter case counts only in this decision: on a case-insensitive file system a location that differs only in case may be the same file.
    const location = typeof entry.location === 'string' ? entry.location : undefined;
    if (entry.kind === 'skill' && location !== undefined && presentLocations.some((present) => present !== location && present.toLowerCase() === location.toLowerCase())) {
      spared.add(key);
      warnings.push(`skill ${location} was not removed: the bundle holds its location in another letter case`);
      return false;
    }
    const file = fileOf(projectRoot, entry);
    if (entry.kind === 'skill' && file === undefined) {
      spared.add(key);
      warnings.push(`skill ${String(entry.location)} was not removed: its location cannot be written`);
      return false;
    }
    if (file !== undefined && presentPaths.some((present) => isSameFile(file, present))) {
      spared.add(key);
      const label = entry.kind === 'skill' ? `skill ${String(entry.location)}` : `wiki page ${entry.id}.md`;
      warnings.push(`${label} was not removed: the bundle holds the same file under another name`);
      return false;
    }
    // `null`, a key that two elements share, never matches: neither file is removed.
    if (version !== entry.version) {
      spared.add(key);
      return false;
    }
    return true;
  });
  let removed = 0;
  const memoryStale = removable.filter((entry) => entry.kind === 'note' || entry.kind === 'directive');
  if (memoryStale.length > 0 && existsSync(getMemoryPath(memoryRoot))) {
    removed += await withProjectMemoryLock(memoryRoot, async () => {
      const memory = await loadProjectMemory(memoryRoot);
      if (!memory) return 0;
      let count = 0;
      for (const entry of memoryStale) {
        if (entry.kind === 'note') {
          const before = memory.customNotes.length;
          memory.customNotes = memory.customNotes.filter((note) => noteElementId(note) !== entry.id);
          count += before - memory.customNotes.length;
        } else {
          const before = memory.userDirectives.length;
          memory.userDirectives = memory.userDirectives.filter((directive) => directiveBundleId(directive) !== entry.id);
          count += before - memory.userDirectives.length;
        }
      }
      if (count > 0) await saveProjectMemory(memoryRoot, memory);
      return count;
    });
  }
  for (const entry of removable) {
    try {
      if (entry.kind === 'wiki' && deletePage(projectRoot, `${entry.id}.md`)) removed++;
      if (entry.kind === 'skill') {
        const target = fileOf(projectRoot, entry);
        if (target !== undefined && existsSync(target)) {
          unlinkSync(target);
          removed++;
        }
      }
    } catch (error) {
      // A file the system refuses to remove stays: it is spared, so the journal still counts it as this import's element.
      spared.add(keyOf(entry));
      const label = entry.kind === 'skill' ? `skill ${String(entry.location)}` : `wiki page ${entry.id}.md`;
      warnings.push(`${label} was not removed: ${(error as Error).message}`);
    }
  }
  return { removed, spared };
}

/**
 * Why a bundle cannot be read as elements: a malformed concept, a skill location outside the skill folders, or a wiki page without
 * frontmatter. Undefined when it can be read. The sync checks this before it writes any conflict copy.
 */
export function unreadableReason(files: Map<string, string>): string | undefined {
  try {
    const elements = elementsOf(files);
    for (const element of elements) if (element.kind === 'skill') skillSegmentsOf(element.meta.location);
    for (const element of elements) if (element.kind === 'wiki') historyOfPage(element);
    for (const element of elements) if (element.kind === 'claim') checkClaim(element);
    const unframed = elements.find((element) => element.kind === 'wiki' && !element.meta.frontmatter);
    return unframed ? `wiki page ${unframed.id} has no frontmatter` : undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

/**
 * Imports a bundle into the project. Returns the report; the CLI prints it. Every check that can refuse the bundle, or part of it, runs
 * before the first write, so a refused import leaves the project as it was.
 */
export async function importMemoryBundle(options: ImportOptions): Promise<ImportReport> {
  const { projectRoot, files } = options;
  const dryRun = options.dryRun === true;
  const lint = lintBundle(files);
  const empty = { written: 0, unchanged: 0, wouldWrite: 0, removed: null, failed: [] as BundleElement[], warnings: [] as string[], lint };
  // A refused memory location is checked first, dry run included: nothing of the project is read or written when it is refused.
  let memoryRoot: string;
  try {
    memoryRoot = projectMemoryRootOf(projectRoot);
  } catch (error) {
    return { ...empty, code: 2, refused: (error as Error).message };
  }
  if (lint.code === 2) {
    const critical = lint.issues.filter((issue) => issue.severity === 'critical').map((issue) => `${issue.code} ${issue.path}`);
    return { ...empty, code: 2, refused: `bundle refused by lint: ${critical.join('; ')}` };
  }

  const unreadable = unreadableReason(files);
  if (unreadable !== undefined) return { ...empty, code: 2, refused: `bundle unreadable: ${unreadable}` };
  const checkout = skillCheckoutOf(projectRoot);
  if (checkout === null) return { ...empty, code: 2, refused: `the checkout of ${projectRoot} cannot be read from git; nothing was imported` };
  const elements = elementsOf(files);

  const root = rootIndexData(files);
  const bundleId = typeof root?.bundle_id === 'string' ? root.bundle_id : '';
  // The journal, the conflict copies and the events database are in the memory's .omc, where the observer writes the observations.
  const memoryOmc = memoryOmcRootOf(projectRoot);
  const warnings: string[] = [];
  const failed: BundleElement[] = [];
  // A skill whose location goes through a symbolic link is skipped with a warning before anything is written; the rest of the bundle imports.
  const writable = elements.filter((element) => {
    if (element.kind !== 'skill') return true;
    try {
      skillPathOf(projectRoot, element.meta.location);
      return true;
    } catch (error) {
      warnings.push(`skill ${String(element.meta.location)} was not imported: ${(error as Error).message}`);
      return false;
    }
  });
  const byKind = (kinds: string[]) => writable.filter((element) => kinds.includes(element.kind));
  // Checked before any write, dry run included, so a refused bundle leaves the project and the report alike.
  try {
    assertBundleNotBlacklisted(projectRoot, writable);
  } catch (error) {
    return { ...empty, code: 2, refused: (error as Error).message };
  }
  // The deletion markers are read now, for the claims with a deletion tracked here: an unreadable file refuses the bundle before anything is written.
  let sharedMarkers: Map<string, string> | null;
  try {
    sharedMarkers = claimDeletionsTrackedHere(projectRoot) ? readMarkers(markersFileOf(projectRoot, 'project')) : null;
    for (const key of options.restoredKeys ?? []) sharedMarkers?.delete(key);
  } catch (error) {
    return { ...empty, code: 2, refused: `deletion markers cannot be read: ${(error as Error).message}` };
  }

  const outcome = new Map<string, Outcome>();
  const kept: KeptLocal[] = [];
  // The versions before the writes: the journal adopts a page only when nobody changed it since this import last wrote it.
  const before = dryRun ? new Map<string, string | null>() : await localVersions(projectRoot);
  const memory = await importMemoryElements(memoryRoot, byKind(['note', 'directive']), dryRun, kept);
  if (memory.warning !== undefined) warnings.push(memory.warning);
  for (const [key, value] of memory.outcome) outcome.set(key, value);
  for (const [key, value] of importWikiElements(projectRoot, byKind(['wiki']), dryRun, kept, warnings)) outcome.set(key, value);
  const claimsShared = claimsSharedHere(projectRoot);
  for (const [key, value] of importClaimElements(projectRoot, byKind(['claim']), dryRun, kept, warnings, sharedMarkers, claimsShared)) outcome.set(key, value);
  for (const [key, value] of importFileElements(projectRoot, byKind(['skill', 'notepad']), dryRun, kept, warnings, failed)) outcome.set(key, value);
  for (const [key, value] of importEventElements(memoryOmc, byKind(['observation', 'summary']), dryRun, warnings)) outcome.set(key, value);
  // A kept element is not replaced. Its bundle version goes to the conflicts folder, as the sync keeps it, and the warning names it.
  for (const { label, reason } of kept) warnings.push(`${label} was not replaced: ${reason}; the bundle's version is in state/memory-sync/conflicts/`);
  if (!dryRun && kept.length > 0) {
    const texts = conceptTextsOf(files);
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const conflictDir = join(memoryOmc, 'state', 'memory-sync', 'conflicts');
    mkdirSync(conflictDir, { recursive: true });
    for (const { key } of kept) atomicWriteFileSync(join(conflictDir, copyName(stamp, bundleId || 'import', 'incoming', key)), texts.get(key) ?? '');
  }

  const results = [...outcome.values()];
  const written = results.filter((value) => value !== 'unchanged').length;
  const unchanged = results.length - written;

  const journal = readJournal(memoryOmc);
  // A skill entry is keyed with its checkout: an entry of another checkout is neither this checkout's nor changed by this import.
  const journalled = new Map((journal[bundleId] ?? []).map((entry) => [journalKeyOf(entry, checkoutOfEntry(entry)), entry] as const));
  const ownKeyOf = (element: BundleElement): string => journalKeyOf(element, checkout);
  // A skill the earlier import wrote at another location: its old file is kept and no longer tracked, so a prune never removes it.
  for (const element of elements) {
    const prior = journalled.get(ownKeyOf(element))?.location;
    if (element.kind === 'skill' && prior !== undefined && prior !== String(element.meta.location) && existsSync(join(projectRoot, prior))) {
      warnings.push(`skill ${prior} moved to ${String(element.meta.location)} in the bundle: the file at ${prior} is kept and a prune will not remove it`);
    }
  }
  // The same for a location that differs from a bundle location only in letter case: its key is another one, so the loop above does not reach it.
  const presentKeys = new Set(elements.map(keyOf));
  const presentSkillLocations = elements.filter((element) => element.kind === 'skill').map((element) => String(element.meta.location));
  for (const entry of journalled.values()) {
    const prior = entry.location;
    if (entry.kind !== 'skill' || checkoutOfEntry(entry) !== checkout || prior === undefined || presentKeys.has(keyOf(entry))) continue;
    const twin = presentSkillLocations.find((location) => location !== prior && location.toLowerCase() === prior.toLowerCase());
    if (twin !== undefined && existsSync(join(projectRoot, prior)) && !isSameFile(join(projectRoot, prior), join(projectRoot, twin))) {
      warnings.push(`skill ${prior} moved to ${twin} in the bundle: the file at ${prior} is kept and a prune will not remove it`);
    }
  }
  if (dryRun) return { ...empty, code: warnings.length > 0 ? 1 : 0, written: 0, unchanged, wouldWrite: written, warnings, lint };
  // The versions after the writes, read back from the project, so the journal records what is on disk and not the bundle's text.
  const after = await localVersions(projectRoot);

  // The journal keeps the elements this import created, and the ones it wrote over an element it had written before and that nobody changed
  // since. An element the import left as it was, or that someone changed before this import, keeps the entry it had.
  const owned = new Map(journalled);
  for (const element of elements) {
    if (!PRUNABLE.has(element.kind)) continue;
    const id = keyOf(element);
    const key = ownKeyOf(element);
    const how = outcome.get(id);
    const adopt = how === 'created' || (how === 'updated' && owned.has(key) && owned.get(key)?.version === before.get(id));
    const version = after.get(id);
    // A key with no version after the write (shared by two elements, or gone) is not journaled: the journal claims only files it can tell apart.
    if (!adopt || typeof version !== 'string') continue;
    // A wiki page is journaled only when the text on disk is the text this import wrote: a change made between the write and this read-back is
    // not the import's element, and a prune must not remove it. Both sides are compared with CRLF read as LF, as the wiki reads a page.
    if (element.kind === 'wiki') {
      const onDisk = readPage(projectRoot, `${element.id}.md`)?.content;
      if (onDisk?.replace(/\r\n/g, '\n') !== element.body.replace(/\r\n/g, '\n')) continue;
    }
    // A skill is journaled only when the file on disk is the bundle's element: the same text and the same location. A key can name another file
    // (an own `a--b-2.md` holds the id of a bundle's `a--b.md`), and a journaled entry for that file would make a prune remove it.
    if (element.kind === 'skill' && version !== versionOf(element)) continue;
    owned.set(key, {
      kind: element.kind,
      id: element.id,
      version,
      ...(element.kind === 'skill' ? { location: String(element.meta.location), checkout } : {}),
    });
  }

  let removed: number | null = null;
  let pruneRefused: string | undefined;
  if (options.prune === true) {
    if (root?.complete !== true) pruneRefused = 'bundle is not complete';
    else if (root.corpus_digest !== corpusDigest(files)) pruneRefused = 'corpus digest does not match the concept files';
    else if (elements.length === 0) pruneRefused = 'bundle has no concepts';
  }
  if (options.prune === true && pruneRefused === undefined) {
    const present = new Set(elements.map(keyOf));
    // The files the bundle holds: a stale file that is one of them under another name, on a case-insensitive file system, is spared.
    const presentPaths = elements.flatMap((element) => {
      const path = fileOf(projectRoot, { kind: element.kind, id: element.id, location: element.meta.location });
      return path === undefined ? [] : [path];
    });
    // A prune removes only what this checkout's import created: another checkout's skill entries are not stale here.
    const stale = [...owned.values()].filter(
      (entry) => PRUNABLE.has(entry.kind) && (entry.kind !== 'skill' || checkoutOfEntry(entry) === checkout) && !present.has(keyOf(entry)),
    );
    const result = await removeStaleElements(projectRoot, memoryRoot, stale, presentPaths, presentSkillLocations, warnings);
    removed = result.removed;
    for (const entry of stale) {
      if (!result.spared.has(keyOf(entry))) owned.delete(journalKeyOf(entry, checkoutOfEntry(entry)));
    }
  }
  if (bundleId !== '') writeJournal(memoryOmc, { ...journal, [bundleId]: [...owned.values()] });

  return {
    code: pruneRefused !== undefined || warnings.length > 0 ? 1 : 0,
    pruneRefused,
    written,
    unchanged,
    wouldWrite: 0,
    removed,
    failed,
    warnings,
    lint,
  };
}
