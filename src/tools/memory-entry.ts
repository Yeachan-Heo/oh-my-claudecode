/**
 * memory_entry: show, list, and change one memory entry without losing its history.
 *
 * An entry is a wiki page placed by resolveMemoryLocation (features/memory/entries.ts). show, list and history only read.
 * edit, withdraw and undo write through runWikiLifecycle, so every change is a stored version and undo reverts it. Nothing
 * is removed: a withdrawn entry keeps its text in the history. link and unlink store or remove one relation between two
 * entries (hooks/wiki/relations.ts); neither touches the target entry. The write actions refuse first when memory writes
 * are off; the read actions keep working.
 *
 * scope "global" addresses the global library (features/memory/global.ts) instead of the project. Its entries are kept apart
 * from the project entries, even under the same file name. A directory in no project (the home directory, a filesystem root, or a
 * folder outside git) addresses the library by default, and scope project is refused in the home directory and a filesystem root.
 * link and unlink refuse the global library and a directory in no project: relations live in one project wiki.
 *
 * show also opens a ref that recall_search prints (features/memory/entry-ref.ts): a page of this project, a linked worktree, the library,
 * the team folder, another consented project, or a note or directive of the project memory. A ref names its source, so it needs no scope.
 * With OMC_PRIVATE_TAGS=1 the private blocks are left out of the text show returns.
 */

import { randomUUID } from 'crypto';
import { z } from 'zod';
import { maskForStorage } from '../../scripts/lib/tool-output-redact.mjs';
import { stripPrivate } from '../../scripts/lib/private-tags.mjs';
import { listEntries, readEntry } from '../features/memory/entries.js';
import { consentedCheckoutOf, linkedWorktreeWikiOf, pageFileOf, parseEntryRef } from '../features/memory/entry-ref.js';
import { globalWikiOf } from '../features/memory/global.js';
import { readTeamEntries } from '../features/memory/team.js';
import { memoryWriteRefusal } from '../features/memory/write-gate.js';
import { directiveId } from '../hooks/project-memory/directive-lifecycle.js';
import { noteId } from '../hooks/project-memory/note-id.js';
import { loadProjectMemory } from '../hooks/project-memory/index.js';
import { historyEnabled, unsafePageFilename } from '../hooks/wiki/history.js';
import { nativeMemoryDocs } from '../hooks/wiki/memory-index.js';
import { runWikiLifecycle, type WikiLifecycleEffect } from '../hooks/wiki/lifecycle.js';
import { formatPageHistory, listPageVersions } from '../hooks/wiki/past-time.js';
import { linkPage, unlinkPage } from '../hooks/wiki/relations.js';
import type { WikiRoot } from '../hooks/wiki/storage.js';
import { NO_PROJECT_REASON, noProjectOf, resolveMemoryLocation } from '../lib/memory-location.js';
import { trustedDirectory } from '../lib/trusted-directory.js';
import type { ToolDefinition } from './types.js';

const WRITE_ACTIONS: ReadonlySet<string> = new Set(['edit', 'withdraw', 'undo', 'link', 'unlink']);

const GLOBAL_RELATIONS_REFUSAL = 'link and unlink do not work on the global library: relations are kept in one project wiki, '
  + 'and a relation between a project entry and the global library is refused. Nothing changed.';

const NO_PROJECT_RELATIONS_REFUSAL = 'link and unlink do not work on the global library: relations are kept in a project wiki, '
  + 'and a directory in no project has only the library. Nothing changed.';

const memoryEntrySchema = {
  action: z.enum(['show', 'list', 'history', 'edit', 'withdraw', 'undo', 'link', 'unlink']).describe('Operation to run'),
  scope: z.enum(['project', 'global']).optional().describe('project (default): the entries of this project; global: the global library that every project reads'),
  id: z.string().max(1000).optional().describe('Entry id: its file name as list shows it (e.g., "cache-ttl.md"). show also takes a ref from recall_search (e.g., "project:cache-ttl"). show, history, edit, withdraw, link, unlink'),
  content: z.string().max(50_000).optional().describe('edit: the new text of the entry; its title and id stay'),
  expected_revision: z.number().int().min(1).optional().describe('edit, withdraw: revision the entry must have now, as show reports it'),
  target: z.string().max(128).optional().describe('undo: request_id of the operation to revert, as history shows it'),
  reason: z.string().max(500).optional().describe('edit, withdraw, undo: why the change is made; kept in the log'),
  request_id: z.string().max(128).optional().describe('edit, withdraw, undo: id of this request; a repeat returns the same result (default: a new id)'),
  relation: z.string().max(64).optional().describe('link, unlink: causes, supports, contradicts or depends_on, or a name of the wiki SCHEMA.md Relations table when it has one'),
  to: z.string().max(200).optional().describe('link, unlink: title or file name of the other entry'),
  evidence: z.string().max(500).optional().describe('link: a quote from the entry that states the relation; it must appear in the entry text'),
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

/** Why link or unlink cannot run for this call, or null. Relations are kept in a project wiki, and the library is not one. */
function relationRefusal(project: string, scope: MemoryEntryArgs['scope']): string | null {
  const noProject = noProjectOf(project);
  if (scope === 'global') return noProject === null ? GLOBAL_RELATIONS_REFUSAL : NO_PROJECT_RELATIONS_REFUSAL;
  if (scope === undefined && noProject !== null) return NO_PROJECT_RELATIONS_REFUSAL;
  return null;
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
    `revision: ${entry.revision}`,
  ];
  if (entry.validFrom !== undefined) lines.push(`valid from: ${entry.validFrom}`);
  if (entry.validUntil !== undefined) lines.push(`valid until: ${entry.validUntil}`);
  if (entry.supersededBy !== undefined) lines.push(`replaced by: ${entry.supersededBy}`);
  return result(`${lines.join('\n')}\n\n${shownText(entry.content.trim())}`);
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
  }
}

function list(wiki: WikiRoot): ToolResult {
  const entries = listEntries(wiki);
  if (entries.length === 0) return result('No memory entries.');
  return result(entries.map(entry => `- ${entry.id} | ${entry.title} | ${entry.lifecycle} | revision ${entry.revision}`).join('\n'));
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

async function run(args: MemoryEntryArgs): Promise<ToolResult> {
  if (WRITE_ACTIONS.has(args.action)) {
    const refusal = memoryWriteRefusal();
    if (refusal !== null) return failure(refusal);
  }
  const project = args.workingDirectory ?? trustedDirectory();
  switch (args.action) {
    case 'show': {
      const id = need(args.action, args.id, 'id');
      return id.includes(':') ? showRef(id, project) : show(wikiOf(project, args.scope), id);
    }
    case 'list':
      return list(wikiOf(project, args.scope));
    case 'history':
      return history(wikiOf(project, args.scope), need(args.action, args.id, 'id'));
    case 'edit': {
      const id = need(args.action, args.id, 'id');
      const receipt = runWikiLifecycle(wikiOf(project, args.scope), {
        action: 'edit',
        page: id,
        content: maskForStorage(need(args.action, args.content, 'content')),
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
      const refusal = relationRefusal(project, args.scope);
      if (refusal !== null) return failure(refusal);
      const id = need(args.action, args.id, 'id');
      const linked = linkPage(entryRoot(project), {
        page: id,
        rel: need(args.action, args.relation, 'relation'),
        to: need(args.action, args.to, 'to'),
        evidence: maskForStorage(need(args.action, args.evidence, 'evidence')),
      });
      const text = `${id} -[${linked.relation.rel}]-> ${linked.relation.to}`;
      return result(linked.added ? `Linked ${text}.` : `Already linked ${text}; nothing changed.`);
    }
    case 'unlink': {
      const refusal = relationRefusal(project, args.scope);
      if (refusal !== null) return failure(refusal);
      const id = need(args.action, args.id, 'id');
      const rel = need(args.action, args.relation, 'relation');
      const to = need(args.action, args.to, 'to');
      const removed = unlinkPage(entryRoot(project), { page: id, rel, to });
      return result(`Unlinked ${id} from ${to} (${rel}): ${removed} relation${removed === 1 ? '' : 's'} removed. The other entry is unchanged.`);
    }
    default:
      return failure(`Unknown memory_entry action: ${String(args.action)}. Use show, list, history, edit, withdraw, undo, link or unlink. Entries are never deleted.`);
  }
}

export const memoryEntryTool: ToolDefinition<typeof memoryEntrySchema> = {
  name: 'memory_entry',
  description: 'Show, list, or change a memory entry without losing its history. show and list read entries; history lists the stored versions of one. edit stores new text under the same file name and title (expected_revision must match the entry revision). withdraw stops serving an entry. undo reverts an earlier edit, withdraw or undo, given by target (the request id history shows). link relates an entry to another one by causes, supports, contradicts or depends_on (or a relation of the wiki SCHEMA.md table), with a quote from the entry as evidence; unlink removes that relation and leaves both entries as they are. Nothing is deleted. Write actions refuse while memory writes are off; reads still work. scope "global" works on the global library that every project reads, instead of this project; link and unlink do not work there. In a directory in no project (the home directory, a filesystem root, or a folder outside git) show, list and changes act on the global library by default; scope project is refused in the home directory and a filesystem root, and link and unlink do not work there.',
  schema: memoryEntrySchema,
  handler: async (args: MemoryEntryArgs): Promise<ToolResult> => {
    try {
      return await run(args);
    } catch (error) {
      return failure(`Error in memory_entry: ${error instanceof Error ? error.message : String(error)}`);
    }
  },
};
