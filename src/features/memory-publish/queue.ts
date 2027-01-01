/**
 * The memory publish queue. A stored wiki page or a new project note becomes one JSON file under
 * `<memory state root>/state/memory-publish/queue/` (see publishQueueDir), named `<ms>-<random>.json`. The file lists the sinks that still have to receive it.
 * Hook processes are short, so the queue lives on disk: an entry outlives the process that wrote it. Each file is written through a
 * temporary file and a rename, so a drain never reads half an entry. Publishing is off unless `OMC_MEMORY_PUBLISH=1`.
 */
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { memoryStateRoot } from '../../lib/memory-location.js';
import { writeOrigin } from '../../lib/write-origin.js';
import { repoOf } from '../../../scripts/lib/auto-check-config.mjs';
import { startPublishDrain } from './drainer.js';
import { allowedSinks, outwardEntry } from './guard.js';

export const PUBLISH_SINK_NAMES = ['obsidian', 'gbrain', 'notion'] as const;
export type PublishSinkName = (typeof PUBLISH_SINK_NAMES)[number];

/** Entries kept on disk per project. Past this the oldest entry is dropped and the drop is logged. */
export const PUBLISH_QUEUE_MAX = 1000;

/** The sources prefix of a wiki page imported from gbrain: `import:gbrain:<digest>` (src/features/memory-bundle/gbrain-import.ts). */
export const GBRAIN_IMPORT_SOURCE_PREFIX = 'import:gbrain:';

const QUEUE_FILE = /^\d{13}-[0-9a-f]{12}\.json$/;

export interface PublishEntry {
  /** Absolute root of the project the item belongs to. */
  project: string;
  /** Key of the item in its project: a wiki filename such as `auth.md`, or `note-<digest>` for a project note. */
  key: string;
  kind: 'wiki' | 'note';
  title: string;
  /** The Markdown body, without frontmatter. */
  body: string;
  tags: string[];
  sources: string[];
  /** ISO time the item was stored. */
  created: string;
  /**
   * Absolute directory the item was queued from. The external switch of that directory holds its sends (see allowedSinks). Entries queued
   * before this field existed have none: they count from the project root.
   */
  cwd?: string;
  /** Sinks that still have to receive the entry. */
  sinks: PublishSinkName[];
  /** The Notion page this entry is writing: set once its first block batch is due, cleared when every block is in (see notion.ts). */
  notionPage?: string;
}

/**
 * Whether publishing is on for a project: `OMC_MEMORY_PUBLISH=1` and neither the project nor its main repository is in
 * `OMC_MEMORY_PUBLISH_EXCLUDE` (a path or a name). A linked worktree is excluded with the repository it belongs to.
 */
export function publishEnabled(project: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.OMC_MEMORY_PUBLISH !== '1') return false;
  const excluded = (env.OMC_MEMORY_PUBLISH_EXCLUDE ?? '').split(',').map(part => part.trim()).filter(Boolean);
  return ![project, repoOf(project).key].some(path => excluded.includes(path) || excluded.includes(basename(path)));
}

/** The sinks whose own switch is on. */
export function enabledSinks(env: NodeJS.ProcessEnv = process.env): PublishSinkName[] {
  const sinks: PublishSinkName[] = [];
  if ((env.OMC_MEMORY_PUBLISH_OBSIDIAN_VAULT ?? '').trim() !== '') sinks.push('obsidian');
  if (env.OMC_MEMORY_PUBLISH_GBRAIN === '1') sinks.push('gbrain');
  if (env.OMC_MEMORY_PUBLISH_NOTION === '1') sinks.push('notion');
  return sinks;
}

/** The project part of a sink key, folder or slug: the project name plus 8 hex digits of its full path, so two projects with one name stay apart. */
export function projectSegment(project: string): string {
  const name = basename(project).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'project';
  return `${name}-${createHash('sha256').update(project).digest('hex').slice(0, 8)}`;
}

/**
 * The queue of a project. With OMC_MEMORY=1 it is in the memory state root of the project (see memoryStateRoot): getOmcRoot would share one
 * queue between every folder outside git and every bare repository.
 */
export function publishQueueDir(project: string, env: NodeJS.ProcessEnv = process.env): string {
  return join(memoryStateRoot(project, env), 'state', 'memory-publish', 'queue');
}

/** The queue file names of a project, oldest first. */
export function listPublishQueue(project: string, env: NodeJS.ProcessEnv = process.env): string[] {
  let names: string[];
  try {
    names = readdirSync(publishQueueDir(project, env));
  } catch {
    return [];
  }
  return names.filter(name => QUEUE_FILE.test(name)).sort();
}

/** The entry in one queue file, or null when the file is not an entry. */
export function readPublishEntry(dir: string, name: string): PublishEntry | null {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, name), 'utf8')) as Partial<PublishEntry>;
    if (typeof parsed.key !== 'string' || typeof parsed.project !== 'string' || !Array.isArray(parsed.sinks)) return null;
    return parsed as PublishEntry;
  } catch {
    return null;
  }
}

let lastStamp = 0;

/** Strictly increasing millisecond stamp within this process, so names sort in the order of their writes. */
function nextStamp(): string {
  lastStamp = Math.max(Date.now(), lastStamp + 1);
  return String(lastStamp).padStart(13, '0');
}

function trimQueue(dir: string): void {
  const names = readdirSync(dir).filter(name => QUEUE_FILE.test(name)).sort();
  for (const name of names.slice(0, Math.max(0, names.length - PUBLISH_QUEUE_MAX))) {
    rmSync(join(dir, name), { force: true });
    console.error(`[memory-publish] queue full (${PUBLISH_QUEUE_MAX} entries), dropped the oldest entry ${name}`);
  }
}

/**
 * The sinks an entry goes to. A page imported from gbrain is not sent back to gbrain, the brain it came from; the other sinks still
 * receive it.
 */
export function sinksFor(entry: Pick<PublishEntry, 'sources'>, sinks: PublishSinkName[]): PublishSinkName[] {
  const fromGbrain = entry.sources.some(source => source.startsWith(GBRAIN_IMPORT_SOURCE_PREFIX));
  return fromGbrain ? sinks.filter(sink => sink !== 'gbrain') : sinks;
}

/**
 * Queues entries for the sinks that are switched on. Nothing is written when publishing is off, the project is excluded or no sink
 * is on. `cwd` is the directory the items are written from; it is kept on each entry, and its external switch decides which sinks
 * the entry names. Absent: the write origin (see writeOrigin). A failed queue write is logged and never reaches the caller: the page or note
 * is already stored.
 */
export function enqueuePublish(
  project: string,
  entries: Omit<PublishEntry, 'sinks'>[],
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = writeOrigin(),
): void {
  const sinks = enabledSinks(env);
  if (entries.length === 0 || sinks.length === 0 || !publishEnabled(project, env)) return;
  try {
    const dir = publishQueueDir(project, env);
    const allowed = allowedSinks(project, sinks, cwd);
    let queued = 0;
    for (const raw of entries) {
      const targets = sinksFor(raw, allowed);
      if (targets.length === 0) continue;
      const entry = outwardEntry(project, raw, env);
      if (entry === null) {
        console.error(`[memory-publish] held back ${raw.key}: it must not leave this computer`);
        continue;
      }
      mkdirSync(dir, { recursive: true });
      const name = `${nextStamp()}-${randomBytes(6).toString('hex')}.json`;
      atomicWriteFileSync(join(dir, name), `${JSON.stringify({ ...entry, cwd, sinks: targets })}\n`);
      queued += 1;
    }
    if (queued === 0) return;
    trimQueue(dir);
    startPublishDrain(project, env);
  } catch (error) {
    console.error(`[memory-publish] could not queue ${entries.length} entries: ${error instanceof Error ? error.message : 'unknown error'}`);
  }
}

export interface ProjectNote {
  timestamp: number;
  source: string;
  category: string;
  content: string;
}

/** The key of a project note: a digest of the note, so the same note always gets the same key. */
export function projectNoteKey(note: ProjectNote): string {
  return `note-${createHash('sha256').update(`${note.timestamp}\n${note.source}\n${note.category}\n${note.content}`).digest('hex').slice(0, 16)}`;
}

/** A project note as the publish queue sees it. */
export function projectNoteEntry(project: string, note: ProjectNote): Omit<PublishEntry, 'sinks'> {
  return {
    project,
    key: projectNoteKey(note),
    kind: 'note',
    title: note.content.split('\n')[0].slice(0, 120) || note.category,
    body: note.content,
    tags: [note.category],
    sources: [note.source],
    created: Number.isFinite(note.timestamp) ? new Date(note.timestamp).toISOString() : '',
  };
}
