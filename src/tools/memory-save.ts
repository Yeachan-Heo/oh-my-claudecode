/**
 * memory_save: saves a decision as a memory entry, or previews where it would go and what it resembles.
 *
 * One call saves. A call with `preview` writes nothing and works while memory writes are refused. Any other call is refused when
 * memoryWriteRefusal says so. Similar entries (wiki pages of the project and of the global library, the Claude Code notes of the
 * project, and its rules, notes and notepad) stop a save until the call names one of them in the target store to replace (`replaces`)
 * or says to keep both (`keep_both`). `replaces` takes a wiki page or a Claude Code note only: a rule, a note or a notepad section is
 * changed with the command the result gives for it, and nothing here removes it. A source that could not be read is named in
 * `unavailable` and does not stop the save. An identical active entry of the target store is not written again: the call returns it
 * with `unchanged: true`.
 * linked_ids with link_kind and evidence link the saved entry to active entries of its store, once the entry is written; a link is refused
 * before anything is judged when an id is not an active entry, the kind is not a relation name, or the evidence is not in the text. The
 * relation table is checked before the entry is written, so a link it refuses writes nothing.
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
import { findSimilar, type SimilarEntry, type UnavailableSource } from '../features/memory/similar.js';
import { mirrorSource, sourcesFor } from '../features/memory/source-presence.js';
import { memoryWriteRefusal } from '../features/memory/write-gate.js';
import { parseOnlyTools } from '../mcp/disable-tools.js';
import { NO_PROJECT_REASON, type NoProject, noProjectOf } from '../lib/memory-location.js';
import { localDay } from '../hooks/wiki/lifecycle.js';
import {
  activeRelationSchema,
  linkPage,
  relationNameOf,
  relationTableRefusal,
  unreadableRelationsReason,
} from '../hooks/wiki/relations.js';
import { getWikiDir, projectOfWiki, readPage, resolvePageFilename, type WikiRoot } from '../hooks/wiki/storage.js';
import { resolveWikiRoot } from './wiki-root.js';
import { ToolDefinition } from './types.js';

export const TYPE_TAG_PREFIX = 'type:';
const TYPE_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

/** The entry fields memory_save and memory_entry share: the same names, checks and tags. The type is one tag, type:<value>. */
export const entryFieldsShape = {
  type: z.string().regex(TYPE_PATTERN).optional().describe('Kind of entry, stored as the tag type:<value>, e.g. decision or episode'),
  tags: z.array(z.string()).optional().describe('Tags of the entry; the type tag is kept apart'),
  aliases: z.array(z.string()).optional().describe('Other titles the entry is known by'),
  source: z.string().max(500).optional().describe('Where the entry comes from, e.g. a session or a file'),
  confidence: z.enum(['high', 'medium', 'low']).optional().describe('How sure the entry is'),
  movedFromNote: z.string().max(128).optional().describe('Note of the project memory this entry was moved from'),
  episode_situation: z.string().max(2000).optional().describe('Episode: the situation; the four episode parts replace content'),
  episode_action: z.string().max(2000).optional().describe('Episode: what was done'),
  episode_outcome: z.string().max(2000).optional().describe('Episode: what came of it'),
  episode_preemptive: z.string().max(2000).optional().describe('Episode: what to do before it happens again'),
};

const memorySaveShape = {
  title: z.string(),
  content: z.string().optional(),
  decided_at: z.string().optional(),
  about: z.array(z.string()).optional(),
  evidence: z.string().optional(),
  ...entryFieldsShape,
  preview: z.boolean().optional(),
  replaces: z.string().optional(),
  keep_both: z.boolean().optional(),
  linked_ids: z.array(z.string()).optional().describe('Active entries of the store this entry goes to that it links to; needs link_kind and evidence'),
  link_kind: z.string().max(64).optional().describe('Relation name of every link of this save, e.g. causes, supports, contradicts or depends_on'),
  scope: z.enum(['project', 'global']).optional(),
  expected_revision: z.number().int().nonnegative().optional(),
  expected_sha256: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  mirrors: z.string().optional().describe('Absolute path of a file in the project that this entry mirrors'),
  workingDirectory: z.string().optional(),
};

type MemorySaveArgs = Omit<z.infer<z.ZodObject<typeof memorySaveShape>>, 'content'> & { content: string };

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
  /** The directory a mirrored file must lie in: the project, or the folder outside git; null when there is none */
  mirrorDir: string | null;
  /** Why the entry goes to the library; null when the directory is in a project */
  reason: string | null;
}

/** A similar entry and the store it was found in. */
interface Found {
  root: WikiRoot;
  entry: SimilarEntry;
}

/** The similar entries a save judged, and the sources that could not be read while it judged them. */
interface Judged {
  found: Found[];
  unavailable: UnavailableSource[];
}

/** A similar entry and the store it is in, so the caller can name it in the store of the save. */
type PreviewEntry = SimilarEntry & { scope: 'project' | 'global' };

interface Preview {
  /** The wiki directory the entry would be written to */
  place: string;
  title: string;
  content: string;
  similar: PreviewEntry[];
  /** The sources that could not be read; the judgment went on without them */
  unavailable: UnavailableSource[];
  /** Set when the directory is in no project: why the entry goes to the library */
  reason?: string;
}

interface ApprovalOutcome {
  approved: boolean;
  /** Set when the approval store failed after the entry was written; the entry is saved and waits for approval */
  approval_error?: string;
}

/** The links a save makes: the relation name, the quote of the entry that states them, and the active entries they go to. */
interface LinkRequest {
  kind: string;
  evidence: string;
  ids: string[];
}

/** What one link of a saved entry did: added is false when the relation was already stored, and error names why it was not stored. */
interface LinkOutcome {
  to: string;
  rel: string;
  added: boolean;
  error?: string;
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
      /** The sources that could not be read; the save went on without them */
      unavailable: UnavailableSource[];
      replaces: { source: SimilarEntry['source']; id: string } | null;
      /** The links the call made, one per linked id. Empty when the call linked nothing. */
      links: LinkOutcome[];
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

/** The episode fields of a call: the four parts that make an episode when they are all given. */
export interface EpisodeFields {
  episode_situation?: string;
  episode_action?: string;
  episode_outcome?: string;
  episode_preemptive?: string;
}

/** True when the call gives any of the four episode parts. */
export function hasEpisode(args: EpisodeFields): boolean {
  return args.episode_situation !== undefined || args.episode_action !== undefined
    || args.episode_outcome !== undefined || args.episode_preemptive !== undefined;
}

/** The body of the episode a call gives: its four parts under their headings. All four are needed; null when the call has none. */
export function episodeBodyOf(args: EpisodeFields): string | null {
  if (!hasEpisode(args)) return null;
  const { episode_situation: situation, episode_action: action, episode_outcome: outcome, episode_preemptive: preemptive } = args;
  if (situation === undefined || action === undefined || outcome === undefined || preemptive === undefined) {
    throw new Error('an episode needs all four parts: episode_situation, episode_action, episode_outcome and episode_preemptive');
  }
  const parts: Array<[string, string]> = [['Situation', situation], ['Action', action], ['Outcome', outcome], ['Preemptive', preemptive]];
  return parts.map(([heading, text]) => `## ${heading}\n\n${toLf(text).trim()}`).join('\n\n');
}

/** The text an entry is saved with: the content, or the episode parts. Not both, and one of them is needed. */
function bodyOf(args: EpisodeFields & { content?: string }): string {
  const episode = episodeBodyOf(args);
  if (episode !== null) {
    if (args.content !== undefined) throw new Error('give content or the four episode parts, not both');
    return episode;
  }
  if (args.content === undefined) throw new Error('memory_save needs content, or the four episode parts');
  return toLf(args.content);
}

/** The type an entry gets: the type given, else episode for a call with the episode parts, else none. */
export function typeFor(type: string | undefined, episode: boolean): string | undefined {
  return type ?? (episode ? 'episode' : undefined);
}

/**
 * The tags an entry is saved with. Its type tag is the type given, else the type tag it has; its other tags are the tags given, else
 * the ones it has. A type tag among the tags given is refused: the type field sets it.
 */
export function tagsOf(tags: string[] | undefined, type: string | undefined, kept: readonly string[]): string[] {
  if (tags?.some(tag => tag.startsWith(TYPE_TAG_PREFIX)) === true) {
    throw new Error(`the type of an entry is set with type, not with a ${TYPE_TAG_PREFIX} tag`);
  }
  const typeTags = type === undefined ? kept.filter(tag => tag.startsWith(TYPE_TAG_PREFIX)) : [`${TYPE_TAG_PREFIX}${type}`];
  const others = tags ?? kept.filter(tag => !tag.startsWith(TYPE_TAG_PREFIX));
  return Array.from(new Set([...typeTags, ...others]));
}

/** What is wrong with the arguments of a call, in words: an unknown field by its name, any other problem by its first issue. */
export function argsProblem(tool: string, error: z.ZodError): string {
  const unknown = error.issues.find(issue => issue.code === 'unrecognized_keys');
  if (unknown?.code === 'unrecognized_keys') {
    return `${tool}: unknown field ${unknown.keys.map(key => `"${key}"`).join(', ')}. Use only the fields of the tool.`;
  }
  const [first] = error.issues;
  if (first === undefined) return `${tool}: invalid arguments`;
  return `${tool}: ${first.path.length > 0 ? first.path.join('.') : 'arguments'}: ${first.message}`;
}

/** True when the call gives a field that a save of an identical text would not write. */
function hasNewFields(args: MemorySaveArgs): boolean {
  return args.type !== undefined || args.tags !== undefined || args.aliases !== undefined || args.source !== undefined
    || args.confidence !== undefined || args.movedFromNote !== undefined || args.mirrors !== undefined || hasEpisode(args);
}

/** True when both roots name the same wiki directory. */
function sameStore(a: WikiRoot, b: WikiRoot): boolean {
  return getWikiDir(a) === getWikiDir(b);
}

/** True when the entry has the title and text that were written: the stored page holds the heading and the body of the draft. */
function holdsText(entry: EntryRecord | null, draft: Draft): entry is EntryRecord {
  return entry !== null && entry.title === draft.title && entry.content.trim() === `# ${draft.title}\n\n${draft.content}`.trim();
}

/** Similar entries of every store of the place, each with the store it came from, and the sources that could not be read. */
function findAll(stores: WikiRoot[], draft: Draft): Judged {
  const unavailable = new Set<UnavailableSource>();
  const found = stores.flatMap(root => findSimilar(root, draft, process.env, unavailable).map(entry => ({ root, entry })));
  return { found, unavailable: [...unavailable] };
}

/** The preview of a save into the target: the similar entries, each with the store it is in, and why the entry is in the library. */
function previewOf(place: Place, draft: Draft, judged: Judged): Preview {
  const similar = judged.found.map((f): PreviewEntry => ({ ...f.entry, scope: typeof f.root === 'string' ? 'project' : 'global' }));
  return {
    place: getWikiDir(place.target),
    title: draft.title,
    content: draft.content,
    similar,
    unavailable: judged.unavailable,
    ...(place.reason === null ? {} : { reason: place.reason }),
  };
}

function needsChoice(place: Place, draft: Draft, judged: Judged): SaveResult {
  return { status: 'needs_choice', preview: previewOf(place, draft, judged) };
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
 * The store of the place other than the target that holds the named entry as active, or null: a replacement there is not taken.
 */
function otherLibraryOf(place: Place, found: Found[], id: string): WikiRoot | null {
  const similar = found.find(f => !sameStore(f.root, place.target) && f.entry.id === id);
  if (similar !== undefined) return similar.root;
  return place.stores.find(root => !sameStore(root, place.target) && readEntry(root, id)?.lifecycle === 'active') ?? null;
}

/** The store a refusal names: the project, or the global library. */
function storeNameOf(root: WikiRoot): string {
  return typeof root === 'string' ? 'the project' : 'the global library';
}

/** The way to retire an active entry of the target store: a note is changed with the command it names, a wiki page is withdrawn. */
function retireWayOf(place: Place, found: Found[], id: string): string {
  const similar = found.find(f => f.entry.id === id && sameStore(f.root, place.target));
  if (similar !== undefined && similar.entry.source !== 'wiki') return `change it with ${similar.entry.change}`;
  return `withdraw it with memory_entry (action withdraw${typeof place.target === 'string' ? '' : ', scope global'})`;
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

function savedOf(
  place: Place,
  draft: Draft,
  id: string,
  path: string,
  replaced: SimilarEntry | null,
  unchanged: boolean,
  unavailable: UnavailableSource[],
  links: LinkOutcome[],
): SaveResult {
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
    unavailable,
    replaces: replaced === null ? null : { source: replaced.source, id: replaced.id },
    links,
    ...(typeof place.target === 'string' ? {} : { scope: 'global' as const }),
    ...(place.reason === null ? {} : { reason: place.reason }),
    commands: commandsOf(place.target, id),
  };
}

/**
 * The links a call asks for, checked before anything is judged or written: each linked id is an active entry of the store the save goes
 * to and is not the entry it replaces, the kind is a relation name, and the evidence is a quote of the text the entry is saved with.
 * Null when the call links nothing. Throws with the reason when the call is refused.
 */
function linkRequestOf(place: Place, args: MemorySaveArgs): LinkRequest | null {
  if (args.linked_ids === undefined || args.linked_ids.length === 0) {
    if (args.link_kind !== undefined) throw new Error('link_kind needs linked_ids: name the entries it links to');
    return null;
  }
  if (args.link_kind === undefined) {
    throw new Error('linked_ids needs link_kind: the relation name of the links, e.g. causes, supports, contradicts or depends_on');
  }
  const kind = relationNameOf(args.link_kind);
  if (kind === null) {
    throw new Error(`link_kind is not a relation name: ${args.link_kind}. Use letters, digits and underscores, e.g. causes, supports, contradicts or depends_on`);
  }
  if (args.evidence === undefined || toLf(args.evidence).trim() === '') {
    throw new Error('linked_ids needs evidence: a quote from the text of the entry that states the links');
  }
  const evidence = toLf(args.evidence);
  if (!args.content.includes(evidence)) throw new Error('evidence is not in the text of the entry, so the links have no quote');
  const ids = [...new Set(args.linked_ids)];
  for (const id of ids) {
    if (id === args.replaces) throw new Error(`an entry cannot link to the entry it replaces: ${id}`);
    if (readEntry(place.target, id)?.lifecycle !== 'active') {
      throw new Error(`no active entry ${id} in the store the entry goes to`);
    }
  }
  return { kind, evidence, ids };
}

/**
 * The refusal reason of a link the relation table does not allow, as linkPage checks it: the entry has the domain tag of the relation and
 * the target the range tag. A name the table lacks has no tags. Null when the link is allowed.
 */
function linkTableRefusal(root: WikiRoot, kind: string, tags: readonly string[], target: string): string | null {
  return relationTableRefusal(activeRelationSchema(root), kind, tags, () => readEntry(root, target)?.tags ?? []);
}

/**
 * Checks the links of a save as linkPage checks them, before the entry is written, so a refused link writes nothing. The relation table is
 * checked with the tags the entry is written with. A replacement under the title of the page it replaces is an edit of that page, which
 * keeps a relations line this version does not read; linkPage refuses such a page, so the save is refused first.
 */
function checkLinksBeforeWrite(root: WikiRoot, title: string, links: LinkRequest, tags: readonly string[], replaced: Found | null): void {
  if (replaced?.entry.source === 'wiki' && resolvePageFilename(root, title) === replaced.entry.id) {
    const page = readPage(root, replaced.entry.id);
    const unreadable = page === null ? undefined : unreadableRelationsReason(page);
    if (unreadable !== undefined) throw new Error(unreadable);
  }
  for (const to of links.ids) {
    const refusal = linkTableRefusal(root, links.kind, tags, to);
    if (refusal !== null) throw new Error(`relation refused: ${refusal}`);
  }
}

/**
 * Stores the links of a save on its entry, one per linked id. A link that is already stored is not added again. The entry is written
 * already, so a link that fails here is reported on its outcome and does not fail the call.
 */
function linkEntry(root: WikiRoot, id: string, request: LinkRequest): LinkOutcome[] {
  return request.ids.map(to => {
    try {
      return { to, rel: request.kind, added: linkPage(root, { page: id, rel: request.kind, to, evidence: request.evidence }).added };
    } catch (error) {
      return { to, rel: request.kind, added: false, error: errorText(error) };
    }
  });
}

function save(place: Place, args: MemorySaveArgs, mirror: string | undefined, links: LinkRequest | null): SaveResult {
  if (args.replaces !== undefined && args.keep_both === true) {
    throw new Error('give replaces or keep_both, not both');
  }
  const draft: Draft = { title: args.title, content: args.content };
  const judged = findAll(place.stores, draft);
  const found = judged.found;

  const identical = found.find(f => sameStore(f.root, place.target) && f.entry.source === 'wiki'
    && holdsText(readEntry(place.target, f.entry.id), draft));
  if (identical !== undefined) {
    if (hasNewFields(args)) {
      throw new Error(`the text is already active as ${identical.entry.id}, so nothing was written; change its fields with memory_entry edit`);
    }
    if (links !== null) {
      throw new Error(`the text is already active as ${identical.entry.id}, so nothing was written; link it with memory_entry link`);
    }
    if (args.replaces !== undefined && args.replaces !== identical.entry.id) {
      if (isActive(place.target, found, args.replaces)) {
        throw new Error(
          `the text is already active as ${identical.entry.id}, so nothing was written. To retire ${args.replaces} too, ${retireWayOf(place, found, args.replaces)}`,
        );
      }
      // A project entry that this text already superseded is retired: the entry of its id in the library is another one, not named.
      const retired = readEntry(place.target, args.replaces)?.supersededBy === identical.entry.id;
      const other = retired ? null : otherLibraryOf(place, found, args.replaces);
      if (other !== null) {
        throw new Error(
          `the text is already active as ${identical.entry.id}, so nothing was written; ${args.replaces} is in ${storeNameOf(other)}, and this save does not retire it`,
        );
      }
    }
    const entry = readEntry(place.target, identical.entry.id);
    if (!holdsText(entry, draft)) throw new Error(`the entry ${identical.entry.id} cannot be read after it was judged`);
    return savedOf(place, draft, entry.id, entry.path, null, true, judged.unavailable, []);
  }

  if (args.replaces === undefined && args.keep_both !== true && found.length > 0) {
    return needsChoice(place, draft, judged);
  }

  let replaced: Found | null = null;
  if (args.replaces !== undefined) {
    const match = found.find(f => f.entry.id === args.replaces && sameStore(f.root, place.target));
    if (match === undefined) {
      const other = otherLibraryOf(place, found, args.replaces);
      if (other !== null) {
        throw new Error(`${args.replaces} is in ${storeNameOf(other)}: save with keep_both, or with the scope of that library`);
      }
      return staleOf(place, draft);
    }
    if (!match.entry.replaceable) {
      throw new Error(
        `${args.replaces} is a ${match.entry.source} entry, which memory_save does not replace: change it with ${match.entry.change}, or save with keep_both`,
      );
    }
    if (!holds(match.entry, args)) return staleOf(place, draft);
    replaced = match;
  }

  // A replacement keeps the tags and sources of the entry it replaces, as a correct does: the type and the other tags the call leaves out.
  const replacedEntry = replaced?.entry.source === 'wiki' ? readEntry(replaced.root, replaced.entry.id) : null;
  const kept = replacedEntry?.tags ?? [];
  const tags = tagsOf(args.tags, typeFor(args.type, hasEpisode(args)), kept);
  if (links !== null) checkLinksBeforeWrite(place.target, args.title, links, tags, replaced);
  const input: EntryInput & { decidedOn: string } = {
    title: args.title,
    body: args.content,
    about: args.about,
    evidence: args.evidence,
    tags,
    aliases: args.aliases,
    sources: sourcesFor(replacedEntry?.sources ?? [], args.source, mirror),
    confidence: args.confidence,
    movedFromNote: args.movedFromNote,
    decidedOn: args.decided_at ?? localDay(new Date()),
  };
  let ref: EntryRef;
  try {
    ref = write(place.target, input, replaced?.entry ?? null);
  } catch (error) {
    if (error instanceof EntryChangedError) return staleOf(place, draft);
    throw error;
  }
  // The links go on the written entry before it is approved, so the approval names the text that is stored, links included.
  const outcomes = links === null ? [] : linkEntry(place.target, ref.id, links);
  return savedOf(place, draft, ref.id, ref.path, replaced?.entry ?? null, false, judged.unavailable, outcomes);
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
    const mirrorDir = noProject.kind === 'folder' ? noProject.dir : null;
    return { target: library, stores, project: null, mirrorDir, reason: NO_PROJECT_REASON[noProject.kind] };
  }
  const library = globalWikiOf(root);
  if (scope === 'global') return { target: library, stores: [library, root], project: root, mirrorDir: root, reason: null };
  return { target: root, stores: [root, library], project: root, mirrorDir: root, reason: null };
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
    + 'A call with preview writes nothing and lists similar entries (wiki pages of the project and of the global library, Claude Code notes, and the rules, notes and notepad of the project), each with where it is kept and the command that changes it. '
    + 'When similar entries exist, a save waits: name a wiki page or a Claude Code note of the same store with replaces and expected_revision '
    + '(for a Claude Code note: expected_sha256), or set keep_both. A rule, a note or a notepad entry is changed with its own command, not replaced. '
    + 'A source that could not be read is named in unavailable and does not stop the save. '
    + 'When the entry changed since the preview, the result is stale_preview with a new preview and nothing is written. '
    + 'Without scope the entry goes to this project, or to the global library when the server runs only the memory tools. '
    + 'A directory in no project (the home directory, a filesystem root, or a folder outside git) saves to the global library, and the result gives the reason; scope project is refused in the home directory and a filesystem root. '
    + 'linked_ids with link_kind (a relation name) and evidence (a quote from the text) link the saved entry to active entries of the same store; a refused link refuses the call, and nothing is written. '
    + 'Optional fields: type (one tag type:<value>), tags, aliases, source, confidence, movedFromNote, mirrors (an absolute file of the project that the entry mirrors; the save is refused unless that file is there now), and the four episode_ parts, which replace content. '
    + 'scope "global" saves to the global library, which holds for every project.',
  schema: memorySaveShape,
  handler: async (rawArgs) => {
    const parsed = z.object(memorySaveShape).strict().safeParse(rawArgs);
    if (!parsed.success) return failure(argsProblem('memory_save', parsed.error));
    let args: MemorySaveArgs;
    try {
      args = { ...parsed.data, title: toLf(parsed.data.title), content: bodyOf(parsed.data) };
    } catch (error) {
      return failure(`Error saving memory: ${errorText(error)}`);
    }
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
      // A mirror is checked here, also for a preview, so a file that cannot be mirrored is reported before anything is judged.
      const mirror = args.mirrors === undefined ? undefined : mirrorSource(args.mirrors, place.mirrorDir);
      // The links are checked here, also for a preview: a refused link refuses the call before anything is judged.
      const links = linkRequestOf(place, args);
      if (args.preview === true) {
        return reply({ status: 'needs_choice', preview: previewOf(place, draft, findAll(place.stores, draft)) });
      }
      const refusal = memoryWriteRefusal();
      if (refusal !== null) return failure(refusal);
      return reply(save(place, args, mirror, links));
    } catch (error) {
      return failure(`Error saving memory: ${errorText(error)}`);
    }
  },
};
