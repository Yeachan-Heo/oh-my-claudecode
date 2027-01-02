/**
 * memory_feedback MCP tool. Registered only with OMC_MEMORY_UTILITY=1.
 *
 * It records the owner's verdict on one memory item as an owner_correction observation. Nothing is deleted: a harmful
 * verdict lowers the item in wiki_query and keeps it out of automatic recall (see wiki_lint low-utility).
 */

import { z } from 'zod';
import { recordFeedback } from '../hooks/memory-utility/record.js';
import { memoryWriteRefusal } from '../features/memory/write-gate.js';
import { resolveWikiRoot } from './wiki-root.js';
import { ToolDefinition } from './types.js';

const memoryFeedbackSchema = {
  id: z.string().max(200).describe('Memory item: wiki:<slug> (or the project:<slug> ref that recall_search prints), note:<timestamp>, directive:<timestamp> or claim:<id>'),
  verdict: z.enum(['helpful', 'harmful', 'outdated']).describe('The owner\'s verdict on the item'),
  note: z.string().max(500).optional().describe('Free text for the transcript; not stored'),
  workingDirectory: z.string().optional().describe('Working directory (defaults to cwd)'),
};

export const memoryFeedbackTool: ToolDefinition<typeof memoryFeedbackSchema> = {
  name: 'memory_feedback',
  description: 'Record the owner\'s verdict on one memory item: helpful, harmful or outdated (outdated counts as harmful). id is wiki:<slug> (or the project:<slug> ref that recall_search prints), note:<timestamp>, directive:<timestamp> or claim:<id>. A harmful verdict lowers the item in wiki_query and keeps it out of automatic recall; nothing is deleted. note is not stored.',
  schema: memoryFeedbackSchema,
  // The host asks the user before every call: a verdict must come from the owner, not from text a page injected.
  _meta: { 'anthropic/requiresUserInteraction': true },
  handler: async (args) => {
    const refusal = memoryWriteRefusal();
    if (refusal !== null) return { isError: true, content: [{ type: 'text' as const, text: refusal }] };
    // The server passes the raw arguments on, so they are checked here: an unknown verdict or key writes nothing.
    const parsed = z.object(memoryFeedbackSchema).strict().safeParse(args);
    if (!parsed.success) {
      return {
        content: [{
          type: 'text' as const,
          text: `Error recording feedback: invalid arguments: ${parsed.error.issues.map(issue => issue.message).join('; ')}`,
        }],
        isError: true,
      };
    }
    const input = parsed.data;
    try {
      const resolved = resolveWikiRoot(input.workingDirectory);
      if (!resolved.ok) {
        return {
          content: [{ type: 'text' as const, text: `Error recording feedback: ${resolved.error.message}` }],
          isError: true,
        };
      }
      recordFeedback(resolved.root, { id: input.id, verdict: input.verdict });
      return { content: [{ type: 'text' as const, text: `Recorded ${input.verdict} for ${input.id}.` }] };
    } catch (error) {
      return {
        content: [{
          type: 'text' as const,
          text: `Error recording feedback: ${error instanceof Error ? error.message : String(error)}`,
        }],
        isError: true,
      };
    }
  },
};

/** The memory utility tools, for the server surface when OMC_MEMORY_UTILITY=1. */
export const memoryUtilityTools = [memoryFeedbackTool];
