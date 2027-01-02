import { createHash } from 'crypto';
import { existsSync, readdirSync, realpathSync } from 'fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { readTranscript, type TranscriptEntry } from '../../../scripts/lib/transcript-reader.mjs';
import { resolveToWorktreeRoot, validateWorkingDirectory } from '../../lib/worktree-paths.js';
import { trustedDirectory } from '../../lib/trusted-directory.js';
import { buildAllProjectTargets, buildCurrentProjectTargets } from './index.js';
import { uniqueSortedTargets } from '../session-targets.js';

// Shared by the omc session transcript commands: finds a session transcript, loads it with its subagent transcripts,
// groups the entries into records (one JSONL line each) and leaves out rows that repeat after a compaction.

export interface LoggerLike {
  log: (message?: unknown) => void;
  error: (message?: unknown) => void;
}

export interface TranscriptScope {
  workingDirectory?: string;
  project?: string;
}

export interface SessionTranscriptRef {
  sessionId: string;
  file: string;
}

export interface TranscriptRecord {
  agent: string | null;
  isSidechain: boolean;
  ts: string | null;
  model: string | null;
  messageId: string | null;
  usage: Record<string, unknown> | null;
  entries: TranscriptEntry[];
}

export type Lookup = { ok: true; ref: SessionTranscriptRef } | { ok: false; message: string };

export const SUBAGENT_TOOLS: ReadonlySet<string> = new Set(['Agent', 'Task']);

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// Runs a command body; a thrown error is printed and turns into exit code 1.
export async function runSessionCommand(logger: LoggerLike, body: () => Promise<number>): Promise<number> {
  try {
    return await body();
  } catch (error) {
    logger.error(messageOf(error));
    return 1;
  }
}

// Epoch milliseconds of a timestamp; a missing or unreadable one sorts as 0 so the order stays deterministic.
export function timeOf(ts: string | null): number {
  const value = ts === null ? Number.NaN : Date.parse(ts);
  return Number.isFinite(value) ? value : 0;
}

function unknownScope(project: string): never {
  throw new Error(`Unknown project scope: ${project} (use current or all)`);
}

// The transcripts of the current project, found the way `omc session search` finds them: the worktree root, and also the
// directory the command runs in when it is below the root (Claude Code keeps a session under the encoded name of that directory).
// The directory is taken as the command gave it: validateWorkingDirectory returns the root for any directory of the same repository.
// Both paths are compared by their real paths, so a symlinked directory (macOS /var) is still found below the root.
function currentProjectTargets(workingDirectory?: string) {
  const root = resolveToWorktreeRoot(validateWorkingDirectory(workingDirectory));
  const directory = realPathOrSelf(resolve(trustedDirectory(), workingDirectory ?? '.'));
  const below = relative(realPathOrSelf(root), directory);
  const inside = below !== '' && below !== '..' && !below.startsWith(`..${sep}`) && !isAbsolute(below);
  return buildCurrentProjectTargets(root, inside ? [root, directory] : [root]);
}

function realPathOrSelf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

// Transcript files of the scope, one per session. The scope is the current project (default) or all projects.
export function listSessionTranscripts(scope: TranscriptScope): SessionTranscriptRef[] {
  const targets = uniqueSortedTargets(scope.project === undefined || scope.project === 'current'
    ? currentProjectTargets(scope.workingDirectory)
    : scope.project === 'all'
      ? buildAllProjectTargets()
      : unknownScope(scope.project));
  return targets
    .filter((target) => target.sourceType === 'project-transcript' && isSessionTranscript(target.filePath))
    .map((target) => ({ sessionId: basename(target.filePath, '.jsonl'), file: target.filePath }));
}

// A session is one <session id>.jsonl directly in the project directory. The subagent transcripts of a session
// (<session id>/subagents/agent-*.jsonl) are read by loadTranscript with their session and are not sessions of their own.
// A top-level agent-*.jsonl is not listed and not read: loadTranscript reads only the subagents directory of a session.
export function isSessionTranscript(file: string): boolean {
  return file.endsWith('.jsonl') && basename(dirname(file)) !== 'subagents' && !basename(file).startsWith('agent-');
}

export function lookupSession(sessionId: string, scope: TranscriptScope): Lookup {
  try {
    const ref = listSessionTranscripts(scope).find((candidate) => candidate.sessionId === sessionId);
    return ref ? { ok: true, ref } : { ok: false, message: `session not found: ${sessionId}` };
  } catch (error) {
    return { ok: false, message: messageOf(error) };
  }
}

// Subagent transcripts sit next to the session file: <dir>/<session id>/subagents/agent-*.jsonl.
export function subagentFiles(ref: SessionTranscriptRef): Array<{ file: string; agent: string }> {
  const dir = join(dirname(ref.file), ref.sessionId, 'subagents');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => /^agent-.+\.jsonl$/.test(name))
    .sort()
    .map((name) => ({ file: join(dir, name), agent: name.replace(/\.jsonl$/, '') }));
}

export interface LoadedTranscript {
  entries: TranscriptEntry[];
  skipped: number;
}

// `withHooks` reads the hook text that entered the context as 'hook' entries; only `usage --cost` asks for it.
export async function loadTranscript(
  ref: SessionTranscriptRef,
  subagents: boolean,
  { withHooks = false }: { withHooks?: boolean } = {},
): Promise<LoadedTranscript> {
  const main = await readTranscript(ref.file, { withHooks });
  const entries = [...main.entries];
  let skipped = main.skipped;
  if (subagents) {
    for (const sub of subagentFiles(ref)) {
      const part = await readTranscript(sub.file, { agent: sub.agent, withHooks });
      entries.push(...part.entries);
      skipped += part.skipped;
    }
  }
  return { entries, skipped };
}

export function isMainRecord(record: TranscriptRecord): boolean {
  return record.agent === null && !record.isSidechain;
}

// Entries of one record are contiguous and share (agent, line). The record keeps the usage of its first entry.
export function groupRecords(entries: TranscriptEntry[]): TranscriptRecord[] {
  const records: TranscriptRecord[] = [];
  let previous = '';
  for (const entry of entries) {
    const key = `${entry.agent ?? ''}\u0000${entry.line}`;
    if (key !== previous) {
      records.push({
        agent: entry.agent,
        isSidechain: entry.isSidechain,
        ts: entry.ts,
        model: entry.model,
        messageId: entry.messageId,
        usage: entry.usage,
        entries: [],
      });
      previous = key;
    }
    records[records.length - 1].entries.push(entry);
  }
  return records;
}

// Content key of a record: its time, its tool call ids and its text. A replayed row keeps its time, so a second answer with
// the same text at another time is a new row. A compaction boundary has no key.
function recordKey(record: TranscriptRecord): string | null {
  const first = record.entries[0];
  if (first.kind === 'compaction') return null;
  const ids = record.entries.map((entry) => entry.toolUseId ?? '').join('\u0001');
  const texts = record.entries.map((entry) => entry.text ?? '').join('\u0001');
  const material = [first.role === 'user' ? 'user' : 'assistant', record.ts ?? '', ids, texts];
  return createHash('sha256').update(material.join('\u0002')).digest('hex');
}

// Rows after a compaction boundary that repeat a row already kept before it are left out. Every kept row counts as seen,
// so a row replayed after a second boundary is dropped too. A row first seen after a boundary is kept.
export function dropRepeatedRows(records: TranscriptRecord[]): TranscriptRecord[] {
  const seen = new Set<string>();
  const kept: TranscriptRecord[] = [];
  let afterBoundary = false;
  for (const record of records) {
    if (record.entries[0].kind === 'compaction') {
      afterBoundary = true;
      kept.push(record);
      continue;
    }
    const key = recordKey(record);
    if (key === null) {
      kept.push(record);
      continue;
    }
    if (afterBoundary && seen.has(key)) continue;
    seen.add(key);
    kept.push(record);
  }
  return kept;
}

// Records of a loaded session in file order: the main transcript, then each subagent transcript on its own.
// Without subagents only the main transcript's own records remain.
export function recordsOf(entries: TranscriptEntry[], subagents: boolean): TranscriptRecord[] {
  const main = dropRepeatedRows(groupRecords(entries.filter((entry) => entry.agent === null)));
  if (!subagents) return main.filter(isMainRecord);
  const bySource = new Map<string, TranscriptEntry[]>();
  for (const entry of entries) {
    if (entry.agent === null) continue;
    const list = bySource.get(entry.agent) ?? [];
    list.push(entry);
    bySource.set(entry.agent, list);
  }
  const sources = [...bySource.values()].flatMap((list) => dropRepeatedRows(groupRecords(list)));
  return [...main, ...sources];
}
