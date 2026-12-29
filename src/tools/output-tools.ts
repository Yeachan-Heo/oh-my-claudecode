/**
 * Output tools: `output_search` and `output_fetch` read the `output` index (scripts/lib/fts-store.mjs), which keeps the originals
 * of compressed tool results. The marker of a compressed result names the sha12 that output_fetch reads back.
 * Registered only when OMC_OUTPUT_INDEX=1 is set when the server starts: in the standalone registry (tool-registry.ts), in the
 * in-process server (omc-tools-server.ts) and in the public aggregate `allCustomTools` (index.ts).
 */

import { resolve } from 'node:path';
import { z } from 'zod';
import {
  closeStore,
  fetch,
  ftsStoreUnavailableReason,
  openStore,
  search,
  type FtsStore,
  type FetchResult,
  type SearchHit,
} from '../../scripts/lib/fts-store.mjs';
import { OUTPUT_INDEX_NAME, OUTPUT_RETENTION_DAYS } from '../../scripts/lib/tool-output-compress.mjs';
import { getOmcRoot, resolveSessionStateAnchor, toolProjectRoot, validateWorkingDirectoryOrLinkedWorktree } from '../lib/worktree-paths.js';
import { frameUntrusted } from './tool-output.js';

/** The longest reply of either tool, in bytes. */
const REPLY_MAX_BYTES = 3000;
const SEARCH_LIMIT_MAX = 8;
const FETCH_LIMIT_MAX = 3000;
// The bytes of the untrusted frame, kept inside REPLY_MAX_BYTES with the text it wraps.
const FRAME_RESERVE = 128;

const outputSearchSchema = {
  query: z.string().min(1).max(500).describe('Words to find in the indexed outputs; any word may match, the best matches come first'),
  limit: z.number().int().min(1).max(SEARCH_LIMIT_MAX).optional().describe('Hits to return, 1 to 8 (default 8)'),
  source: z.enum(['tool:', 'run:', 'doc:']).optional().describe('Keep one kind: tool: (tool results), run: (sandbox runs) or doc: (documents)'),
  sort: z.enum(['rank', 'recent']).optional().describe('rank (default) or recent (newest first)'),
  workingDirectory: z.string().optional().describe('Working directory whose output index to search (defaults to cwd; a linked worktree has its own index)'),
};

const outputFetchSchema = {
  sha: z.string().regex(/^(?:output:)?[0-9a-f]{12}$/).describe('The sha of a hit of output_search, the output:<sha> ref of a recall_search hit, or the sha12 named in a compressed result'),
  offset: z.number().int().min(0).optional().describe('Character offset to read from; with pattern, the 0-based line index (default 0)'),
  limit: z.number().int().min(1).max(FETCH_LIMIT_MAX).optional().describe('Characters to return at most (default 3000)'),
  pattern: z.string().min(1).max(200).optional().describe('JavaScript regular expression: return the matching lines instead of a slice'),
  context_lines: z.number().int().min(0).max(10).optional().describe('Lines kept before and after each matching line (default 0)'),
  workingDirectory: z.string().optional().describe('Working directory whose output index to read (defaults to cwd; a linked worktree has its own index)'),
};

type Reply = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const bytes = (text: string) => Buffer.byteLength(text, 'utf8');

// The longest prefix of `text`, in whole characters, that holds at most `max` bytes.
function capBytes(text: string, max: number): string {
  let size = 0;
  let end = 0;
  for (const char of text) {
    const next = bytes(char);
    if (size + next > max) break;
    size += next;
    end += char.length;
  }
  return text.slice(0, end);
}

function reply(text: string, isError = false): Reply {
  const body = { content: [{ type: 'text' as const, text: capBytes(text, REPLY_MAX_BYTES) }] };
  return isError ? { ...body, isError: true } : body;
}

// The hits and originals of the index are text from outside (a file, a web reply, a tool result): framed as untrusted data.
function framedReply(tool: string, text: string): Reply {
  return { content: [{ type: 'text' as const, text: frameUntrusted(capBytes(text, REPLY_MAX_BYTES - FRAME_RESERVE), { tool, source: 'output-index' }) }] };
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The reply of a write to the index that is refused while the secret store cannot be read: the text would be kept unmasked. */
export const UNMASKABLE_REFUSAL = 'nothing is stored and the content is not shown: the secret store cannot be read, so the stored values cannot be masked. Repair the store file (secrets/store.json) and run again.';

const invalidArguments = (tool: string, error: z.ZodError) =>
  reply(`${tool}: ${error.issues.map((issue) => `${issue.path.join('.') || 'arguments'}: ${issue.message}`).join('; ')}`, true);

/**
 * The state root of the output index. Without `requested` it is the one of the session's directory (a submodule's superproject,
 * where the hooks write their state), or of the host's project when no session is bound. A `requested` directory inside the
 * session's project reads the same index; any other one must be the host's project or a linked worktree of its repository.
 */
export function indexStateRoot(sessionDirectory?: string, requested?: string): string {
  if (sessionDirectory !== undefined) {
    const project = toolProjectRoot(sessionDirectory);
    if (requested === undefined || toolProjectRoot(resolve(project, requested)) === project) {
      return getOmcRoot(resolveSessionStateAnchor(project));
    }
  }
  return getOmcRoot(validateWorkingDirectoryOrLinkedWorktree(requested));
}

/**
 * Runs `action` on the output index of the project of `requested`, else of `sessionDirectory`, the root the hook writes to.
 * The index is opened for the call and closed after it; an index that is off, or a failure, answers with the reason as an
 * error reply.
 */
export function withOutputIndex(action: (store: FtsStore) => Reply, sessionDirectory?: string, requested?: string): Reply {
  let store: FtsStore | null = null;
  try {
    store = openStore(OUTPUT_INDEX_NAME, {
      stateRoot: indexStateRoot(sessionDirectory, requested),
      retentionDays: OUTPUT_RETENTION_DAYS,
    });
    if (!store) return reply(ftsStoreUnavailableReason() ?? 'the output index is unavailable', true);
    return action(store);
  } catch (error) {
    return reply(errorText(error), true);
  } finally {
    closeStore(store);
  }
}

/** Characters kept before the first query word of a hit, so the word is not cut off at the start of the shown text. */
const WINDOW_BEFORE = 40;

// The hit text from the line that holds the most query words, from a few characters before its first one, to the end of the hit:
// a match far into a long line is shown, and so are the lines after it.
function windowAround(text: string, words: string[]): string {
  let line = '';
  let lineStart = 0;
  let most = 0;
  let offset = 0;
  for (const candidate of text.split('\n')) {
    const lower = candidate.toLowerCase();
    const count = words.filter((word) => lower.includes(word)).length;
    if (count > most) {
      line = candidate;
      lineStart = offset;
      most = count;
    }
    offset += candidate.length + 1;
  }
  if (most === 0) return text;
  const lower = line.toLowerCase();
  let first = line.length;
  for (const word of words) {
    const index = lower.indexOf(word);
    if (index >= 0 && index < first) first = index;
  }
  let start = lineStart + Math.max(0, first - WINDOW_BEFORE);
  // A window does not start on the low half of a surrogate pair.
  if (start > 0 && /[\udc00-\udfff]/.test(text[start])) start += 1;
  return text.slice(start);
}

/** Bytes of the origin line of a `doc:` source shown above its window, so a long URL does not take the share of the match. */
const ORIGIN_MAX_BYTES = 160;

// store_add writes the origin of a document (its path or URL) as the first line of its first chunk. A hit at ord 0 shows that line
// above its window, so the reply names the file or URL the text came from, whatever the text itself starts with.
function excerpt(hit: SearchHit, words: string[]): string {
  const shown = windowAround(hit.text, words);
  if (hit.ord !== 0 || !hit.kind.startsWith('doc:')) return shown;
  const end = hit.text.indexOf('\n');
  if (end === -1) return capBytes(hit.text, ORIGIN_MAX_BYTES);
  const origin = capBytes(hit.text.slice(0, end), ORIGIN_MAX_BYTES);
  // A window that starts after the origin line goes below it; one that starts within the origin line is replaced by the body.
  return hit.text.length - shown.length > end ? `${origin}\n${shown}` : `${origin}\n${hit.text.slice(end + 1)}`;
}

// One block per hit: its sha and kind, then its text. The text of each hit gets an equal share of the reply.
function formatHits(query: string, hits: SearchHit[]): string {
  const lead = `output_search: ${hits.length} hit(s) for "${query}"`;
  const share = Math.floor((REPLY_MAX_BYTES - bytes(lead)) / hits.length);
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const blocks = hits.map((hit, index) => {
    const head = `[${index + 1}] sha=${hit.sha} kind=${hit.kind}${hit.tool ? ` tool=${hit.tool}` : ''} ord=${hit.ord}`;
    return `${head}\n${capBytes(excerpt(hit, words), Math.max(0, share - bytes(head) - 1))}`;
  });
  return [lead, ...blocks].join('\n');
}

// The metadata line of a fetch reply, then the text. next_offset is null when the source is read to its end.
function formatFetch(result: FetchResult): string {
  const meta = `[output_fetch sha=${result.sha} kind=${result.kind} offset=${result.offset} next_offset=${result.next_offset ?? 'null'} total_lines=${result.total_lines}]`;
  return `${meta}\n${result.text}`;
}

const outputSearchTool = (sessionDirectory?: string) => ({
  name: 'output_search',
  description: 'Search the outputs kept from compressed tool results (the output index). Returns the best hits with their sha: read one with output_fetch {sha}.',
  schema: outputSearchSchema,
  annotations: { readOnlyHint: false, openWorldHint: false },
  handler: async (args: unknown): Promise<Reply> => {
    const parsed = z.object(outputSearchSchema).safeParse(args ?? {});
    if (!parsed.success) return invalidArguments('output_search', parsed.error);
    const { query, limit = SEARCH_LIMIT_MAX, source = null, sort = 'rank', workingDirectory } = parsed.data;
    return withOutputIndex((store) => {
      const hits = search(store, query, { limit, source, sort });
      return framedReply('output_search', hits.length === 0 ? `output_search: no hit for "${query}"` : formatHits(query, hits));
    }, sessionDirectory, workingDirectory);
  },
});

export const outputFetchTool = (sessionDirectory?: string) => ({
  name: 'output_fetch',
  description: 'Read one output of the output index by its sha: a slice of characters (offset, limit) or the lines that match a pattern with context. The reply names next_offset (where the rest starts, null at the end) and total_lines.',
  schema: outputFetchSchema,
  annotations: { readOnlyHint: false, openWorldHint: false },
  handler: async (args: unknown): Promise<Reply> => {
    const parsed = z.object(outputFetchSchema).safeParse(args ?? {});
    if (!parsed.success) return invalidArguments('output_fetch', parsed.error);
    const { sha: shaRef, offset = 0, limit = FETCH_LIMIT_MAX, pattern = null, context_lines: contextLines = 0, workingDirectory } = parsed.data;
    const sha = shaRef.replace(/^output:/, '');
    return withOutputIndex((store) => {
      let size = limit;
      let result = fetch(store, sha, { offset, limit: size, pattern, context_lines: contextLines });
      // The limit counts characters and a reply holds 3 000 bytes: a non-ASCII slice shrinks until the reply fits.
      while (result && bytes(formatFetch(result)) > REPLY_MAX_BYTES - FRAME_RESERVE && size > 1) {
        size = Math.max(1, Math.floor((size * (REPLY_MAX_BYTES - FRAME_RESERVE)) / bytes(formatFetch(result))));
        result = fetch(store, sha, { offset, limit: size, pattern, context_lines: contextLines });
      }
      if (!result) return reply(`output_fetch: sha ${sha} not found; the spill may have expired (7 days), or it is in a linked worktree: pass that worktree as workingDirectory`, true);
      return framedReply('output_fetch', formatFetch(result));
    }, sessionDirectory, workingDirectory);
  },
});

/** The output tools bound to a project: the session's directory, or the host's project when none is given. */
export function createOutputTools(sessionDirectory?: string) {
  return [outputSearchTool(sessionDirectory), outputFetchTool(sessionDirectory)];
}

/** The output tools, registered only with OMC_OUTPUT_INDEX=1. */
export const outputTools = createOutputTools();
