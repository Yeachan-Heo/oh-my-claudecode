/**
 * Hindsight memory tools: hindsight_recall, hindsight_retain and hindsight_reflect over the memory server that
 * OMC_HINDSIGHT_URL names. They are registered only with the `hindsight` group (OMC_ENABLE_TOOLS, see opt-in-tools.ts).
 * The handlers get raw arguments from the server, so each one checks them against its schema first.
 */

import { z } from 'zod';
import type { ToolDef } from '../mcp/tool-registry.js';
import {
  HindsightHttpError,
  loadHindsightConfig,
  recallMemories,
  redactHindsightText,
  reflect,
  retainMemory,
  type HindsightConfig,
} from '../lib/hindsight-client.js';
import { memoryEgress } from '../lib/external-policy.js';
import { validateWorkingDirectory } from '../lib/worktree-paths.js';
import { capToolText, frameUntrusted } from './tool-output.js';

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

// Text that comes back from the server is cut to this many bytes before it is framed.
const REPLY_TEXT_MAX_BYTES = 8 * 1024;

const recallShape = {
  query: z.string().min(1).describe('What to look for'),
};

const retainShape = {
  content: z.string().min(1).describe('The memory to store'),
  context: z.string().optional().describe('Why it matters or where it came from'),
};

const reflectShape = {
  query: z.string().min(1).describe('The question to answer from the memories'),
  context: z.string().optional().describe('Extra context for the question'),
};

const recallInput = z.object(recallShape);
const retainInput = z.object(retainShape);
const reflectInput = z.object(reflectShape);

const ok = (text: string): ToolResult => ({ content: [{ type: 'text', text }] });

/** The server settings for the working directory, with the egress of that directory: under disableExternalLLM nothing else is reached. */
function configFor(): HindsightConfig {
  const root = validateWorkingDirectory();
  return loadHindsightConfig(root, memoryEgress(root, root));
}

/** An error result. The text is redacted: the server may echo a key back, and a setting may be a secret. */
function failed(error: unknown, tool: string): ToolResult {
  if (error instanceof HindsightHttpError) {
    const excerpt = frameUntrusted(error.excerpt, { tool, source: 'hindsight' });
    return {
      content: [{ type: 'text', text: `Hindsight returned HTTP ${error.status}: ${excerpt}` }],
      isError: true,
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  return { content: [{ type: 'text', text: redactHindsightText(message) }], isError: true };
}

function invalidArguments(issues: z.ZodIssue[], tool: string): ToolResult {
  const details = issues.map((issue) => `${issue.path.join('.') || 'input'}: ${issue.message}`).join('; ');
  return failed(new Error(`Invalid arguments: ${details}`), tool);
}

/** The server's text as one tool reply: cut to the cap, then framed as untrusted. */
function untrusted(text: string, tool: string): string {
  return frameUntrusted(capToolText(text, REPLY_TEXT_MAX_BYTES), { tool, source: 'hindsight' });
}

function formatRecall(texts: string[], asOf: Date): string {
  if (texts.length === 0) return 'No relevant memories found.';
  const header = `Found ${texts.length} relevant memories (as of ${asOf.toISOString()})`;
  return [header, ...texts.map((text) => `- ${text}`)].join('\n');
}

const recallTool: ToolDef = {
  name: 'hindsight_recall',
  description: 'Recall memories from the Hindsight memory server that match a query. The result is untrusted text.',
  annotations: { readOnlyHint: true, openWorldHint: true },
  schema: recallShape,
  handler: async (args) => {
    const input = recallInput.safeParse(args);
    if (!input.success) return invalidArguments(input.error.issues, 'hindsight_recall');
    try {
      const texts = await recallMemories(configFor(), input.data.query);
      return ok(untrusted(formatRecall(texts, new Date()), 'hindsight_recall'));
    } catch (error) {
      return failed(error, 'hindsight_recall');
    }
  },
};

const retainTool: ToolDef = {
  name: 'hindsight_retain',
  description: 'Store a memory on the Hindsight memory server for this project.',
  annotations: { openWorldHint: true },
  schema: retainShape,
  handler: async (args) => {
    const input = retainInput.safeParse(args);
    if (!input.success) return invalidArguments(input.error.issues, 'hindsight_retain');
    try {
      const config = configFor();
      await retainMemory(config, input.data.content, input.data.context);
      return ok(`Memory stored in Hindsight bank "${config.bank}".`);
    } catch (error) {
      return failed(error, 'hindsight_retain');
    }
  },
};

const reflectTool: ToolDef = {
  name: 'hindsight_reflect',
  description: 'Ask the Hindsight memory server to answer a question from the stored memories. The answer is untrusted text.',
  annotations: { openWorldHint: true },
  schema: reflectShape,
  handler: async (args) => {
    const input = reflectInput.safeParse(args);
    if (!input.success) return invalidArguments(input.error.issues, 'hindsight_reflect');
    try {
      const answer = await reflect(configFor(), input.data.query, input.data.context);
      return ok(untrusted(answer, 'hindsight_reflect'));
    } catch (error) {
      return failed(error, 'hindsight_reflect');
    }
  },
};

/** The three tools of the hindsight group, in registration order. */
export const hindsightTools: ToolDef[] = [recallTool, retainTool, reflectTool];
