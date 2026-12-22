/**
 * MCP tool `semantic_search`: finds the project code that matches a question in words, from the semantic index
 * (src/features/semantic-index). Registered only when OMC_SEMANTIC_INDEX=1 is set when the server starts. Read-only: it
 * reads the index and sends the query to the embedding provider; it never builds the index (omc index build does).
 */

import { z } from 'zod';
import { validateWorkingDirectory } from '../lib/worktree-paths.js';
import type { EmbedOptions } from '../features/semantic-index/embedder.js';
import { searchSemantic, type SemanticHit } from '../features/semantic-index/search.js';
import type { AutoBuildError } from '../features/semantic-index/store.js';
import { capToolText, frameUntrusted } from './tool-output.js';

const OUTPUT_MAX_BYTES = 24 * 1024;
const EMPTY_ADVICE = 'The semantic index is empty. Run `omc index build` in the project first.';
// A query is interactive: one attempt and a 10 s limit, so a stopped or hung provider answers the tool call at once.
const QUERY_EMBED: EmbedOptions = { retries: 0, timeoutMs: 10_000 };

const semanticSchema = {
  query: z
    .string()
    .trim()
    .min(1)
    .describe('What the code does, in words. Not an exact symbol name: for a symbol or its callers use ast_grep_search or codegraph.'),
  limit: z.number().int().min(1).max(50).optional().describe('Maximum number of hits, 1 to 50, default 10'),
  path: z.string().optional().describe('Only files whose path starts with this prefix, for example src/auth'),
};

const inputSchema = z.object(semanticSchema);

interface SemanticResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

function fail(text: string): SemanticResult {
  return { content: [{ type: 'text', text }], isError: true };
}

function emptyAdvice(autoBuildError: AutoBuildError | null): string {
  if (autoBuildError === null) return EMPTY_ADVICE;
  return `${EMPTY_ADVICE} The last automatic build failed at ${autoBuildError.at}: ${autoBuildError.message}`;
}

function render(query: string, hits: SemanticHit[]): string {
  return [
    `${hits.length} chunk(s) matching "${query}":`,
    ...hits.map((hit) => `\n${hit.path}:${hit.startLine}-${hit.endLine} (score ${hit.score.toFixed(3)})\n${hit.snippet}`),
  ].join('\n');
}

/** The answer capped to OUTPUT_MAX_BYTES with the frame included, and framed as untrusted: the files are written by anyone. */
function framed(text: string): string {
  const meta = { tool: 'semantic_search', source: 'index' };
  const overhead = Buffer.byteLength(frameUntrusted('', meta));
  return frameUntrusted(capToolText(text, OUTPUT_MAX_BYTES - overhead), meta);
}

async function semanticHandler(args: unknown): Promise<SemanticResult> {
  const parsed = inputSchema.safeParse(args ?? {});
  if (!parsed.success) {
    return fail(`Invalid input: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`);
  }
  const input = parsed.data;
  try {
    const result = await searchSemantic(input.query, {
      root: validateWorkingDirectory(),
      limit: input.limit,
      path: input.path,
      embed: QUERY_EMBED,
    });
    if (result.state === 'disabled') {
      return fail('The semantic index is off. Set OMC_SEMANTIC_INDEX=1 and restart the MCP server.');
    }
    if (result.state === 'empty') return { content: [{ type: 'text', text: emptyAdvice(result.autoBuildError) }] };
    if (result.hits.length === 0) return { content: [{ type: 'text', text: `No chunk matched "${input.query}".` }] };
    return { content: [{ type: 'text', text: framed(render(input.query, result.hits)) }] };
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}

export const semanticSearchTool = {
  name: 'semantic_search',
  description:
    'Finds project code by meaning: ask in words what the code does. Returns file paths with line ranges, scores and snippets of at most 800 characters. Needs the semantic index (omc index build). For a structural question, such as a symbol or its callers, use ast_grep_search or codegraph.',
  annotations: { readOnlyHint: true },
  schema: semanticSchema,
  handler: semanticHandler,
};
