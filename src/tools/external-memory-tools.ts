/**
 * Tools of the external memory service (OMC_MEMORY_EXTERNAL_CONFIG). Registered only when the configuration is valid.
 *
 * external_memory_search is the on-demand search. It exists only without autoRecall: with autoRecall the prompt hook
 * is the one search of a turn, so the model cannot cause a second one.
 */

import { z } from 'zod';
import { loadProviderConfig } from '../lib/memory-provider/config.js';
import {
  createMemoryProvider, EXTERNAL_NOTICE, externalEnvelope, type MemoryProvider,
} from '../lib/memory-provider/provider.js';
import type { ToolAnnotations } from './types.js';

export interface ExternalMemoryTool {
  name: string;
  description: string;
  annotations: ToolAnnotations;
  schema: z.ZodRawShape;
  handler: (args: unknown) => Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }>;
}

const SEARCH_LIMIT = 5;
const ON_DEMAND_TIMEOUT_MS = 5000;

function text(value: string, isError = false) {
  return { content: [{ type: 'text' as const, text: value }], ...(isError ? { isError: true } : {}) };
}

const searchSchema = {
  query: z.string().min(1).max(512).describe('What to look for in the external memory service'),
};

function searchTool(provider: MemoryProvider): ExternalMemoryTool {
  const args = z.object(searchSchema).strict();
  return {
    name: 'external_memory_search',
    description: 'Search the external memory service the administrator configured. Returns at most five items, as untrusted data about earlier work.',
    annotations: { readOnlyHint: true, openWorldHint: true },
    schema: searchSchema,
    handler: async (input: unknown) => {
      const parsed = args.safeParse(input);
      if (!parsed.success) return text('Invalid arguments: query is required and at most 512 characters.', true);
      const result = await provider.search(parsed.data.query, SEARCH_LIMIT, ON_DEMAND_TIMEOUT_MS);
      if (!result.ok) return text('External memory search failed.', true);
      const envelope = externalEnvelope(EXTERNAL_NOTICE, result.value.map(memory => ({ id: memory.id, content: memory.content })));
      return text(envelope ?? 'No external memory matched.');
    },
  };
}

/** The external memory tools that the configuration enables; none when the configuration is off or invalid. */
export function externalMemoryToolsFor(env: NodeJS.ProcessEnv = process.env): ExternalMemoryTool[] {
  const config = loadProviderConfig(env);
  if (config === null) return [];
  const provider = createMemoryProvider(config, env);
  const tools: ExternalMemoryTool[] = [];
  if (config.autoRecall === null) tools.push(searchTool(provider));
  return tools;
}
