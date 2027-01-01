/**
 * memory_entry: show, list, and change one memory entry without losing its history.
 *
 * An entry is a wiki page placed by resolveMemoryLocation (features/memory/entries.ts). show, list and history only read.
 * edit, withdraw and undo write through runWikiLifecycle, so every change is a stored version and undo reverts it. Nothing
 * is removed: a withdrawn entry keeps its text in the history. link and unlink store or remove one relation between two
 * entries (hooks/wiki/relations.ts); neither touches the target entry. The write actions refuse first when memory writes
 * are off; the read actions keep working.
 */

import { randomUUID } from 'crypto';
import { z } from 'zod';
import { maskForStorage } from '../../scripts/lib/tool-output-redact.mjs';
import { listEntries, readEntry } from '../features/memory/entries.js';
import { memoryWriteRefusal } from '../features/memory/write-gate.js';
import { historyEnabled, unsafePageFilename } from '../hooks/wiki/history.js';
import { runWikiLifecycle, type WikiLifecycleEffect } from '../hooks/wiki/lifecycle.js';
import { formatPageHistory, listPageVersions } from '../hooks/wiki/past-time.js';
import { linkPage, unlinkPage } from '../hooks/wiki/relations.js';
import { resolveMemoryLocation } from '../lib/memory-location.js';
import type { ToolDefinition } from './types.js';

const WRITE_ACTIONS: ReadonlySet<string> = new Set(['edit', 'withdraw', 'undo', 'link', 'unlink']);

const memoryEntrySchema = {
  action: z.enum(['show', 'list', 'history', 'edit', 'withdraw', 'undo', 'link', 'unlink']).describe('Operation to run'),
  id: z.string().max(200).optional().describe('Entry id: its file name as list shows it (e.g., "cache-ttl.md"). show, history, edit, withdraw, link, unlink'),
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
  const location = resolveMemoryLocation(project, process.env);
  if (!location.ok) throw new Error(location.reason);
  return location.projectRoot;
}

function need(action: string, value: string | undefined, name: string): string {
  if (value === undefined || value === '') throw new Error(`${action} needs ${name}`);
  return value;
}

function expectedRevisionOf(args: MemoryEntryArgs): number {
  if (args.expected_revision === undefined) throw new Error(`${args.action} needs expected_revision`);
  return args.expected_revision;
}

function show(project: string, id: string): ToolResult {
  const entry = readEntry(project, id);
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
  return result(`${lines.join('\n')}\n\n${entry.content.trim()}`);
}

function list(project: string): ToolResult {
  const entries = listEntries(project);
  if (entries.length === 0) return result('No memory entries.');
  return result(entries.map(entry => `- ${entry.id} | ${entry.title} | ${entry.lifecycle} | revision ${entry.revision}`).join('\n'));
}

function history(project: string, id: string): ToolResult {
  if (!historyEnabled()) return failure('Error reading memory history: needs OMC_MEMORY=1 or OMC_WIKI_HISTORY=1 when the MCP server starts.');
  if (unsafePageFilename(id)) return failure(`Entry not found: ${id}`);
  const versions = listPageVersions(entryRoot(project), id);
  if (versions.length === 0) return failure(`Entry not found: ${id}`);
  return result(formatPageHistory(id, versions));
}

function writtenRevision(effects: WikiLifecycleEffect[]): number {
  const written = effects.find(effect => effect.kind === 'write');
  if (written?.kind !== 'write') throw new Error('the edit wrote no version');
  return written.revisionAfter;
}

function run(args: MemoryEntryArgs): ToolResult {
  if (WRITE_ACTIONS.has(args.action)) {
    const refusal = memoryWriteRefusal();
    if (refusal !== null) return failure(refusal);
  }
  const project = args.workingDirectory ?? process.cwd();
  switch (args.action) {
    case 'show':
      return show(project, need(args.action, args.id, 'id'));
    case 'list':
      return list(project);
    case 'history':
      return history(project, need(args.action, args.id, 'id'));
    case 'edit': {
      const id = need(args.action, args.id, 'id');
      const receipt = runWikiLifecycle(entryRoot(project), {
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
      const receipt = runWikiLifecycle(entryRoot(project), {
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
      const receipt = runWikiLifecycle(entryRoot(project), {
        action: 'undo',
        target,
        requestId: args.request_id ?? randomUUID(),
        reason: maskForStorage(need(args.action, args.reason, 'reason')),
      });
      return result(`Undid request ${target}. Request ${receipt.requestId}.`);
    }
    case 'link': {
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
  description: 'Show, list, or change a memory entry without losing its history. show and list read entries; history lists the stored versions of one. edit stores new text under the same file name and title (expected_revision must match the entry revision). withdraw stops serving an entry. undo reverts an earlier edit, withdraw or undo, given by target (the request id history shows). link relates an entry to another one by causes, supports, contradicts or depends_on (or a relation of the wiki SCHEMA.md table), with a quote from the entry as evidence; unlink removes that relation and leaves both entries as they are. Nothing is deleted. Write actions refuse while memory writes are off; reads still work.',
  schema: memoryEntrySchema,
  handler: async (args: MemoryEntryArgs): Promise<ToolResult> => {
    try {
      return run(args);
    } catch (error) {
      return failure(`Error in memory_entry: ${error instanceof Error ? error.message : String(error)}`);
    }
  },
};
