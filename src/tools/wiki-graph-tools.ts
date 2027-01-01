/**
 * Wiki graph MCP tools (graph mode).
 *
 * Registered only when OMC_WIKI_GRAPH=1 is set when the MCP server starts.
 */

import { z } from 'zod';
import { runWikiGraph } from '../hooks/wiki/graph.js';
import { runWikiRelationAudit } from '../hooks/wiki/audit.js';
import { runWikiMerge } from '../hooks/wiki/merge.js';
import { memoryWriteRefusal } from '../features/memory/write-gate.js';
import type { ToolDefinition } from './types.js';
import { resolveWikiRoot } from './wiki-root.js';

// ============================================================================
// wiki_graph
// ============================================================================

export const wikiGraphTool: ToolDefinition<{
  op: z.ZodEnum<['neighbors', 'backlinks', 'traverse', 'path', 'timeline', 'communities', 'export']>;
  node: z.ZodOptional<z.ZodString>;
  from: z.ZodOptional<z.ZodString>;
  to: z.ZodOptional<z.ZodString>;
  hops: z.ZodOptional<z.ZodNumber>;
  since: z.ZodOptional<z.ZodString>;
  format: z.ZodOptional<z.ZodEnum<['json', 'graphml', 'jsonld']>>;
  includeStale: z.ZodOptional<z.ZodBoolean>;
  workingDirectory: z.ZodOptional<z.ZodString>;
}> = {
  name: 'wiki_graph',
  description: 'Query the typed relations between wiki pages (graph mode). ops: neighbors, backlinks (relations and [[links]]), traverse (1 or 2 hops), path (up to 2 hops), timeline (relations by since), communities (connected components over relations), export (json, graphml, jsonld). The graph is built from live pages on each call. Relations whose evidence is gone are hidden unless includeStale. Results are cut at 4 KB, except export: export writes the whole graph to a file in the wiki directory and returns its path.',
  schema: {
    op: z.enum(['neighbors', 'backlinks', 'traverse', 'path', 'timeline', 'communities', 'export']).describe('Query to run'),
    node: z.string().optional().describe('Page for neighbors and backlinks (title or filename)'),
    from: z.string().optional().describe('Start page for traverse and path'),
    to: z.string().optional().describe('End page for path'),
    hops: z.number().int().optional().describe('Hops for traverse: 1 or 2 (default 1)'),
    since: z.string().optional().describe('Timeline: only relations dated on or after this date'),
    format: z.enum(['json', 'graphml', 'jsonld']).optional().describe('Export format (default json)'),
    includeStale: z.boolean().optional().describe('Include relations whose evidence is no longer in the page'),
    workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
  },
  handler: async (args) => {
    if (args.op === 'export') {
      const refusal = memoryWriteRefusal();
      if (refusal !== null) return { content: [{ type: 'text' as const, text: refusal }], isError: true };
    }
    try {
      const resolved = resolveWikiRoot(args.workingDirectory);
      if (!resolved.ok) {
        return {
          content: [{ type: 'text' as const, text: `Error querying wiki graph: ${resolved.error.message}` }],
          isError: true,
        };
      }
      const text = runWikiGraph(resolved.root, {
        op: args.op,
        node: args.node,
        from: args.from,
        to: args.to,
        hops: args.hops,
        since: args.since,
        format: args.format,
        includeStale: args.includeStale,
      });
      return { content: [{ type: 'text' as const, text }] };
    } catch (error) {
      return {
        content: [{
          type: 'text' as const,
          text: `Error querying wiki graph: ${error instanceof Error ? error.message : String(error)}`,
        }],
        isError: true,
      };
    }
  },
};

// ============================================================================
// wiki_relation_audit
// ============================================================================

export const wikiRelationAuditTool: ToolDefinition<{
  verdicts: z.ZodOptional<z.ZodArray<z.ZodObject<{ id: z.ZodString; correct: z.ZodBoolean }>>>;
  workingDirectory: z.ZodOptional<z.ZodString>;
}> = {
  name: 'wiki_relation_audit',
  description: 'Audit typed relations (graph mode). Without verdicts: returns a deterministic sample of up to 50 relations with their evidence quotes, for judging. With verdicts (one per sampled id, correct true or false): records precision in log.md and warns below 90%.',
  schema: {
    verdicts: z.array(z.object({
      id: z.string().describe('Sample id from the previous call'),
      correct: z.boolean().describe('Whether the relation is right'),
    })).optional().describe('Verdicts for the whole sample'),
    workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
  },
  handler: async (args) => {
    if (Array.isArray(args.verdicts)) {
      const refusal = memoryWriteRefusal();
      if (refusal !== null) return { content: [{ type: 'text' as const, text: refusal }], isError: true };
    }
    try {
      const resolved = resolveWikiRoot(args.workingDirectory);
      if (!resolved.ok) {
        return {
          content: [{ type: 'text' as const, text: `Error auditing wiki relations: ${resolved.error.message}` }],
          isError: true,
        };
      }
      const text = runWikiRelationAudit(resolved.root, { verdicts: args.verdicts });
      return { content: [{ type: 'text' as const, text }] };
    } catch (error) {
      return {
        content: [{
          type: 'text' as const,
          text: `Error auditing wiki relations: ${error instanceof Error ? error.message : String(error)}`,
        }],
        isError: true,
      };
    }
  },
};

// ============================================================================
// wiki_merge
// ============================================================================

export const wikiMergeTool: ToolDefinition<{
  op: z.ZodOptional<z.ZodEnum<['propose', 'apply']>>;
  approved: z.ZodOptional<z.ZodArray<z.ZodObject<{ a: z.ZodString; b: z.ZodString }>>>;
  workingDirectory: z.ZodOptional<z.ZodString>;
}> = {
  name: 'wiki_merge',
  description: 'Find and merge duplicate wiki pages (graph mode). op "propose" lists candidate pairs with evidence and a confidence; nothing is changed. op "apply" merges only pairs listed in approved, and needs OMC_WIKI_HISTORY=1.',
  schema: {
    op: z.enum(['propose', 'apply']).optional().describe('propose (the default) lists candidates; apply merges approved pairs'),
    approved: z.array(z.object({
      a: z.string().describe('First page filename'),
      b: z.string().describe('Second page filename'),
    })).optional().describe('Pairs the user approved, for apply'),
    workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
  },
  handler: async (args) => {
    if (args.op === 'apply') {
      const refusal = memoryWriteRefusal();
      if (refusal !== null) return { content: [{ type: 'text' as const, text: refusal }], isError: true };
    }
    try {
      const resolved = resolveWikiRoot(args.workingDirectory);
      if (!resolved.ok) {
        return {
          content: [{ type: 'text' as const, text: `Error running wiki merge: ${resolved.error.message}` }],
          isError: true,
        };
      }
      const text = args.op === 'apply'
        ? runWikiMerge(resolved.root, { op: 'apply', approved: args.approved ?? [] })
        : runWikiMerge(resolved.root, { op: 'propose' });
      return { content: [{ type: 'text' as const, text }] };
    } catch (error) {
      return {
        content: [{
          type: 'text' as const,
          text: `Error running wiki merge: ${error instanceof Error ? error.message : String(error)}`,
        }],
        isError: true,
      };
    }
  },
};

/** Graph-mode tools, registered next to the wiki tools when OMC_WIKI_GRAPH=1. */
export const wikiGraphTools = [wikiGraphTool, wikiRelationAuditTool, wikiMergeTool];
