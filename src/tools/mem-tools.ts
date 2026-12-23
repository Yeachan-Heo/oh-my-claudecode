/**
 * The mem tool group (OMC_ENABLE_TOOLS=mem): search prior transcripts in three steps. mem_search returns row ids and titles,
 * mem_timeline the rows around one id, mem_get the whole rows that were chosen. The index of the project is updated before
 * each call. Every output is framed as untrusted text, since transcripts hold outside content.
 */

import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { z } from 'zod';
import { closeStore, ftsStoreUnavailableReason, listSources, type FtsStore } from '../../scripts/lib/fts-store.mjs';
import {
  getMem,
  indexMemSources,
  memProjectRoot,
  openMemStore,
  searchMem,
  timelineMem,
  titleOf,
  type MemEntry,
} from '../features/mem-search/index.js';
import { parseSinceSpec } from '../features/session-history-search/index.js';
import { resolveToWorktreeRoot, validateWorkingDirectory } from '../lib/worktree-paths.js';
import { capToolText, frameUntrusted } from './tool-output.js';
import type { ToolDefinition } from './types.js';

const LIST_BYTES = 4096;
const ENTRY_BYTES = 8000;
const GET_BYTES = 90_000;
const FRAME_RESERVE = 128;
const SOURCE = 'transcripts';

const idSchema = z.string().regex(/^[0-9a-f]{10}$/, 'row ids are 10 lowercase hex characters');

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const ok = (tool: string, body: string, cap: number): ToolResult => ({
  content: [{ type: 'text', text: frameUntrusted(capToolText(body, cap - FRAME_RESERVE), { tool, source: SOURCE }) }],
});
const fail = (text: string): ToolResult => ({ content: [{ type: 'text', text }], isError: true });
const stamp = (time: number): string => new Date(time).toISOString();
const listLine = (row: { id: string; created: number; kind: string }, title: string): string =>
  `${row.id} ${stamp(row.created)} ${row.kind} ${title}`;

/**
 * Runs `use` on the mem index of the project after indexing its transcripts. The project is the directory the tools are bound
 * to (its git root, or the directory itself outside git), else the host's project.
 */
function withIndex<T>(workingDirectory: string | undefined, use: (store: FtsStore, projectRoot: string) => T): T {
  const root = workingDirectory === undefined
    ? resolveToWorktreeRoot(validateWorkingDirectory())
    : memProjectRoot(workingDirectory);
  const store = openMemStore(root);
  if (!store) throw new Error(ftsStoreUnavailableReason() ?? 'the mem index is unavailable');
  try {
    indexMemSources(store, root);
    return use(store, root);
  } finally {
    closeStore(store);
  }
}

// searchMem's largest limit: observation and summary rows of other projects are dropped after it, so it is the candidate count.
const OBSERVER_CANDIDATES = 20;
const TRANSCRIPT_KIND_PREFIX = 'transcript-';

// The row kind of a project's transcripts: the same hash of the project root as kindOf in features/mem-search (keep them equal).
const transcriptKindOf = (projectRoot: string): string =>
  `${TRANSCRIPT_KIND_PREFIX}${createHash('sha256').update(resolve(projectRoot)).digest('hex').slice(0, 12)}`;

/**
 * An observation or summary row has no project of its own. It belongs to the project whose transcripts hold its session: the
 * sources of that session include a transcript row of this project.
 */
function ownsSession(store: FtsStore, projectRoot: string, session: string | null): boolean {
  if (session === null) return false;
  const kind = transcriptKindOf(projectRoot);
  return listSources(store, { session, limit: OBSERVER_CANDIDATES }).some((source) => source.kind === kind);
}

const memSearchSchema = {
  query: z.string().min(1).describe('Words to find in prior transcripts'),
  since: z.string().optional().describe('Only rows since a duration (7d, 24h) or a date'),
  limit: z.number().int().min(1).max(20).optional().describe('Rows to return, 1 to 20 (default 10)'),
  layer: z.enum(['observation', 'summary']).optional().describe('Search observer rows instead of transcripts'),
};

const memTimelineSchema = {
  id: idSchema.describe('Row id from mem_search'),
  before: z.number().int().min(0).max(10).optional().describe('Rows before the row, 0 to 10 (default 0)'),
  after: z.number().int().min(0).max(10).optional().describe('Rows after the row, 0 to 10 (default 0)'),
};

const memGetSchema = {
  ids: z.array(idSchema).min(1).max(10).describe('Row ids from mem_search or mem_timeline, 1 to 10'),
};

const renderEntry = (entry: MemEntry): string =>
  `## ${entry.id} ${stamp(entry.created)} ${entry.kind}\n${capToolText(entry.text, ENTRY_BYTES)}`;

/** The three mem tools. Without a directory they index the host's project; with one, the project of that session. */
export function createMemTools(workingDirectory?: string) {
  const memSearchTool: ToolDefinition<typeof memSearchSchema> = {
    name: 'mem_search',
    description: 'Search prior transcripts. Step 1 of 3: returns row ids with time and title. Then mem_timeline for neighbours, mem_get for whole rows.',
    annotations: { readOnlyHint: false, openWorldHint: false },
    schema: memSearchSchema,
    handler: async (args) => {
      const parsed = z.object(memSearchSchema).safeParse(args);
      if (!parsed.success) return fail(`mem_search: ${parsed.error.issues[0]?.message ?? 'invalid arguments'}`);
      const input = parsed.data;
      let since: number | undefined;
      if (input.since !== undefined) {
        since = parseSinceSpec(input.since);
        if (since === undefined) return fail('mem_search: since must be a duration such as 7d or 24h, or a date');
      }
      try {
        return withIndex(workingDirectory, (store, root) => {
          const limit = input.limit ?? 10;
          const hits = searchMem(store, root, {
            query: input.query,
            kind: input.layer,
            since,
            limit: input.layer === undefined ? limit : OBSERVER_CANDIDATES,
          })
            .filter((hit) => input.layer === undefined || ownsSession(store, root, hit.session))
            .slice(0, limit);
          if (hits.length === 0) return ok('mem_search', 'no rows match', LIST_BYTES);
          return ok('mem_search', hits.map((hit) => listLine(hit, hit.title)).join('\n'), LIST_BYTES);
        });
      } catch (error) {
        return fail(`mem_search: ${message(error)}`);
      }
    },
  };

  const memTimelineTool: ToolDefinition<typeof memTimelineSchema> = {
    name: 'mem_timeline',
    description: 'Step 2 of 3: the rows around one mem_search id, in time order, as id, time, kind and title.',
    annotations: { readOnlyHint: false, openWorldHint: false },
    schema: memTimelineSchema,
    handler: async (args) => {
      const parsed = z.object(memTimelineSchema).safeParse(args);
      if (!parsed.success) return fail(`mem_timeline: ${parsed.error.issues[0]?.message ?? 'invalid arguments'}`);
      const input = parsed.data;
      try {
        return withIndex(workingDirectory, (store, root) => {
          const rows = timelineMem(store, root, input.id, { before: input.before ?? 0, after: input.after ?? 0 });
          if (rows === null) return fail(`mem_timeline: row ${input.id} not found in the current project`);
          return ok('mem_timeline', rows.map((row) => listLine(row, titleOf(row.text))).join('\n'), LIST_BYTES);
        });
      } catch (error) {
        return fail(`mem_timeline: ${message(error)}`);
      }
    },
  };

  const memGetTool: ToolDefinition<typeof memGetSchema> = {
    name: 'mem_get',
    description: 'Step 3 of 3: whole rows by id, each cut at 8000 bytes. Read only the rows chosen in the earlier steps.',
    annotations: { readOnlyHint: false, openWorldHint: false },
    schema: memGetSchema,
    handler: async (args) => {
      const parsed = z.object(memGetSchema).safeParse(args);
      if (!parsed.success) return fail(`mem_get: ${parsed.error.issues[0]?.message ?? 'invalid arguments'}`);
      try {
        return withIndex(workingDirectory, (store, root) => {
          const parts = parsed.data.ids.map((id) => {
            const entry = getMem(store, root, id);
            return entry ? renderEntry(entry) : `## ${id}\nnot found in the current project`;
          });
          return ok('mem_get', parts.join('\n\n'), GET_BYTES);
        });
      } catch (error) {
        return fail(`mem_get: ${message(error)}`);
      }
    },
  };

  return [memSearchTool, memTimelineTool, memGetTool];
}

export const memTools = createMemTools();
