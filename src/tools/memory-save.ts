/**
 * memory_save: saves a decision as a memory entry, or previews where it would go and what it resembles.
 *
 * One call saves. A call with `preview` writes nothing and works while memory writes are refused. Any other call is refused when
 * memoryWriteRefusal says so. Similar entries (wiki pages of the project and of the global library, and the Claude Code notes of the
 * project) stop a save until the call names one of them in the target store to replace (`replaces`) or says to keep both
 * (`keep_both`). An identical active entry of the target store is not written again: the call returns it with `unchanged: true`.
 * Similar entries are judged before the wiki lock is taken, because the lock does not nest; the replacement then checks the revision,
 * the file hash and that the entry is still active under the lock, and a change makes the call return stale_preview with a new
 * preview and write nothing.
 *
 * Without `scope` the entry goes to the project. In OMC_ONLY_TOOLS=memory it goes to the global library, which holds for every
 * project. With OMC_MEMORY=1 a directory in no project (the home directory, a filesystem root, or a folder outside git with no
 * workspace) saves to the global library, and the result says why. A folder outside git also compares the save with the similar
 * entries of its own memory, and nothing is written to that memory. `scope: project` is refused in the home directory and a filesystem root. The remember request of the session approves the saved entry, in the project or in the library; without it the entry waits
 * for approval. Approval is granted when the entry read back has the title and text that were written, and no recall summary the
 * user has not seen. An identical entry that the user already approved as it is stays approved. The result names the place, the text
 * and the commands that approve and revoke the entry.
 */

import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { z } from 'zod';
import { MEMORY_WRITE_RULE } from '../../scripts/lib/memory-write-rule.mjs';
import { nativeMemoryDir } from '../../scripts/lib/native-memory-dir.mjs';
import { approveEntry, approveGlobalEntry, isApproved, isGlobalApproved } from '../features/memory/approvals.js';
import { consumeLibraryRequest, consumeUserRequest } from '../features/memory/confirmation.js';
import { globalWikiOf } from '../features/memory/global.js';
import {
  createEntry,
  EntryChangedError,
  type EntryInput,
  type EntryRecord,
  type EntryRef,
  readEntry,
  replaceEntry,
} from '../features/memory/entries.js';
import { findSimilar, type SimilarEntry } from '../features/memory/similar.js';
import { memoryWriteRefusal } from '../features/memory/write-gate.js';
import { parseOnlyTools } from '../mcp/disable-tools.js';
import { NO_PROJECT_REASON, type NoProject, noProjectOf } from '../lib/memory-location.js';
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
  expected_revision: z.number().int().nonnegative().optional(),
  expected_sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  workingDirectory: z.string().optional(),
};

type MemorySaveArgs = z.infer<z.ZodObject<typeof memorySaveShape>>;

interface Draft {
  title: string;
  content: string;
}

/** Where a save goes, and the stores a similar entry is searched in: the target first, then the other one of the project. */
interface Place {
  target: WikiRoot;
  stores: WikiRoot[];
  /** The project of the directory of the call; null when the directory is in no project */
  project: string | null;
  /** Why the entry goes to the library; null when the directory is in a project */
  reason: string | null;
}

/** A similar entry and the store it was found in. */
interface Found {
  root: WikiRoot;
  entry: SimilarEntry;
}

/** A similar entry and the store it is in, so the caller can name it in the store of the save. */
type PreviewEntry = SimilarEntry & { scope: 'project' | 'global' };

interface Preview {
  /** The wiki directory the entry would be written to */
  place: string;
  title: string;
  content: string;
  similar: PreviewEntry[];
  /** Set when the directory is in no project: why the entry goes to the library */
  reason?: string;
}

interface ApprovalOutcome {
  approved: boolean;
  /** Set when the approval store failed after the entry was written; the entry is saved and waits for approval */
  approval_error?: string;
}

type SaveResult =
  | {
      status: 'saved';
      id: string;
      path: string;
      /** The wiki directory the entry is in */
      place: string;
      content: string;
      /** True when the remember request of the session approved the entry for automatic prompts */
      approved: boolean;
      approval_error?: string;
      /** True when an identical active entry already held the text, so nothing was written */
      unchanged: boolean;
      replaces: { source: SimilarEntry['source']; id: string } | null;
      /** Set when the entry went to the global library */
      scope?: 'global';
      /** Set when the directory is in no project: why the entry went to the library */
      reason?: string;
      commands: { approve: string; revoke: string };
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

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The text with LF line ends: entries are stored with them, so the judgment and the approval compare the same text. */
function toLf(text: string): string {
  return text.replace(/\r\n/g, '\n');
}

/** True when both roots name the same wiki directory. */
function sameStore(a: WikiRoot, b: WikiRoot): boolean {
  return getWikiDir(a) === getWikiDir(b);
}

/** True when the entry has the title and text that were written: the stored page holds the heading and the body of the draft. */
function holdsText(entry: EntryRecord | null, draft: Draft): entry is EntryRecord {
  return entry !== null && entry.title === draft.title && entry.content.trim() === `# ${draft.title}\n\n${draft.content}`.trim();
}

/** Similar entries of every store of the place, each with the store it came from. */
function findAll(stores: WikiRoot[], draft: Draft): Found[] {
  return stores.flatMap(root => findSimilar(root, draft).map(entry => ({ root, entry })));
}

/** The preview of a save into the target: the similar entries, each with the store it is in, and why the entry is in the library. */
function previewOf(place: Place, draft: Draft, found: Found[]): Preview {
  const similar = found.map((f): PreviewEntry => ({ ...f.entry, scope: typeof f.root === 'string' ? 'project' : 'global' }));
  return {
    place: getWikiDir(place.target),
    title: draft.title,
    content: draft.content,
    similar,
    ...(place.reason === null ? {} : { reason: place.reason }),
  };
}

function needsChoice(place: Place, draft: Draft, found: Found[]): SaveResult {
  return { status: 'needs_choice', preview: previewOf(place, draft, found) };
}

/** A new preview of the current state. Judged again here, so the caller sees what a save would do now. */
function staleOf(place: Place, draft: Draft): SaveResult {
  return { status: 'stale_preview', preview: previewOf(place, draft, findAll(place.stores, draft)) };
}

/** True when the named entry of the target store is still active: it is among the similar entries of that store, or its wiki page is active. */
function isActive(target: WikiRoot, found: Found[], id: string): boolean {
  return found.some(f => sameStore(f.root, target) && f.entry.id === id) || readEntry(target, id)?.lifecycle === 'active';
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
    // Claude Code notes are found only in a project, so a library with no project has none to replace.
    const project = projectOfWiki(root);
    if (project === null) throw new Error('the library has no project, so it has no Claude Code notes to replace');
    const path = noteFile(project, replaced.id);
    return createEntry(root, { ...input, replacesNote: { path, sha256: replaced.sha256 } });
  }
  if (replaced.revision === null) throw new EntryChangedError(`no revision for ${replaced.id}`);
  return replaceEntry(root, replaced.id, input, {
    expectedRevision: replaced.revision,
    expectedSha256: replaced.sha256,
    requestId: randomUUID(),
  });
}

/**
 * Approves the written entry when the remember request of the session is there and the entry reads back with the text that was
 * written. The request is spent once it is found, so a second entry in the same turn gets none. Approval failures are reported, not thrown.
 */
function approveWritten(place: Place, id: string, draft: Draft): ApprovalOutcome {
  try {
    const entry = readEntry(place.target, id);
    if (!holdsText(entry, draft)) return { approved: false };
    // An entry the user approved as it is is approved whatever its recall summary: the approval names its exact text.
    if (isApprovedIn(place, id, entry.sha256)) return { approved: true };
    const sha256 = approvableSha256(place, id, draft);
    if (sha256 === null) return { approved: false };
    // A directory in no project is approved by its library mark, also when the save goes to the folder's own memory (scope project
    // there). A project is approved by its own mark. The two marks never approve each other.
    const sessionId = process.env.CLAUDE_CODE_SESSION_ID;
    const marked = place.project === null || noProjectOf(place.project) !== null
      ? consumeLibraryRequest(sessionId)
      : consumeUserRequest(place.project, sessionId);
    if (!marked) return { approved: false };
    // The page is read again after the request is found: a change made in between is not approved.
    if (approvableSha256(place, id, draft) !== sha256) return { approved: false };
    if (typeof place.target === 'string') approveEntry(place.target, id, sha256);
    else approveGlobalEntry(id, sha256);
    return { approved: true };
  } catch (error) {
    return { approved: false, approval_error: errorText(error) };
  }
}

/**
 * The sha256 of the entry when it holds the written text and its recall summary, if it has one, is the text written: the user has
 * seen the text, not another summary. Null otherwise.
 */
function approvableSha256(place: Place, id: string, draft: Draft): string | null {
  const entry = readEntry(place.target, id);
  if (!holdsText(entry, draft)) return null;
  const summary = entry.recallSummary ?? '';
  if (summary.trim() !== '' && summary !== draft.content) return null;
  return entry.sha256;
}

/** True when the store of the target already approves the entry with this sha256. */
function isApprovedIn(place: Place, id: string, sha256: string): boolean {
  return typeof place.target === 'string' ? isApproved(place.target, id, sha256) : isGlobalApproved(id, sha256);
}

/** The commands that approve and revoke an entry, with the library flag for the global library. */
function commandsOf(root: WikiRoot, id: string): { approve: string; revoke: string } {
  const flag = typeof root === 'string' ? '' : ' --global';
  return { approve: `omc memory approve ${id}${flag}`, revoke: `omc memory revoke ${id}${flag}` };
}

function savedOf(place: Place, draft: Draft, id: string, path: string, replaced: SimilarEntry | null, unchanged: boolean): SaveResult {
  const approval = approveWritten(place, id, draft);
  return {
    status: 'saved',
    id,
    path,
    place: getWikiDir(place.target),
    content: draft.content,
    approved: approval.approved,
    ...(approval.approval_error === undefined ? {} : { approval_error: approval.approval_error }),
    unchanged,
    replaces: replaced === null ? null : { source: replaced.source, id: replaced.id },
    ...(typeof place.target === 'string' ? {} : { scope: 'global' as const }),
    ...(place.reason === null ? {} : { reason: place.reason }),
    commands: commandsOf(place.target, id),
  };
}

function save(place: Place, args: MemorySaveArgs): SaveResult {
  if (args.replaces !== undefined && args.keep_both === true) {
    throw new Error('give replaces or keep_both, not both');
  }
  const draft: Draft = { title: args.title, content: args.content };
  const found = findAll(place.stores, draft);

  const identical = found.find(f => sameStore(f.root, place.target) && f.entry.source === 'wiki'
    && holdsText(readEntry(place.target, f.entry.id), draft));
  if (identical !== undefined) {
    if (args.replaces !== undefined && args.replaces !== identical.entry.id && isActive(place.target, found, args.replaces)) {
      throw new Error(
        `the text is already active as ${identical.entry.id}, so nothing was written. To retire ${args.replaces} too, withdraw it with memory_entry (action withdraw)`,
      );
    }
    const entry = readEntry(place.target, identical.entry.id);
    if (!holdsText(entry, draft)) throw new Error(`the entry ${identical.entry.id} cannot be read after it was judged`);
    return savedOf(place, draft, entry.id, entry.path, null, true);
  }

  if (args.replaces === undefined && args.keep_both !== true && found.length > 0) {
    return needsChoice(place, draft, found);
  }

  let replaced: Found | null = null;
  if (args.replaces !== undefined) {
    const match = found.find(f => f.entry.id === args.replaces && sameStore(f.root, place.target));
    if (match === undefined) {
      if (found.some(f => f.entry.id === args.replaces)) {
        throw new Error(`${args.replaces} is in the other library: save with keep_both, or with the scope of that library`);
      }
      return staleOf(place, draft);
    }
    if (!holds(match.entry, args)) return staleOf(place, draft);
    replaced = match;
  }

  const input: EntryInput & { decidedOn: string } = {
    title: args.title,
    body: args.content,
    about: args.about,
    evidence: args.evidence,
    decidedOn: args.decided_at ?? localDay(new Date()),
  };
  let ref: EntryRef;
  try {
    ref = write(place.target, input, replaced?.entry ?? null);
  } catch (error) {
    if (error instanceof EntryChangedError) return staleOf(place, draft);
    throw error;
  }
  return savedOf(place, draft, ref.id, ref.path, replaced?.entry ?? null, false);
}

/**
 * Where a call with this scope goes: the project, or the global library. Both are searched for similar entries, so a save to the
 * library is compared with the entries of the project too. A global call from a directory in no project (noProject) goes to the library:
 * from the home directory or a filesystem root that is the library alone. From a folder outside git the wiki and the Claude Code notes
 * of the folder are searched too, as for a project; nothing is written to them.
 */
function placeOf(scope: 'project' | 'global', root: string, noProject: NoProject | null): Place {
  // The library of a directory in no project names that directory, not the root the resolver returned: a folder under the home
  // directory resolves to the home directory, and its blacklist still applies.
  if (noProject !== null) {
    const library = globalWikiOf(noProject.dir);
    // A folder outside git is its own project root, so its memory is the wiki of that directory.
    const stores = noProject.kind === 'folder' ? [library, noProject.dir] : [library];
    return { target: library, stores, project: null, reason: NO_PROJECT_REASON[noProject.kind] };
  }
  const library = globalWikiOf(root);
  if (scope === 'global') return { target: library, stores: [library, root], project: root, reason: null };
  return { target: root, stores: [root, library], project: root, reason: null };
}

/** True when OMC_ONLY_TOOLS names the memory group: a memory-only server has no other use for a scope than the library. */
function onlyMemoryTools(): boolean {
  return parseOnlyTools(process.env.OMC_ONLY_TOOLS) === 'memory';
}

export const memorySaveTool: ToolDefinition<typeof memorySaveShape> = {
  name: 'memory_save',
  description:
    `${MEMORY_WRITE_RULE}\n\n`
    + 'Save a decision as a memory entry, or preview where it would go. Call it when a decision is made, a decision changes, or a failure shows why. '
    + 'One call saves: the result says whether the entry is approved and gives the commands that approve or revoke it. '
    + 'A call with preview writes nothing and lists similar entries (wiki pages of the project and of the global library, and Claude Code notes). '
    + 'When similar entries exist, a save waits: name one of them in the same store with replaces and expected_revision '
    + '(for a note: expected_sha256), or set keep_both. '
    + 'When the entry changed since the preview, the result is stale_preview with a new preview and nothing is written. '
    + 'Without scope the entry goes to this project, or to the global library when the server runs only the memory tools. '
    + 'A directory in no project (the home directory, a filesystem root, or a folder outside git) saves to the global library, and the result gives the reason; scope project is refused in the home directory and a filesystem root. '
    + 'scope "global" saves to the global library, which holds for every project.',
  schema: memorySaveShape,
  handler: async (rawArgs) => {
    const args: MemorySaveArgs = { ...rawArgs, title: toLf(rawArgs.title), content: toLf(rawArgs.content) };
    // The scope is settled before the root is resolved: a global call passes the library option, which lets the home directory and a
    // filesystem root resolve. Without OMC_MEMORY=1 no directory is in no project, so the scope and the root are as before.
    const noProject = noProjectOf(args.workingDirectory);
    const scope = args.scope ?? (noProject !== null || onlyMemoryTools() ? 'global' : 'project');
    if (scope === 'project' && noProject?.kind === 'home') {
      return failure(`memory_save: scope project needs a project, and ${NO_PROJECT_REASON.home}. Save with scope global, or run from a project directory.`);
    }
    const resolved = resolveWikiRoot(args.workingDirectory, { library: scope === 'global' });
    if (!resolved.ok) return failure(resolved.error.message);
    try {
      const place = placeOf(scope, resolved.root, scope === 'global' ? noProject : null);
      const draft: Draft = { title: args.title, content: args.content };
      if (args.preview === true) {
        return reply({ status: 'needs_choice', preview: previewOf(place, draft, findAll(place.stores, draft)) });
      }
      const refusal = memoryWriteRefusal();
      if (refusal !== null) return failure(refusal);
      return reply(save(place, args));
    } catch (error) {
      return failure(`Error saving memory: ${errorText(error)}`);
    }
  },
};
