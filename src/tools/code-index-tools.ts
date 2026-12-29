/**
 * The code tools (opt-in group `code`, OMC_ENABLE_TOOLS=code): search and the structure of the project code, answered from
 * the code index (src/lib/code-index). Read-only: the index is refreshed from the files before each answer, and the
 * answers are framed as untrusted, because the code is written by anyone.
 */

import type { Database } from 'better-sqlite3';
import { z } from 'zod';
import { validateWorkingDirectory } from '../lib/worktree-paths.js';
import { refreshCodeIndex, openCodeIndex } from '../lib/code-index/refresh.js';
import { enclosingAt, indexPath, searchCode, SEMANTIC_OFF_MESSAGE } from '../lib/code-index/graph.js';
import { callersOf, calleesOf, diagramOf, historyOf, impactOf, testGate, testsFor } from '../lib/code-index/edges.js';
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

/** Paths of skipped files that the note names; the note says how many there are in all. */
const SKIPPED_NOTE_PATHS = 5;

/** One sentence: how many files the refresh skipped because the parser crashed on them or ran too long, and some of their paths. */
function skippedNote(skipped: string[]): string {
  const count = skipped.length;
  const shown = skipped.slice(0, SKIPPED_NOTE_PATHS).join(', ');
  const more = count > SKIPPED_NOTE_PATHS ? `, and ${count - SKIPPED_NOTE_PATHS} more` : '';
  return count === 1
    ? `1 file was skipped because the parser crashed on it or ran past its time limit: ${shown}.`
    : `${count} files were skipped because the parser crashed on them or ran past its time limit: ${shown}${more}.`;
}

/**
 * The answer capped to OUTPUT_MAX_BYTES with the frame included. A string is sent as it is; anything else as JSON. Files the
 * refresh skipped add their note as the first line, inside the frame, since their paths are untrusted too.
 */
function answer(tool: string, payload: unknown, skipped: string[]): CodeToolResult {
  const meta = { tool, source: 'code-index' };
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2);
  const text = skipped.length === 0 ? body : `${skippedNote(skipped)}\n${body}`;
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
        const refreshed = await refreshCodeIndex(root);
        const db = openCodeIndex(root);
        try {
          return answer(spec.name, await spec.run(parsed.data, root, db), refreshed.skipped);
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
      path: input.path === undefined ? undefined : indexPath(root, input.path),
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
    const file = indexPath(root, input.file);
    const item = enclosingAt(db, file, input.line);
    return { op: 'code_enclosing', scope: { file, line: input.line }, data: item, epistemic: item?.epistemic ?? null };
  },
});

const symbolShape = {
  symbol: z
    .string()
    .regex(/^[A-Za-z_$][\w$]*$/, 'a symbol name: letters, digits, _ and $')
    .describe('Name of a definition in the project'),
};

const codeCallersTool = defineCodeTool({
  name: 'code_callers',
  description:
    'Definitions and files that refer to a symbol by name (name-match), with the Markdown sections that name it in backticks (documented_in). ambiguous is true when several definitions share the name.',
  shape: symbolShape,
  run: (input, root, db) => callersOf(root, db, input.symbol),
});

const codeCalleesTool = defineCodeTool({
  name: 'code_callees',
  description: 'Definitions that the body of a symbol refers to by name (name-match).',
  shape: symbolShape,
  run: (input, _root, db) => calleesOf(db, input.symbol),
});

const codeImpactTool = defineCodeTool({
  name: 'code_impact',
  description:
    'What a change to a symbol reaches: callers within depth steps, the files that refer to them, and the Markdown sections that name the symbol.',
  shape: {
    ...symbolShape,
    depth: z.number().int().min(1).max(5).optional().describe('Steps of callers, 1 to 5, default 2'),
  },
  run: (input, root, db) => impactOf(root, db, input.symbol, input.depth ?? 2),
});

const codeTestsForTool = defineCodeTool({
  name: 'code_tests_for',
  description: 'Test files that refer to a symbol directly or reach it within two steps.',
  shape: symbolShape,
  run: (input, root, db) => testsFor(root, db, input.symbol),
});

const codeTestGateTool = defineCodeTool({
  name: 'code_test_gate',
  description:
    'Tests to run for a change, with the evidence for each: changed_test (the test file changed), test_map (a test refers to a changed definition), static_call (a test reaches it through callers), coverage (covered lines from coverage/lcov.info). Without files, the files changed against HEAD and the untracked files are used.',
  shape: {
    files: z.array(z.string().min(1)).max(500).optional().describe('Paths relative to the repository root'),
  },
  run: (input, root, db) => testGate(root, db, input.files),
});

const codeHistoryTool = defineCodeTool({
  name: 'code_history',
  description: 'Commits that changed the lines of a definition, newest first (git log -L). The definition must be in the index.',
  shape: symbolShape,
  run: (input, root, db) => historyOf(root, db, input.symbol),
});

const codeDiagramTool = defineCodeTool({
  name: 'code_diagram',
  description:
    'Mermaid source (graph LR) of a symbol with its callers up to depth steps and the definitions it calls. Pass the text to render_mermaid.',
  shape: {
    ...symbolShape,
    depth: z.number().int().min(1).max(3).optional().describe('Caller steps, 1 to 3, default 1'),
  },
  run: (input, _root, db) => diagramOf(db, input.symbol, input.depth ?? 1),
});

export const codeIndexTools = [
  codeSearchTool,
  codeEnclosingTool,
  codeCallersTool,
  codeCalleesTool,
  codeImpactTool,
  codeTestsForTool,
  codeTestGateTool,
  codeHistoryTool,
  codeDiagramTool,
];
