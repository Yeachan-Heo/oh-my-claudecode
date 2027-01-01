/**
 * memory_save: saves a decision as a memory entry, or previews where it would go and what it resembles.
 *
 * A call with `preview` writes nothing and works while memory writes are refused. Any other call is refused when
 * memoryWriteRefusal says so. Similar entries (wiki pages and Claude Code notes) stop a save until the call names one of
 * them to replace (`replaces`) or says to keep both (`keep_both`). Similar entries are judged before the wiki lock is taken,
 * because the lock does not nest; the replacement then checks the revision, the file hash and that the entry is still active under the lock,
 * and a change makes the call return stale_preview with a new preview and write nothing. The remember request of the session approves the saved
 * entry; without it the entry waits for approval.
 *
 * Without `scope` the entry goes to the project. `scope: global` writes to the global library, which holds for every project: it
 * needs a preview first, and the save repeats the preview_token of the preview of the same title and content. A global entry is
 * not approved by the remember request, because approvals belong to a project.
 */

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { nativeMemoryDir } from '../../scripts/lib/native-memory-dir.mjs';
import { approveEntry } from '../features/memory/approvals.js';
import { consumeUserRequest } from '../features/memory/confirmation.js';
import { globalPreviewToken, globalWikiOf } from '../features/memory/global.js';
import {
  createEntry,
  EntryChangedError,
  readEntry,
  replaceEntry,
  type EntryInput,
  type EntryRef,
} from '../features/memory/entries.js';
import { findSimilar, type SimilarEntry } from '../features/memory/similar.js';
import { memoryWriteRefusal } from '../features/memory/write-gate.js';
import { localDay } from '../hooks/wiki/lifecycle.js';
import { getWikiDir, projectOfWiki, type WikiRoot } from '../hooks/wiki/storage.js';
import { resolveWikiRoot } from './wiki-root.js';
import { ToolDefinition } from './types.js';

const memorySaveShape = {
  title: z.string(),
  content: z.string(),
  decided_at: z.string().optional(),
  about: z.array(z.string()).optional(),
  evidence: z.string().optional(),
  preview: z.boolean().optional(),
  replaces: z.string().optional(),
  keep_both: z.boolean().optional(),
  scope: z.enum(['project', 'global']).optional(),
  preview_token: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  expected_revision: z.number().int().nonnegative().optional(),
  expected_sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  workingDirectory: z.string().optional(),
};

type MemorySaveArgs = z.infer<z.ZodObject<typeof memorySaveShape>>;

const GLOBAL_PREVIEW_REQUIRED = 'A global memory entry needs a preview first: call memory_save with scope "global" and preview true, '
  + 'then repeat the same call with the preview_token that the preview returned.';

interface Draft {
  title: string;
  content: string;
}

interface Preview {
  /** The wiki directory the entry would be written to */
  place: string;
  title: string;
  content: string;
  similar: SimilarEntry[];
  /** Set for the global library: the token a global save repeats, to show it was previewed */
  preview_token?: string;
}

type SaveResult =
  | {
      status: 'saved';
      id: string;
      path: string;
      /** True when the remember request of the session approved the entry for automatic prompts */
      approved: boolean;
      replaces: { source: SimilarEntry['source']; id: string } | null;
      /** Set when the entry went to the global library */
      scope?: 'global';
    }
  | { status: 'needs_choice'; preview: Preview }
  | { status: 'stale_preview'; preview: Preview };

interface ToolReply {
  isError?: boolean;
  content: Array<{ type: 'text'; text: string }>;
}

function reply(result: SaveResult): ToolReply {
  return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
}

function failure(text: string): ToolReply {
  return { isError: true, content: [{ type: 'text' as const, text }] };
}

function previewOf(root: WikiRoot, draft: Draft, similar: SimilarEntry[]): Preview {
  const place = getWikiDir(root);
  return {
    place,
    title: draft.title,
    content: draft.content,
    similar,
    ...(typeof root === 'string' ? {} : { preview_token: globalPreviewToken(place, draft) }),
  };
}

function needsChoice(root: WikiRoot, draft: Draft, similar: SimilarEntry[]): SaveResult {
  return { status: 'needs_choice', preview: previewOf(root, draft, similar) };
}

/** A new preview of the current state. Judged again here, so the caller sees what a save would do now. */
function staleOf(root: WikiRoot, draft: Draft): SaveResult {
  return { status: 'stale_preview', preview: previewOf(root, draft, findSimilar(root, draft)) };
}

/**
 * True when the similar entry is still the one the caller was shown: the same revision and hash for a wiki page, and the same
 * text for a note. A note has no revision, so the caller must name its hash; a wiki page needs its revision.
 */
function holds(entry: SimilarEntry, args: MemorySaveArgs): boolean {
  if (entry.source === 'wiki') {
    return entry.revision !== null
      && args.expected_revision === entry.revision
      && (args.expected_sha256 === undefined || args.expected_sha256 === entry.sha256);
  }
  return args.expected_revision === undefined && args.expected_sha256 === entry.sha256;
}

/** The file of a note of the Claude Code memory of the project. */
function noteFile(root: string, id: string): string {
  const dir = nativeMemoryDir(root, process.env);
  if (dir === null) throw new Error('the Claude Code memory of this project is not available');
  return join(dir, id);
}

/** Writes the entry; a replacement names the revision and hash the judgment saw, and the lock checks them. */
function write(
  root: WikiRoot,
  input: EntryInput & { decidedOn: string },
  replaced: SimilarEntry | null,
): EntryRef {
  if (replaced === null) return createEntry(root, input);
  if (replaced.source === 'native') {
    const path = noteFile(projectOfWiki(root), replaced.id);
    return createEntry(root, { ...input, replacesNote: { path, sha256: replaced.sha256 } });
  }
  if (replaced.revision === null) throw new EntryChangedError(`no revision for ${replaced.id}`);
  return replaceEntry(root, replaced.id, input, {
    expectedRevision: replaced.revision,
    expectedSha256: replaced.sha256,
    requestId: randomUUID(),
  });
}

/** Writes the entry, then lets the remember request of the session approve it. */
function saved(root: WikiRoot, input: EntryInput & { decidedOn: string }, replaced: SimilarEntry | null): SaveResult {
  const ref = write(root, input, replaced);
  const entry = readEntry(root, ref.id);
  if (entry === null) throw new Error(`the entry ${ref.id} cannot be read after it was written`);
  // Approvals belong to a project. A global entry is not approved here, and the request stays for the next save.
  const approved = typeof root === 'string' && consumeUserRequest(root, process.env.CLAUDE_CODE_SESSION_ID);
  if (typeof root === 'string' && approved) approveEntry(root, ref.id, entry.sha256);
  return {
    status: 'saved',
    id: ref.id,
    path: ref.path,
    approved,
    replaces: replaced === null ? null : { source: replaced.source, id: replaced.id },
    ...(typeof root === 'string' ? {} : { scope: 'global' as const }),
  };
}

function save(root: WikiRoot, args: MemorySaveArgs): SaveResult {
  if (args.replaces !== undefined && args.keep_both === true) {
    throw new Error('give replaces or keep_both, not both');
  }
  const draft: Draft = { title: args.title, content: args.content };
  const similar = findSimilar(root, draft);
  if (args.replaces === undefined && args.keep_both !== true && similar.length > 0) {
    return needsChoice(root, draft, similar);
  }

  let replaced: SimilarEntry | null = null;
  if (args.replaces !== undefined) {
    const matches = similar.filter(entry => entry.id === args.replaces);
    if (matches.length > 1) return needsChoice(root, draft, similar);
    const match = matches[0];
    if (match === undefined || !holds(match, args)) return staleOf(root, draft);
    replaced = match;
  }

  const input: EntryInput & { decidedOn: string } = {
    title: args.title,
    body: args.content,
    about: args.about,
    evidence: args.evidence,
    decidedOn: args.decided_at ?? localDay(new Date()),
  };
  try {
    return saved(root, input, replaced);
  } catch (error) {
    if (error instanceof EntryChangedError) return staleOf(root, draft);
    throw error;
  }
}

export const memorySaveTool: ToolDefinition<typeof memorySaveShape> = {
  name: 'memory_save',
  description:
    'Save a decision as a memory entry, or preview where it would go. Call it when a decision is made, a decision changes, or a failure shows why. '
    + 'A call with preview writes nothing and lists similar entries (wiki pages and Claude Code notes). When similar entries exist, a save waits: '
    + 'name one of them to replace with replaces and expected_revision (for a note: expected_sha256), or set keep_both. '
    + 'When the entry changed since the preview, the result is stale_preview with a new preview and nothing is written. '
    + 'Without scope the entry goes to this project. scope "global" saves to the global library for every project: preview it first, '
    + 'then repeat the call with the preview_token that the preview returned.',
  schema: memorySaveShape,
  handler: async (args) => {
    const resolved = resolveWikiRoot(args.workingDirectory);
    if (!resolved.ok) return failure(resolved.error.message);
    const root = resolved.root;
    try {
      const target: WikiRoot = args.scope === 'global' ? globalWikiOf(root) : root;
      if (args.preview === true) {
        const draft: Draft = { title: args.title, content: args.content };
        return reply({ status: 'needs_choice', preview: previewOf(target, draft, findSimilar(target, draft)) });
      }
      const refusal = memoryWriteRefusal();
      if (refusal !== null) return failure(refusal);
      if (args.scope === 'global') {
        const draft: Draft = { title: args.title, content: args.content };
        if (args.preview_token !== globalPreviewToken(getWikiDir(target), draft)) return failure(GLOBAL_PREVIEW_REQUIRED);
      }
      return reply(save(target, args));
    } catch (error) {
      return failure(`Error saving memory: ${error instanceof Error ? error.message : String(error)}`);
    }
  },
};
