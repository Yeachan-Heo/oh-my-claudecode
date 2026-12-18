/**
 * Memory guard MCP tools. Registered only with OMC_MEMORY_GUARD=1.
 *
 * memory_conflicts lists the conflicts the write guard flagged and settles one of them.
 */

import { z } from 'zod';
import { openConflicts, resolveConflict, type ConflictResolution } from '../lib/memory-guard/conflicts.js';
import { resolveWikiRoot } from './wiki-tools.js';
import { ToolDefinition } from './types.js';

interface MemoryConflictsArgs {
  action: 'list' | 'resolve';
  id?: string;
  other?: string;
  resolution?: ConflictResolution;
  title?: string;
  content?: string;
  workingDirectory?: string;
}

/** The one open conflict partner of an id. Throws when there is none or more than one. */
function soleOtherSide(root: string, id: string): string {
  const partners = openConflicts(root)
    .filter(conflict => conflict.a === id || conflict.b === id)
    .map(conflict => (conflict.a === id ? conflict.b : conflict.a));
  if (partners.length === 0) throw new Error(`no open conflict for ${id}`);
  if (partners.length > 1) throw new Error(`${id} has ${partners.length} open conflicts; give other`);
  return partners[0];
}

export const memoryConflictsTool: ToolDefinition<{
  action: z.ZodEnum<['list', 'resolve']>;
  id: z.ZodOptional<z.ZodString>;
  other: z.ZodOptional<z.ZodString>;
  resolution: z.ZodOptional<z.ZodEnum<['revise', 'contract', 'allow', 'confirm']>>;
  title: z.ZodOptional<z.ZodString>;
  content: z.ZodOptional<z.ZodString>;
  workingDirectory: z.ZodOptional<z.ZodString>;
}> = {
  name: 'memory_conflicts',
  description: 'List the memory conflicts flagged by the write guard, or resolve one. confirm keeps id and replaces the other side (a wiki page is superseded, a note or directive is removed). contract withdraws id and keeps the other side. revise rewrites id with content (a wiki page also needs a title for its replacement). allow keeps both sides for these exact texts.',
  schema: {
    action: z.enum(['list', 'resolve']).describe('list: the open conflicts; resolve: settle one conflict'),
    id: z.string().max(200).optional().describe('resolve: one side, wiki:<slug>, note:<timestamp> or directive:<timestamp>'),
    other: z.string().max(200).optional().describe('resolve: the other side (optional when id has exactly one open conflict)'),
    resolution: z.enum(['revise', 'contract', 'allow', 'confirm']).optional().describe('resolve: how to settle the conflict'),
    title: z.string().max(200).optional().describe('revise of a wiki page: title of the replacement page'),
    content: z.string().max(50_000).optional().describe('revise: the text that replaces the item'),
    workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
  },
  handler: async (args: MemoryConflictsArgs) => {
    try {
      const resolved = resolveWikiRoot(args.workingDirectory);
      if (!resolved.ok) {
        return {
          content: [{ type: 'text' as const, text: `Error with memory conflicts: ${resolved.error.message}` }],
          isError: true,
        };
      }
      const root = resolved.root;

      if (args.action === 'list') {
        const open = openConflicts(root);
        if (open.length === 0) {
          return { content: [{ type: 'text' as const, text: 'No open memory conflicts.' }] };
        }
        const lines = open.map(conflict => `- ${conflict.a} <-> ${conflict.b}`);
        return { content: [{ type: 'text' as const, text: `Open memory conflicts: ${open.length}\n${lines.join('\n')}` }] };
      }

      if (args.id === undefined || args.resolution === undefined) {
        return {
          content: [{ type: 'text' as const, text: 'Error with memory conflicts: resolve needs id and resolution.' }],
          isError: true,
        };
      }
      const other = args.other ?? soleOtherSide(root, args.id);
      const text = await resolveConflict(root, {
        id: args.id,
        other,
        resolution: args.resolution,
        title: args.title,
        content: args.content,
      });
      return { content: [{ type: 'text' as const, text }] };
    } catch (error) {
      return {
        content: [{
          type: 'text' as const,
          text: `Error with memory conflicts: ${error instanceof Error ? error.message : String(error)}`,
        }],
        isError: true,
      };
    }
  },
};

/** The memory guard tools, for the server surface when OMC_MEMORY_GUARD=1. */
export const memoryGuardTools = [memoryConflictsTool];
