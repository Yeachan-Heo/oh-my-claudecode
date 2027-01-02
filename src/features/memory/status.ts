/**
 * Memory status of a project: the switches, the places the memory lives in, the counts, the state of each store of the
 * register (stores.ts), and what is missing with the effect of each gap. It only reads: it creates no file, directory or lock. It never returns a storage key, a digest, an embedding
 * key or entry text; a wiki page waiting for consent is named by its file name, any other entry by its kind.
 *
 * The switches and the runtime markers (CLAUDE_PLUGIN_ROOT, CLAUDE_CODE_SESSION_ID) come from `env`. The places follow the
 * rules of the commands, which read OMC_HOME and OMC_STATE_DIR from the process environment.
 */

import { accessSync, closeSync, constants, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { loadSqliteEngine } from '../../../scripts/lib/sqlite-engine.mjs';
import {
  memorySwitch,
  SWITCH_VARIABLES,
  type MemorySwitchName,
  type RecallMode,
} from '../../../scripts/lib/memory-switch.cjs';
import { eligibleItemsOf, wikiFilesOf, type WikiFile } from '../../hooks/memory-recall/candidates.js';
import { globalIndexPath, globalWikiDir, memoryIndexPath } from '../../hooks/wiki/memory-index.js';
import { getWikiDir, listPages } from '../../hooks/wiki/storage.js';
import { resolveMemoryLocation } from '../../lib/memory-location.js';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { approvalStorePath, approvedHashesOf, type ApprovedHashes } from './approvals.js';
import { globalWikiOf } from './global.js';
import { listProjects, projectRegistryPath, type ProjectEntry } from './projects.js';
import { MEMORY_STORES, type MemoryStore, type Rule, type StoreScope } from './stores.js';
import { notReviewedListGapOf } from './transition.js';

// The switches in the order of SWITCH_VARIABLES, which lists the variable of each switch in the order of memory-switch.cjs.
const SWITCH_NAMES: readonly MemorySwitchName[] = ['memory', 'index', 'recall', 'recallSearch', 'history', 'offRecord', 'capture'];

export type MemoryGapId = 'location' | 'switch' | 'sqlite' | 'index' | 'plugin' | 'session' | 'registry' | 'approvals' | 'library' | 'not-reviewed';

/** A missing piece: what is missing, and what that does to the memory. */
export interface MemoryGap {
  readonly id: MemoryGapId;
  readonly detail: string;
  readonly effect: string;
}

export interface MemorySwitchStatus {
  readonly name: MemorySwitchName;
  readonly variable: string;
  readonly value: boolean | RecallMode;
}

export interface MemoryPlaces {
  /** The wiki directory the commands read; null when the directory has no memory location. */
  readonly wiki: string | null;
  /** The derived index file; null when the directory has no memory location. */
  readonly index: string | null;
  readonly approvals: string;
  readonly projects: string;
  readonly globalWiki: string;
  /** The shared ~/.omc, which is reported and never read as project memory; null when there is none. */
  readonly sharedLegacy: string | null;
}

/** A derived index file: its path, whether it exists, and its size in bytes when it exists and can be measured. */
export interface MemoryIndexFile {
  readonly path: string;
  readonly present: boolean;
  readonly bytes: number | null;
}

export interface MemoryCounts {
  readonly wikiPages: number | null;
  readonly projects: number | null;
  readonly consentedProjects: number | null;
  /**
   * The items automatic prompts could show under OMC_MEMORY=1 that no approval of this computer covers: a wiki page by its file name,
   * any other item by its kind (claim, directive or note). The list eligibleItemsOf gives. Null when the approvals cannot be read.
   */
  readonly waitingForConsent: string[] | null;
  /** Pages of the global library; null when OMC_MEMORY is off or the directory has no memory location. */
  readonly globalWikiPages: number | null;
  /** The library pages waiting for consent, by file name: a library page waits until its approval names its current bytes. */
  readonly waitingForConsentGlobal: string[] | null;
}

/**
 * What a store holds in its places. `present` counts the items of its folders (the top-level files and folders; a file counts as
 * one); `empty` has none; `no-location` means the directory has no memory location, so the store has no place there; `unreadable`
 * gives the reason the store cannot be read, which names a file and never its text.
 */
export type StoreContent =
  | { readonly kind: 'present'; readonly items: number; readonly places: readonly string[] }
  | { readonly kind: 'empty'; readonly places: readonly string[] }
  | { readonly kind: 'no-location'; readonly reason: string }
  | { readonly kind: 'unreadable'; readonly reason: string };

/** The state of one store of the register: its content, or, when its switch is off, the switch and the content it still has. */
export type MemoryStoreState =
  | StoreContent
  | { readonly kind: 'disabled'; readonly switch: string; readonly content: StoreContent };

export interface MemoryStoreStatus {
  readonly id: string;
  readonly scope: StoreScope;
  /** The consent rule of the store, or none with its reason, as the register gives it. */
  readonly consent: Rule;
  readonly state: MemoryStoreState;
}

export interface MemoryStatus {
  readonly switches: readonly MemorySwitchStatus[];
  readonly places: MemoryPlaces;
  readonly indexPresent: boolean;
  /** The index of the global library, which `omc memory index` refreshes with the project index. */
  readonly libraryIndex: MemoryIndexFile;
  readonly counts: MemoryCounts;
  readonly stores: readonly MemoryStoreStatus[];
  readonly gaps: readonly MemoryGap[];
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isBlank(value: string | undefined): boolean {
  return value === undefined || value.trim() === '';
}

/** The index file at `path`: whether it exists and how big it is. It only reads the file's size. */
function indexFileAt(path: string): MemoryIndexFile {
  if (!existsSync(path)) return { path, present: false, bytes: null };
  try {
    return { path, present: true, bytes: statSync(path).size };
  } catch {
    return { path, present: true, bytes: null };
  }
}

/**
 * The items automatic prompts could show under OMC_MEMORY=1 that no approval of this computer covers, by name: a page by its file name,
 * any other item by its kind. The list is the one eligibleItemsOf gives, the same one the session start and the recall use.
 */
async function waitingForConsentOf(root: string, approved: ApprovedHashes): Promise<{ project: string[]; global: string[] }> {
  const waiting = { project: [] as string[], global: [] as string[] };
  for (const item of await eligibleItemsOf(root, Date.now())) {
    const hashes = item.scope === 'global' ? approved.global : approved.project;
    if (hashes.get(item.approvable.entryId) === item.approvable.sha256) continue;
    waiting[item.scope].push(item.approvable.kind === 'page' ? item.approvable.entryId : item.approvable.kind);
  }
  return waiting;
}

/**
 * Whether a Claude Code settings file enables the OMC plugin: true or false, or null when the file exists and cannot be read.
 * A missing file enables nothing. An entry counts as the installer counts it: an enabled key that names oh-my-claudecode.
 */
function enablesOmcPlugin(file: string): boolean | null {
  if (!existsSync(file)) return false;
  let settings: unknown;
  try {
    settings = JSON.parse(readFileSync(file, 'utf-8'));
  } catch {
    return null;
  }
  const plugins = typeof settings === 'object' && settings !== null ? (settings as { enabledPlugins?: unknown }).enabledPlugins : undefined;
  if (typeof plugins !== 'object' || plugins === null || Array.isArray(plugins)) return false;
  return Object.entries(plugins as Record<string, unknown>)
    .some(([id, enabled]) => enabled === true && id.toLowerCase().includes('oh-my-claudecode'));
}

type PluginState = 'enabled' | 'absent' | 'unknown';

/**
 * Whether the OMC plugin runs the hooks. CLAUDE_PLUGIN_ROOT is set by Claude Code for its hooks and servers, and not in a
 * terminal, so an enabled entry in the user or project settings counts too. Unknown when a settings file cannot be read: then
 * nothing is claimed either way.
 */
function pluginStateOf(root: string, env: NodeJS.ProcessEnv): PluginState {
  if (!isBlank(env.CLAUDE_PLUGIN_ROOT)) return 'enabled';
  const states = [
    join(getClaudeConfigDir(), 'settings.json'),
    join(root, '.claude', 'settings.json'),
    join(root, '.claude', 'settings.local.json'),
  ].map(enablesOmcPlugin);
  if (states.includes(true)) return 'enabled';
  return states.includes(null) ? 'unknown' : 'absent';
}

/** The text of the reason a locate throws for a directory with no memory location (resolveMemoryLocation refuses it). */
const NO_LOCATION_REASON = 'Memory location refused';

/** The first 16 bytes of every SQLite database file. */
const SQLITE_HEADER = Buffer.from('SQLite format 3\u0000', 'latin1');

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** The state files whose readers take an empty file as no state: the recall and utility state, and a session summary. */
const EMPTY_STATE_FILE = /^(memory-recall|memory-utility|session-summary-.+)\.json$/;

/**
 * Throws when a JSON, JSONL or SQLite file cannot be parsed. The reason names the file and never its text, since a parser error
 * can quote the text of an entry.
 */
function checkFormat(file: string): void {
  if (file.endsWith('.json')) {
    const text = readFileSync(file, 'utf-8');
    if (text.trim() === '' && EMPTY_STATE_FILE.test(basename(file))) return;
    if (!isJson(text)) throw new Error(`not valid JSON: ${file}`);
  } else if (file.endsWith('.jsonl')) {
    // The readers pass over a line that does not parse (inbox.ts, session-replay.ts), and a run that died mid-append leaves a torn
    // last line. So a file is damaged only when a finished line exists and no line of the file parses.
    const lines = readFileSync(file, 'utf-8').split('\n');
    const finished = lines.slice(0, -1).some((line) => line.trim() !== '');
    if (finished && !lines.some((line) => line.trim() !== '' && isJson(line))) {
      throw new Error(`not valid JSON lines: ${file}`);
    }
  } else if (file.endsWith('.db') && statSync(file).size > 0) {
    const head = Buffer.alloc(SQLITE_HEADER.length);
    const fd = openSync(file, 'r');
    try {
      readSync(fd, head, 0, head.length, 0);
    } finally {
      closeSync(fd);
    }
    if (!head.equals(SQLITE_HEADER)) throw new Error(`not a SQLite database: ${file}`);
  }
}

/**
 * The items of one place: the top-level entries of a folder, or 1 for a file; 0 when the place does not exist. Throws when the place
 * cannot be read or a file of a known format is damaged.
 */
function itemsAt(place: string): number {
  let isDirectory: boolean;
  try {
    isDirectory = statSync(place).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  if (isDirectory) return readdirSync(place).length;
  accessSync(place, constants.R_OK);
  checkFormat(place);
  return 1;
}

/**
 * What a store holds in its places. A place that does not exist holds nothing. A place that cannot be read, or a damaged file in it,
 * makes the store unreadable; a project store in a directory with no memory location has no place at all, which is not damage.
 */
function contentOf(store: MemoryStore, root: string): StoreContent {
  let places: readonly string[];
  try {
    places = store.locate(root);
  } catch (error) {
    const reason = errorText(error);
    return reason.includes(NO_LOCATION_REASON) ? { kind: 'no-location', reason } : { kind: 'unreadable', reason };
  }
  try {
    const items = places.reduce((sum, place) => sum + itemsAt(place), 0);
    return items === 0 ? { kind: 'empty', places } : { kind: 'present', items, places };
  } catch (error) {
    return { kind: 'unreadable', reason: errorText(error) };
  }
}

/**
 * The state of one store of the register. A store whose switch is off names the switch and still reports what it holds: the switch
 * says the store is not written, not that its items are gone.
 */
function storeStateOf(store: MemoryStore, root: string, env: NodeJS.ProcessEnv): MemoryStoreState {
  const content = contentOf(store, root);
  const gate = store.switch;
  if (gate === undefined || gate.on(env[gate.variable])) return content;
  return { kind: 'disabled', switch: gate.variable, content };
}

/**
 * The memory status of the project at `root`. Each missing piece is a gap with its effect; a piece that cannot be read is a
 * gap too, so the status is returned whatever the state of the files.
 */
export async function memoryStatus(root: string, env: NodeJS.ProcessEnv = process.env): Promise<MemoryStatus> {
  const gaps: MemoryGap[] = [];
  const switches: MemorySwitchStatus[] = SWITCH_NAMES.map((name, index) => {
    const variable = SWITCH_VARIABLES[index];
    if (variable === undefined) throw new Error(`no variable for memory switch ${name}`);
    return { name, variable, value: memorySwitch(name, env) };
  });
  const memoryOn = memorySwitch('memory', env);
  const indexOn = memorySwitch('index', env);

  const location = resolveMemoryLocation(root, env);
  if (!memoryOn) {
    gaps.push({
      id: 'switch',
      detail: 'OMC_MEMORY is not 1',
      effect: 'Only the switches set one by one are on, and the memory is read from the location it had before OMC_MEMORY.',
    });
  } else if (!location.ok) {
    gaps.push({
      id: 'location',
      detail: location.reason,
      effect: 'Memory commands and hooks read and write nothing for this directory.',
    });
  }

  const resolvable = !memoryOn || location.ok;
  const wikiDir = resolvable ? getWikiDir(root) : null;
  const indexPath = resolvable ? memoryIndexPath(root) : null;
  const indexPresent = indexPath !== null && existsSync(indexPath);
  if (indexOn && indexPath !== null && !indexPresent) {
    gaps.push({
      id: 'index',
      detail: `no index file at ${indexPath}`,
      effect: 'Automatic recall finds nothing from the index until it is built; the session start or `omc memory index` builds it.',
    });
  }

  const engine = loadSqliteEngine();
  if (engine.Database === null) {
    gaps.push({
      id: 'sqlite',
      detail: engine.reason ?? 'no SQLite engine with FTS5 is available',
      effect: 'No index: `omc memory index` and `omc memory search` fail with exit code 1, and automatic recall from the index finds nothing.',
    });
  }
  const plugin = pluginStateOf(root, env);
  if (plugin === 'absent') {
    gaps.push({
      id: 'plugin',
      detail: 'CLAUDE_PLUGIN_ROOT is not set and no Claude Code settings enable the OMC plugin',
      effect: 'The Claude Code hooks do not run: no automatic recall before a prompt and no index refresh at session start. The commands still work.',
    });
  } else if (plugin === 'unknown') {
    gaps.push({
      id: 'plugin',
      detail: 'a Claude Code settings file cannot be read, so the OMC plugin cannot be checked',
      effect: 'Whether the Claude Code hooks run cannot be told from here. The commands still work.',
    });
  }
  if (isBlank(env.CLAUDE_CODE_SESSION_ID)) {
    gaps.push({
      id: 'session',
      detail: 'CLAUDE_CODE_SESSION_ID is not set',
      effect: 'Off-record set in an earlier turn cannot be matched to this run, so it does not block memory writes or remote lookups; `omc: remember` does not mark the turn.',
    });
  }

  let projects: ProjectEntry[] | null = null;
  try {
    projects = listProjects();
  } catch (error) {
    gaps.push({
      id: 'registry',
      detail: errorText(error),
      effect: 'Consent cannot be read: other projects are not searched, and no entry is approved until the registry is repaired or removed.',
    });
  }

  // The library is read under OMC_MEMORY=1 only, like the consent of its pages. A library that cannot be read is a gap of its
  // own: its counts stay unknown, and the rest of the status is still returned.
  let globalWikiPages: number | null = null;
  let libraryFiles: WikiFile[] | null = null;
  if (memoryOn && resolvable) {
    try {
      const library = globalWikiOf(root);
      globalWikiPages = listPages(library).length;
      libraryFiles = wikiFilesOf(library);
    } catch (error) {
      gaps.push({
        id: 'library',
        detail: errorText(error),
        effect: 'The global library cannot be read: its page count and the pages waiting for consent in it are unknown, and its pages are not offered until it is repaired.',
      });
    }
  }
  // The not-reviewed list is read under OMC_MEMORY=1 only, like the consent it shows. A list that cannot be read or written is a gap.
  if (memoryOn && resolvable) {
    const list = notReviewedListGapOf();
    if (list !== null) gaps.push({ id: 'not-reviewed', ...list });
  }
  let waiting: string[] | null = null;
  let waitingGlobal: string[] | null = null;
  if (resolvable) {
    try {
      // Consent is asked only under OMC_MEMORY=1: without it the recall hook shows no item that waits for one.
      if (memoryOn) {
        const pending = await waitingForConsentOf(root, approvedHashesOf(root));
        waiting = pending.project;
        waitingGlobal = libraryFiles === null ? null : pending.global;
      } else {
        waiting = [];
        waitingGlobal = [];
      }
    } catch (error) {
      gaps.push({
        id: 'approvals',
        detail: errorText(error),
        effect: 'Approvals or the memory entries cannot be read: the waiting entries are unknown, and no entry is shown as approved until they are repaired or removed.',
      });
    }
  }

  return {
    switches,
    places: {
      wiki: wikiDir,
      index: indexPath,
      approvals: approvalStorePath(),
      projects: projectRegistryPath(),
      globalWiki: globalWikiDir(),
      sharedLegacy: location.ok ? location.sharedLegacy : null,
    },
    indexPresent,
    libraryIndex: indexFileAt(globalIndexPath()),
    counts: {
      wikiPages: wikiDir === null ? null : listPages(root).length,
      projects: projects === null ? null : projects.length,
      consentedProjects: projects === null ? null : projects.filter((project) => project.consent).length,
      waitingForConsent: waiting,
      globalWikiPages,
      waitingForConsentGlobal: waitingGlobal,
    },
    stores: MEMORY_STORES.map((store) => ({
      id: store.id,
      scope: store.scope,
      consent: store.consent,
      state: storeStateOf(store, root, env),
    })),
    gaps,
  };
}
