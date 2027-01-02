/**
 * memory_entry: show, list, and change one memory entry without losing its history.
 *
 * An entry is a wiki page placed by resolveMemoryLocation (features/memory/entries.ts). show, list and history only read.
 * edit, withdraw and undo write through runWikiLifecycle, so every change is a stored version and undo reverts it. Nothing
 * is removed: a withdrawn entry keeps its text in the history. link and unlink store or remove one relation between two
 * entries (hooks/wiki/relations.ts); neither touches the target entry. neighbors lists the relations within one to three steps of
 * an entry, in either direction, and shows only approved, active entries (hooks/wiki/graph.ts). The write actions refuse first when
 * memory writes are off; the read actions keep working.
 *
 * scope "global" addresses the global library (features/memory/global.ts) instead of the project. Its entries are kept apart
 * from the project entries, even under the same file name. A directory in no project (the home directory, a filesystem root, or a
 * folder outside git) addresses the library by default, and scope project is refused in the home directory and a filesystem root.
 * link, unlink and neighbors work on the library as on a project. A relation between a project entry and a library entry is refused.
 *
 * show also opens a ref that recall_search prints (features/memory/entry-ref.ts): a page of this project, a linked worktree, the library,
 * the team folder, another consented project, a note or directive of the project memory, or a note of an allowed Claude Code notes folder.
 * A ref names its source, so it needs no scope. A note of a notes folder is read only: it is opened while its folder is allowed, and no
 * action here changes it.
 * With OMC_PRIVATE_TAGS=1 the private blocks are left out of the text show returns.
 */

import { randomUUID } from 'crypto';
import { z } from 'zod';
import { maskForStorage } from '../../scripts/lib/tool-output-redact.mjs';
import { stripPrivate } from '../../scripts/lib/private-tags.mjs';
import { memorySwitch } from '../../scripts/lib/memory-switch.cjs';
import { isApproved, isGlobalApproved } from '../features/memory/approvals.js';
import { type EntryRecord, listEntries, readEntry } from '../features/memory/entries.js';
import { consentedCheckoutOf, linkedWorktreeWikiOf, pageFileOf, parseEntryRef } from '../features/memory/entry-ref.js';
import { globalWikiOf } from '../features/memory/global.js';
import { readNotesFolderEntries } from '../features/memory/native-source.js';
import { listNotesFolders, type NotesFolder, ProjectRegistryError } from '../features/memory/projects.js';
import { MIRROR_SOURCE_PREFIX, mirrorOf, mirrorPresence, mirrorSource, sourcesFor } from '../features/memory/source-presence.js';
import { readTeamEntries } from '../features/memory/team.js';
import { memoryWriteRefusal } from '../features/memory/write-gate.js';
import { directiveId } from '../hooks/project-memory/directive-lifecycle.js';
import { noteId } from '../hooks/project-memory/note-id.js';
import { loadProjectMemory } from '../hooks/project-memory/index.js';
import { historyEnabled, unsafePageFilename } from '../hooks/wiki/history.js';
import { nativeMemoryDocs } from '../hooks/wiki/memory-index.js';
import { MOVED_NOTE_SOURCE_PREFIX, runWikiLifecycle, type WikiLifecycleEffect } from '../hooks/wiki/lifecycle.js';
import { formatPageHistory, listPageVersions } from '../hooks/wiki/past-time.js';
import { edgeLine, NEIGHBOR_LIMIT, NEIGHBOR_MAX_HOPS, neighborhoodOf } from '../hooks/wiki/graph.js';
import { linkPage, unlinkPage } from '../hooks/wiki/relations.js';
import { projectOfWiki, readPage, resolvePageReference, type WikiRoot } from '../hooks/wiki/storage.js';
import { NO_PROJECT_REASON, noProjectOf, resolveMemoryLocation } from '../lib/memory-location.js';
import { trustedDirectory } from '../lib/trusted-directory.js';
import { argsProblem, entryFieldsShape, episodeBodyOf, hasEpisode, TYPE_TAG_PREFIX, tagsOf, typeFor } from './memory-save.js';
import type { ToolDefinition } from './types.js';

const WRITE_ACTIONS: ReadonlySet<string> = new Set(['edit', 'withdraw', 'undo', 'link', 'unlink']);

const NOTE_WRITE_REFUSAL = 'A note of a Claude Code notes folder is read only: memory_entry cannot edit, withdraw, link or unlink it. Nothing changed.';

const CROSS_SCOPE_REFUSAL = 'A relation between a project entry and a global library entry is refused. Nothing changed.';

const memoryEntrySchema = {
  action: z.enum(['show', 'list', 'history', 'edit', 'withdraw', 'undo', 'link', 'unlink', 'neighbors']).describe('Operation to run'),
  scope: z.enum(['project', 'global']).optional().describe('project (default): the entries of this project; global: the global library that every project reads'),
  id: z.string().max(1000).optional().describe('Entry id: its file name as list shows it (e.g., "cache-ttl.md"). show also takes a ref from recall_search (e.g., "project:cache-ttl"). show, history, edit, withdraw, link, unlink, neighbors'),
  content: z.string().max(50_000).optional().describe('edit: the new text of the entry; its title and id stay'),
  expected_revision: z.number().int().min(1).optional().describe('edit, withdraw: revision the entry must have now, as show reports it'),
  target: z.string().max(128).optional().describe('undo: request_id of the operation to revert, as history shows it'),
  reason: z.string().max(500).optional().describe('edit, withdraw, undo: why the change is made; kept in the log'),
  request_id: z.string().max(128).optional().describe('edit, withdraw, undo: id of this request; a repeat returns the same result (default: a new id)'),
  relation: z.string().max(64).optional().describe('link, unlink: the relation name, e.g. causes, supports, contradicts or depends_on; a name of the wiki SCHEMA.md Relations table keeps the tags of that table'),
  to: z.string().max(200).optional().describe('link, unlink: title or file name of the other entry'),
  hops: z.number().int().min(1).max(NEIGHBOR_MAX_HOPS).optional().describe(`neighbors: steps from the entry, 1 to ${NEIGHBOR_MAX_HOPS} (default 1)`),
  mirrors: z.string().optional().describe('edit: absolute file of the project that the entry mirrors, checked as memory_save checks it; an empty text removes the mirror'),
  evidence: z.string().max(500).optional().describe('link: a quote from the entry that states the relation; it must appear in the entry text'),
  ...entryFieldsShape,
  tags: z.array(z.string()).optional().describe('edit: tags the entry gets; list: only the entries that have all of them'),
  about: z.array(z.string()).optional().describe('edit: files, issues or components the entry is about'),
  limit: z.number().int().min(1).max(100).optional().describe('list: entries per page, newest first (default 10)'),
  offset: z.number().int().min(0).optional().describe('list: entries to skip'),
  workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
};

type MemoryEntryArgs = z.infer<z.ZodObject<typeof memoryEntrySchema>>;

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

function result(text: string): ToolResult {
  return { content: [{ type: 'text' as const, text }] };
}

function failure(text: string): ToolResult {
  return { content: [{ type: 'text' as const, text }], isError: true };
}

/** The memory root of the project directory, the one the entries of features/memory/entries.ts are kept in. */
function entryRoot(project: string): string {
  if (noProjectOf(project)?.kind === 'home') {
    throw new Error(`scope project needs a project, and ${NO_PROJECT_REASON.home}. Use scope global, or run from a project directory.`);
  }
  const location = resolveMemoryLocation(project, process.env);
  if (!location.ok) throw new Error(location.reason);
  return location.projectRoot;
}

/**
 * The wiki an action addresses: the project root of the directory, or the global library. A directory in no project addresses the
 * library of that directory by default, and scope global addresses it too.
 */
function wikiOf(project: string, scope: MemoryEntryArgs['scope']): WikiRoot {
  const noProject = noProjectOf(project);
  if (scope === 'global') return globalWikiOf(noProject?.dir ?? project);
  if (scope === undefined && noProject !== null) return globalWikiOf(noProject.dir);
  return entryRoot(project);
}

/**
 * The refusal when the target of a link is in the other scope: a relation between a project entry and a library entry is refused.
 * Null when the target is in the wiki of the call, or in neither, which linkPage then reports. A directory in no project has no
 * project wiki, so it has nothing to cross into.
 */
function crossScopeRefusal(project: string, wiki: WikiRoot, to: string): string | null {
  const other: WikiRoot | null = typeof wiki === 'string' ? globalWikiOf(project) : wiki.project;
  if (other === null) return null;
  if (readPage(wiki, resolvePageReference(wiki, to)) !== null) return null;
  return readPage(other, resolvePageReference(other, to)) === null ? null : CROSS_SCOPE_REFUSAL;
}

function need(action: string, value: string | undefined, name: string): string {
  if (value === undefined || value === '') throw new Error(`${action} needs ${name}`);
  return value;
}

function expectedRevisionOf(args: MemoryEntryArgs): number {
  if (args.expected_revision === undefined) throw new Error(`${args.action} needs expected_revision`);
  return args.expected_revision;
}

function show(wiki: WikiRoot, id: string): ToolResult {
  const entry = readEntry(wiki, id);
  if (entry === null) return failure(`Entry not found: ${id}`);
  const lines = [
    `title: ${entry.title}`,
    `id: ${entry.id}`,
    `state: ${entry.lifecycle}`,
    `approval: ${approvedOf(wiki, entry) ? 'approved' : 'not approved'}`,
    `revision: ${entry.revision}`,
    `created: ${entry.created}`,
  ];
  if (entry.validFrom !== undefined) lines.push(`valid from: ${entry.validFrom}`);
  if (entry.validUntil !== undefined) lines.push(`valid until: ${entry.validUntil}`);
  if (entry.supersedes.length > 0) lines.push(`replaces: ${entry.supersedes.join(', ')}`);
  if (entry.supersededBy !== undefined) lines.push(`replaced by: ${entry.supersededBy}`);
  if (entry.category !== undefined) lines.push(`category: ${entry.category}`);
  if (entry.confidence !== undefined) lines.push(`confidence: ${entry.confidence}`);
  if (entry.origin !== undefined) lines.push(`origin: ${entry.origin}`);
  if (entry.tags.length > 0) lines.push(`tags: ${entry.tags.join(', ')}`);
  if (entry.aliases.length > 0) lines.push(`aliases: ${entry.aliases.join(', ')}`);
  if (entry.sources.length > 0) lines.push(`sources: ${entry.sources.join(', ')}`);
  if (entry.about.length > 0) lines.push(`about: ${entry.about.join(', ')}`);
  if (entry.evidence !== undefined) lines.push(`evidence: ${entry.evidence}`);
  if (entry.movedFromNote !== undefined) lines.push(`moved from note: ${entry.movedFromNote}`);
  if (entry.replacedNote !== undefined) lines.push(`replaced note: ${entry.replacedNote.path}`);
  const mirror = mirrorOf(entry.sources);
  if (mirror !== undefined) lines.push(mirrorLine(mirror, projectOfWiki(wiki)));
  return result(`${lines.join('\n')}\n\n${shownText(entry.content.trim())}`);
}

/** The line show gives for the file an entry mirrors: whether the file is there, or why OMC cannot say. */
function mirrorLine(file: string, dir: string | null): string {
  const presence = mirrorPresence(file, dir);
  const state = presence.state === 'unknown' || presence.state === 'refused' ? `${presence.state}: ${presence.reason}` : presence.state;
  return `mirror: ${file} (${state})`;
}

/** The text as show returns it: its private blocks left out when OMC_PRIVATE_TAGS=1, as the learner and the recall leave them out. */
function shownText(text: string): string {
  return process.env.OMC_PRIVATE_TAGS === '1' ? stripPrivate(text) : text;
}

/** The entry a ref from recall_search names: its source is read from the ref's kind, so the scope is not read. */
async function showRef(text: string, project: string): Promise<ToolResult> {
  const ref = parseEntryRef(text);
  if (ref === null) return failure(`Not a memory ref: ${text}. Use a ref that recall_search prints, or a file name from list.`);
  switch (ref.kind) {
    case 'project':
      return show(entryRoot(project), pageFileOf(ref.slug));
    case 'library':
      return show(wikiOf(project, 'global'), pageFileOf(ref.slug));
    case 'branch': {
      const wiki = linkedWorktreeWikiOf(entryRoot(project), ref.branch);
      return wiki === null ? failure(`Entry not found: ${text}`) : show(wiki, pageFileOf(ref.slug));
    }
    case 'other': {
      // Consent is read now, not when the ref was printed: a project whose consent was withdrawn is not opened.
      const checkout = consentedCheckoutOf(ref.project);
      if (checkout === null) return failure(`Entry not found: ${text}. Its project is not consented on this computer.`);
      // Another project serves only its active pages, as the search does.
      const file = pageFileOf(ref.slug);
      return readEntry(checkout, file)?.lifecycle === 'active' ? show(checkout, file) : failure(`Entry not found: ${text}`);
    }
    case 'team': {
      const entry = readTeamEntries(entryRoot(project)).find((item) => item.id.replace(/\.md$/, '') === ref.slug);
      if (entry === undefined) return failure(`Entry not found: ${text}`);
      return result(`title: ${entry.title}\nid: ${entry.id}\n\n${shownText(entry.content.trim())}`);
    }
    case 'note':
    case 'directive': {
      const memory = await loadProjectMemory(entryRoot(project));
      const body = ref.kind === 'note'
        ? memory?.customNotes.find((note) => noteId(note) === ref.id)?.content
        : memory?.userDirectives.find((directive) => directiveId(directive) === ref.id)?.directive;
      if (body === undefined) return failure(`Entry not found: ${text}`);
      return result(`${ref.kind}: ${ref.id}\n\n${shownText(body.trim())}`);
    }
    case 'claude-note': {
      const doc = nativeMemoryDocs(entryRoot(project)).find((item) => item.id === ref.id);
      if (doc === undefined) return failure(`Entry not found: ${text}`);
      return result(`${doc.title}\n\n${shownText(doc.content.trim())}`);
    }
    case 'notes':
      return showNote(ref.folder, ref.id, text);
  }
}

/**
 * A note of a Claude Code notes folder, opened only while the folder is allowed on this computer. The allowance is read at the call, so a
 * folder withdrawn after the search that printed the ref is not opened. The note is read here and never written.
 */
function showNote(folder: string, id: string, text: string): ToolResult {
  if (!memorySwitch('memory', process.env)) return failure(`Not opened: ${text}. Memory is off on this computer.`);
  let folders: NotesFolder[];
  try {
    folders = listNotesFolders();
  } catch (error) {
    if (error instanceof ProjectRegistryError) return failure(`Not opened: ${text}. The list of allowed folders cannot be read.`);
    throw error;
  }
  const allowed = folders.find(item => item.name === folder && item.consent);
  if (allowed === undefined) return failure(`Not opened: ${text}. Its notes folder is not allowed on this computer.`);
  const note = readNotesFolderEntries(allowed.memoryDir).find(item => item.id === id);
  if (note === undefined) return failure(`Entry not found: ${text}`);
  return result(`${note.title}\n\n${shownText(note.body)}`);
}

/** The entries a list shows per page when the call names no limit. */
const LIST_PAGE = 10;
/** The most common tags a list without a filter shows. */
const LIST_TOP_TAGS = 20;

/** True when the text of the entry is approved for automatic prompts: the project or the library approves this exact text. */
function approvedOf(wiki: WikiRoot, entry: EntryRecord): boolean {
  return typeof wiki === 'string' ? isApproved(wiki, entry.id, entry.sha256) : isGlobalApproved(entry.id, entry.sha256);
}

/** The type of an entry: the value of its type tag, or undefined for an entry that has none. */
function typeOfEntry(entry: EntryRecord): string | undefined {
  const tag = entry.tags.find(item => item.startsWith(TYPE_TAG_PREFIX));
  return tag === undefined ? undefined : tag.slice(TYPE_TAG_PREFIX.length);
}

/** The day an entry is dated by: its decision day, or the day it was created when it has none. */
function dayOf(entry: EntryRecord): string {
  return entry.validFrom ?? entry.created.slice(0, 10);
}

/** Newest first: by decision day, then by creation time, then by id. */
function newestFirst(a: EntryRecord, b: EntryRecord): number {
  return dayOf(b).localeCompare(dayOf(a)) || b.created.localeCompare(a.created) || a.id.localeCompare(b.id);
}

/** The values with their counts: the most common first, then by name. */
function countsOf(values: string[]): Array<[string, number]> {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return Array.from(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

/**
 * The active entries, newest first, one per line with its day, type and approval. Withdrawn and replaced entries are not listed. Without a
 * type or tag filter the list starts with the number of entries, their types and the most common tags.
 */
function list(wiki: WikiRoot, args: MemoryEntryArgs): ToolResult {
  const active = listEntries(wiki).filter(entry => entry.lifecycle === 'active');
  if (active.length === 0) return result('No memory entries.');
  const wanted = args.tags ?? [];
  const filtered = args.type !== undefined || wanted.length > 0;
  const matching = active
    .filter(entry => args.type === undefined || typeOfEntry(entry) === args.type)
    .filter(entry => wanted.every(tag => entry.tags.includes(tag)))
    .sort(newestFirst);
  const offset = args.offset ?? 0;
  const page = matching.slice(offset, offset + (args.limit ?? LIST_PAGE));
  const lines: string[] = [];
  if (!filtered) {
    lines.push(`${active.length} active ${active.length === 1 ? 'entry' : 'entries'}.`);
    const types = countsOf(active.map(entry => typeOfEntry(entry) ?? 'untyped'));
    lines.push(`Types: ${types.map(([type, count]) => `${type} ${count}`).join(', ')}.`);
    const tags = countsOf(active.flatMap(entry => entry.tags.filter(tag => !tag.startsWith(TYPE_TAG_PREFIX))));
    lines.push(`Top tags: ${tags.slice(0, LIST_TOP_TAGS).map(([tag, count]) => `${tag} ${count}`).join(', ') || 'none'}.`);
  }
  if (page.length === 0) {
    lines.push(matching.length === 0 ? 'No entries match.' : 'No entries on this page.');
  } else {
    lines.push(`Entries ${offset + 1}-${offset + page.length} of ${matching.length}, newest first:`);
    for (const entry of page) {
      const approval = approvedOf(wiki, entry) ? 'approved' : 'not approved';
      lines.push(`- ${entry.id} | ${entry.title} | ${dayOf(entry)} | ${typeOfEntry(entry) ?? '-'} | ${approval} | revision ${entry.revision}`);
    }
  }
  return result(lines.join('\n'));
}

/**
 * The relations within a number of steps of an entry, one line each with the hop it is listed at. Only active entries the user approved
 * are shown: a withdrawn or unapproved entry is neither listed nor walked through. The entry itself is shown as the call names it.
 */
function neighbors(wiki: WikiRoot, id: string, hops: number): ToolResult {
  if (readEntry(wiki, id) === null) return failure(`Entry not found: ${id}`);
  const shown = new Set(
    listEntries(wiki)
      .filter(entry => entry.lifecycle === 'active' && approvedOf(wiki, entry))
      .map(entry => entry.id),
  );
  const around = neighborhoodOf(wiki, id, { hops, visible: filename => shown.has(filename) });
  if (around.edges.length === 0) return result(`No neighbors of ${id} within ${hops} ${hops === 1 ? 'step' : 'steps'}.`);
  const lines = around.edges.map(({ hop, edge }) => `hop ${hop}: ${edgeLine(edge)}`);
  if (around.limited) lines.push(`Limit of ${NEIGHBOR_LIMIT} relations reached: more neighbors exist and are not shown.`);
  return result(lines.join('\n'));
}

/** True when the call names a field an edit changes, besides the content. */
function changesFields(args: MemoryEntryArgs): boolean {
  return args.type !== undefined || args.tags !== undefined || args.aliases !== undefined || args.about !== undefined
    || args.source !== undefined || args.confidence !== undefined || args.movedFromNote !== undefined || args.mirrors !== undefined || hasEpisode(args);
}

/**
 * The text an edit stores: the content or the episode parts the call gives. A call that gives neither keeps the text the entry has;
 * the text is read back without its heading, which the edit writes again.
 */
function editedBody(args: MemoryEntryArgs, current: EntryRecord): string {
  const episode = episodeBodyOf(args);
  if (episode !== null && args.content !== undefined) throw new Error('give content or the four episode parts, not both');
  if (episode !== null) return episode;
  if (args.content !== undefined) return args.content;
  if (!changesFields(args)) throw new Error('edit needs content, episode parts, or a field to change');
  const heading = `# ${current.title}\n\n`;
  const text = current.content.replace(/^\s*/, '');
  if (!text.startsWith(heading)) throw new Error('the text of this entry is laid out another way: give content with the edit');
  return text.slice(heading.length).replace(/\n$/, '');
}

function history(wiki: WikiRoot, id: string): ToolResult {
  if (!historyEnabled()) return failure('Error reading memory history: needs OMC_MEMORY=1 or OMC_WIKI_HISTORY=1 when the MCP server starts.');
  if (unsafePageFilename(id)) return failure(`Entry not found: ${id}`);
  const versions = listPageVersions(wiki, id);
  if (versions.length === 0) return failure(`Entry not found: ${id}`);
  return result(formatPageHistory(id, versions));
}

function writtenRevision(effects: WikiLifecycleEffect[]): number {
  const written = effects.find(effect => effect.kind === 'write');
  if (written?.kind !== 'write') throw new Error('the edit wrote no version');
  return written.revisionAfter;
}

/**
 * The sources an edit gives the entry. mirrors is checked as memory_save checks it, against the project of the wiki. An empty mirrors
 * removes the mirror; without mirrors the entry keeps it.
 */
function editSourcesOf(current: EntryRecord, args: MemoryEntryArgs, wiki: WikiRoot): string[] | undefined {
  if (args.mirrors === undefined) return sourcesFor(current.sources, args.source, undefined);
  if (args.mirrors === '') {
    // sourcesFor keeps the mirror and the moved note when it is given neither, so both are dropped here. The lifecycle writes the moved
    // note again from movedFromNote, which a write that names sources keeps, and refuses a moved note among the sources it is given.
    const kept = sourcesFor(current.sources, args.source, undefined) ?? current.sources;
    return kept.filter(item => !item.startsWith(MIRROR_SOURCE_PREFIX) && !item.startsWith(MOVED_NOTE_SOURCE_PREFIX));
  }
  return sourcesFor(current.sources, args.source, mirrorSource(args.mirrors, projectOfWiki(wiki)));
}

async function run(args: MemoryEntryArgs): Promise<ToolResult> {
  if (WRITE_ACTIONS.has(args.action)) {
    const refusal = memoryWriteRefusal();
    if (refusal !== null) return failure(refusal);
    if (args.id !== undefined && parseEntryRef(args.id)?.kind === 'notes') return failure(NOTE_WRITE_REFUSAL);
  }
  const project = args.workingDirectory ?? trustedDirectory();
  switch (args.action) {
    case 'show': {
      const id = need(args.action, args.id, 'id');
      return id.includes(':') ? showRef(id, project) : show(wikiOf(project, args.scope), id);
    }
    case 'list':
      return list(wikiOf(project, args.scope), args);
    case 'history':
      return history(wikiOf(project, args.scope), need(args.action, args.id, 'id'));
    case 'edit': {
      const id = need(args.action, args.id, 'id');
      const wiki = wikiOf(project, args.scope);
      const current = readEntry(wiki, id);
      if (current === null) throw new Error(`Entry not found: ${id}`);
      const retag = args.tags !== undefined || args.type !== undefined || hasEpisode(args);
      const receipt = runWikiLifecycle(wiki, {
        action: 'edit',
        page: id,
        content: maskForStorage(editedBody(args, current)),
        tags: retag ? tagsOf(args.tags, typeFor(args.type, hasEpisode(args)), current.tags) : undefined,
        aliases: args.aliases,
        about: args.about,
        sources: editSourcesOf(current, args, wiki),
        confidence: args.confidence,
        movedFromNote: args.movedFromNote === '' ? null : args.movedFromNote,
        expectedRevision: expectedRevisionOf(args),
        requestId: args.request_id ?? randomUUID(),
        reason: maskForStorage(need(args.action, args.reason, 'reason')),
      });
      return result(`Saved a new version of ${id}: revision ${writtenRevision(receipt.effects)}. Request ${receipt.requestId}; undo it with target ${receipt.requestId}.`);
    }
    case 'withdraw': {
      const id = need(args.action, args.id, 'id');
      const receipt = runWikiLifecycle(wikiOf(project, args.scope), {
        action: 'withdraw',
        page: id,
        expectedRevision: expectedRevisionOf(args),
        requestId: args.request_id ?? randomUUID(),
        reason: maskForStorage(need(args.action, args.reason, 'reason')),
      });
      return result(`Withdrew ${id}: it is no longer served, and its text stays in the history. Request ${receipt.requestId}; undo it with target ${receipt.requestId}.`);
    }
    case 'undo': {
      const target = need(args.action, args.target, 'target');
      const receipt = runWikiLifecycle(wikiOf(project, args.scope), {
        action: 'undo',
        target,
        requestId: args.request_id ?? randomUUID(),
        reason: maskForStorage(need(args.action, args.reason, 'reason')),
      });
      return result(`Undid request ${target}. Request ${receipt.requestId}.`);
    }
    case 'link': {
      const wiki = wikiOf(project, args.scope);
      const id = need(args.action, args.id, 'id');
      const to = need(args.action, args.to, 'to');
      const refusal = crossScopeRefusal(project, wiki, to);
      if (refusal !== null) return failure(refusal);
      const linked = linkPage(wiki, {
        page: id,
        rel: need(args.action, args.relation, 'relation'),
        to,
        evidence: maskForStorage(need(args.action, args.evidence, 'evidence')),
      });
      const text = `${id} -[${linked.relation.rel}]-> ${linked.relation.to}`;
      return result(linked.added ? `Linked ${text}.` : `Already linked ${text}; nothing changed.`);
    }
    case 'unlink': {
      const id = need(args.action, args.id, 'id');
      const rel = need(args.action, args.relation, 'relation');
      const to = need(args.action, args.to, 'to');
      const removed = unlinkPage(wikiOf(project, args.scope), { page: id, rel, to });
      return result(`Unlinked ${id} from ${to} (${rel}): ${removed} relation${removed === 1 ? '' : 's'} removed. The other entry is unchanged.`);
    }
    case 'neighbors': {
      const id = need(args.action, args.id, 'id');
      return neighbors(wikiOf(project, args.scope), id, args.hops ?? 1);
    }
    default:
      return failure(`Unknown memory_entry action: ${String(args.action)}. Use show, list, history, edit, withdraw, undo, link, unlink or neighbors. Entries are never deleted.`);
  }
}

export const memoryEntryTool: ToolDefinition<typeof memoryEntrySchema> = {
  name: 'memory_entry',
  description: 'Show, list, or change a memory entry without losing its history. show and list read entries; history lists the stored versions of one. edit stores new text under the same file name and title (expected_revision must match the entry revision). withdraw stops serving an entry. undo reverts an earlier edit, withdraw or undo, given by target (the request id history shows). link relates an entry to another one by a relation name (causes, supports, contradicts, depends_on, or any other name), with a quote from the entry as evidence; unlink removes that relation and leaves both entries as they are; a link may name any relation. neighbors lists the relations within one to three steps (hops) of an entry, in either direction, with the hop each is listed at; it shows only approved, active entries. edit also takes the entry fields of memory_save (type, tags, aliases, source, confidence, movedFromNote, the episode parts), about, and mirrors (an absolute file of the project, checked as memory_save checks it; an empty mirrors removes it); list filters by type and tags and pages with limit and offset. Nothing is deleted. Write actions refuse while memory writes are off; reads still work. scope "global" works on the global library that every project reads, instead of this project; link, unlink and neighbors work there too, but a relation between a project entry and a library entry is refused. In a directory in no project (the home directory, a filesystem root, or a folder outside git) show, list, changes and links act on the global library by default; scope project is refused in the home directory and a filesystem root.',
  schema: memoryEntrySchema,
  handler: async (rawArgs: MemoryEntryArgs): Promise<ToolResult> => {
    // The server passes the raw arguments on, so they are checked here. The action is read as text: run() answers an unknown one itself.
    const parsed = z.object({ ...memoryEntrySchema, action: z.string() }).strict().safeParse(rawArgs);
    if (!parsed.success) return failure(argsProblem('memory_entry', parsed.error));
    try {
      return await run(parsed.data as MemoryEntryArgs);
    } catch (error) {
      return failure(`Error in memory_entry: ${error instanceof Error ? error.message : String(error)}`);
    }
  },
};
