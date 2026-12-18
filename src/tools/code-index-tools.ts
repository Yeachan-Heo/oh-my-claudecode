/**
 * The code tools (opt-in group `code`, OMC_ENABLE_TOOLS=code): search and the structure of the project code, answered from
 * the code index (src/lib/code-index). Read-only: the index is refreshed from the files before each answer, and the
 * answers are framed as untrusted, because the code is written by anyone.
 */

import type { Database } from 'better-sqlite3';
import { z } from 'zod';
import { validateWorkingDirectory } from '../lib/worktree-paths.js';
import { refreshCodeIndex, openCodeIndex } from '../lib/code-index/refresh.js';
import { enclosingAt, searchCode, SEMANTIC_OFF_MESSAGE } from '../lib/code-index/graph.js';
import { semanticIndexEnabled } from '../features/semantic-index/config.js';
import { capToolText, frameUntrusted } from './tool-output.js';

const OUTPUT_MAX_BYTES = 24 * 1024;

interface CodeToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

function fail(text: string): CodeToolResult {
  return { content: [{ type: 'text', text }], isError: true };
}

/** The answer as JSON, capped to OUTPUT_MAX_BYTES with the frame included. */
function answer(tool: string, payload: unknown): CodeToolResult {
  const meta = { tool, source: 'code-index' };
  const text = JSON.stringify(payload, null, 2);
  const overhead = Buffer.byteLength(frameUntrusted('', meta));
  return { content: [{ type: 'text', text: frameUntrusted(capToolText(text, OUTPUT_MAX_BYTES - overhead), meta) }] };
}

interface ToolSpec<S extends z.ZodRawShape> {
  name: string;
  description: string;
  shape: S;
  /** Message of a refusal that is decided before the index is refreshed. */
  precheck?: (input: z.infer<z.ZodObject<S>>) => string | undefined;
  run: (input: z.infer<z.ZodObject<S>>, root: string, db: Database) => unknown | Promise<unknown>;
}

function defineCodeTool<S extends z.ZodRawShape>(spec: ToolSpec<S>) {
  const object = z.object(spec.shape);
  return {
    name: spec.name,
    description: spec.description,
    schema: spec.shape,
    annotations: { readOnlyHint: true },
    handler: async (args: unknown): Promise<CodeToolResult> => {
      const parsed = object.safeParse(args ?? {});
      if (!parsed.success) {
        return fail(`Invalid input: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`);
      }
      const refusal = spec.precheck?.(parsed.data);
      if (refusal !== undefined) return fail(refusal);
      try {
        const root = validateWorkingDirectory();
        await refreshCodeIndex(root);
        const db = openCodeIndex(root);
        try {
          return answer(spec.name, await spec.run(parsed.data, root, db));
        } finally {
          db.close();
        }
      } catch (error) {
        return fail(error instanceof Error ? error.message : String(error));
      }
    },
  };
}

const codeSearchTool = defineCodeTool({
  name: 'code_search',
  description:
    'Finds definitions and text in the project code by the words of a request. Each result has the file, the line range, the name and an epistemic field: name-match when a definition name matches, text otherwise.',
  shape: {
    query: z.string().trim().min(1).describe('Words of the request, or the question in words for semantic mode'),
    mode: z
      .enum(['lexical', 'semantic', 'hybrid'])
      .optional()
      .describe('lexical (default): words of the request; semantic: meaning, needs OMC_SEMANTIC_INDEX=1; hybrid: both'),
    limit: z.number().int().min(1).max(50).optional().describe('Maximum number of results, 1 to 50, default 10'),
    path: z.string().optional().describe('Only files whose path starts with this prefix'),
  },
  precheck: (input) =>
    input.mode === 'semantic' && !semanticIndexEnabled(process.env) ? SEMANTIC_OFF_MESSAGE : undefined,
  run: (input, root, db) =>
    searchCode(root, db, {
      query: input.query,
      mode: input.mode ?? 'lexical',
      limit: input.limit ?? 10,
      path: input.path,
    }),
});

const codeEnclosingTool = defineCodeTool({
  name: 'code_enclosing',
  description:
    'The innermost definition that contains a line of a file, or the text window around it when the file has no symbol rules.',
  shape: {
    file: z.string().min(1).describe('Path relative to the repository root'),
    line: z.number().int().min(1).describe('1-based line number'),
  },
  run: (input, root, db) => {
    const item = enclosingAt(db, input.file, input.line);
    return { op: 'code_enclosing', scope: { file: input.file, line: input.line }, data: item, epistemic: item?.epistemic ?? null };
  },
});

export const codeIndexTools = [codeSearchTool, codeEnclosingTool];
