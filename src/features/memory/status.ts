/**
 * Memory status of a project: the switches, the places the memory lives in, the counts, and what is missing with the effect
 * of each gap. It only reads: it creates no file, directory or lock. It never returns a storage key, a digest, an embedding
 * key or entry text; an entry waiting for consent is named by its file name.
 *
 * The switches and the runtime markers (CLAUDE_PLUGIN_ROOT, CLAUDE_CODE_SESSION_ID) come from `env`. The places follow the
 * rules of the commands, which read OMC_HOME and OMC_STATE_DIR from the process environment.
 */

import { existsSync } from 'node:fs';
import { loadSqliteEngine } from '../../../scripts/lib/sqlite-engine.mjs';
import {
  memorySwitch,
  SWITCH_VARIABLES,
  type MemorySwitchName,
  type RecallMode,
} from '../../../scripts/lib/memory-switch.cjs';
import { sha256Of } from '../../hooks/memory-recall/candidates.js';
import { globalWikiDir, memoryIndexPath } from '../../hooks/wiki/memory-index.js';
import { getWikiDir, hasActiveLifecycle, listPages, readAllPages } from '../../hooks/wiki/storage.js';
import { resolveMemoryLocation } from '../../lib/memory-location.js';
import { approvalStorePath, isApproved } from './approvals.js';
import { listProjects, projectRegistryPath, type ProjectEntry } from './projects.js';

// The switches in the order of SWITCH_VARIABLES, which lists the variable of each switch in the order of memory-switch.cjs.
const SWITCH_NAMES: readonly MemorySwitchName[] = ['memory', 'index', 'recall', 'recallSearch', 'history', 'offRecord', 'capture'];

export type MemoryGapId = 'location' | 'switch' | 'sqlite' | 'index' | 'plugin' | 'session' | 'registry' | 'approvals';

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

export interface MemoryCounts {
  readonly wikiPages: number | null;
  readonly projects: number | null;
  readonly consentedProjects: number | null;
  /** File names of the wiki pages that have a recall text no approval covers. Null when the approvals cannot be read. */
  readonly waitingForConsent: string[] | null;
}

export interface MemoryStatus {
  readonly switches: readonly MemorySwitchStatus[];
  readonly places: MemoryPlaces;
  readonly indexPresent: boolean;
  readonly counts: MemoryCounts;
  readonly gaps: readonly MemoryGap[];
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isBlank(value: string | undefined): boolean {
  return value === undefined || value.trim() === '';
}

/** The entries that automatic prompts could show: live wiki pages with a recall text, and not approved for this project. */
function waitingForConsent(root: string): string[] {
  const waiting: string[] = [];
  for (const page of readAllPages(root)) {
    const { frontmatter } = page;
    const summary = frontmatter.recall_summary?.trim() ?? '';
    if (frontmatter.recall !== true || summary === '' || frontmatter.conflicted || !hasActiveLifecycle(page)) continue;
    if (!isApproved(root, page.filename, sha256Of(summary))) waiting.push(page.filename);
  }
  return waiting;
}

/**
 * The memory status of the project at `root`. Each missing piece is a gap with its effect; a piece that cannot be read is a
 * gap too, so the status is returned whatever the state of the files.
 */
export function memoryStatus(root: string, env: NodeJS.ProcessEnv = process.env): MemoryStatus {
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
  if (isBlank(env.CLAUDE_PLUGIN_ROOT)) {
    gaps.push({
      id: 'plugin',
      detail: 'CLAUDE_PLUGIN_ROOT is not set',
      effect: 'The Claude Code hooks do not run: no automatic recall before a prompt and no index refresh at session start. The commands still work.',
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

  let waiting: string[] | null = null;
  if (resolvable) {
    try {
      waiting = waitingForConsent(root);
    } catch (error) {
      gaps.push({
        id: 'approvals',
        detail: errorText(error),
        effect: 'Approvals cannot be read: no entry is shown as approved until the approval store is repaired or removed.',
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
    counts: {
      wikiPages: wikiDir === null ? null : listPages(root).length,
      projects: projects === null ? null : projects.length,
      consentedProjects: projects === null ? null : projects.filter((project) => project.consent).length,
      waitingForConsent: waiting,
    },
    gaps,
  };
}
