/**
 * MCP tool `codegraph`: questions about the project's code graph, answered by the local CodeGraph CLI
 * (https://github.com/colbymchenry/codegraph). Read-only: the tool runs the query commands of the CLI, never indexes and
 * never edits files. Opt-in group `codegraph` (OMC_ENABLE_TOOLS). Ported from gajae-code docs/codegraph-custom-tool.md (MIT).
 */

import { execFile } from 'child_process';
import { statSync } from 'fs';
import { isAbsolute } from 'path';
import { z } from 'zod';
import { validateWorkingDirectory } from '../lib/worktree-paths.js';
import { capToolText, frameUntrusted } from './tool-output.js';

const CODEGRAPH_TIMEOUT_MS = 60_000;
const OUTPUT_MAX_BYTES = 24 * 1024;
// The CLI output is read whole, so a larger answer is an error rather than memory the server keeps.
const CLI_STDOUT_MAX_BYTES = 8 * 1024 * 1024;
const SEARCH_LIMIT_DEFAULT = 10;
const INSTALL_ADVICE =
  'The codegraph CLI is not installed. Install it with: npm i -g @colbymchenry/codegraph, then run codegraph init in the project.';
const INIT_ADVICE = 'CodeGraph is not initialized for this project. Run `codegraph init` in the project root.';

const OPERATIONS = ['explore', 'search', 'callers', 'callees', 'impact', 'status'] as const;
type Operation = (typeof OPERATIONS)[number];

const codegraphSchema = {
  op: z
    .enum(OPERATIONS)
    .describe('explore: context for a question; search: symbol search; callers, callees, impact: need target; status: index health'),
  target: z
    .string()
    .optional()
    .describe('Query or question (explore, search), or symbol (callers, callees, impact). Unused by status.'),
  limit: z.number().int().min(1).max(100).optional().describe('search: results, 1 to 100, default 10'),
  maxFiles: z.number().int().min(1).max(100).optional().describe('explore: source files included, 1 to 100'),
};

const inputSchema = z.object(codegraphSchema);
type CodegraphInput = z.infer<typeof inputSchema>;

interface CodegraphResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

/** A symbol reference in the CLI output. The location is read under either name. */
interface CodeRef {
  name?: unknown;
  kind?: unknown;
  filePath?: unknown;
  startLine?: unknown;
  file?: unknown;
  line?: unknown;
}

interface CodeNode extends CodeRef {
  signature?: unknown;
  isExported?: unknown;
}

export interface CodegraphRun {
  code: number;
  stdout: string;
  stderr: string;
}

/** The CLI executable: OMC_CODEGRAPH_BIN when it is set (an absolute path to a file), otherwise `codegraph` from PATH. */
export function codegraphExecutable(): string {
  const configured = process.env.OMC_CODEGRAPH_BIN?.trim();
  if (!configured) return 'codegraph';
  if (!isAbsolute(configured) || !statSync(configured, { throwIfNoEntry: false })?.isFile()) {
    throw new Error('OMC_CODEGRAPH_BIN must be the absolute path of an existing codegraph executable file.');
  }
  return configured;
}

/**
 * Runs the CLI without a shell and resolves with its exit code and output. Rejects when it cannot be started (for
 * example ENOENT), when it runs past `timeoutMs`, or when its output is too large.
 */
export function runCodegraphCli(
  file: string,
  args: string[],
  cwd: string,
  timeoutMs = CODEGRAPH_TIMEOUT_MS,
): Promise<CodegraphRun> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { cwd, timeout: timeoutMs, maxBuffer: CLI_STDOUT_MAX_BYTES, encoding: 'utf8', windowsHide: true },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
          reject(new Error('codegraph output is too large.'));
          return;
        }
        if (error.killed) {
          reject(new Error(`codegraph timed out after ${Math.round(timeoutMs / 1000)} s.`));
          return;
        }
        if (typeof error.code === 'number') {
          resolve({ code: error.code, stdout, stderr });
          return;
        }
        reject(error);
      },
    );
  });
}

/** The CLI arguments of each operation. The target is one argument; no shell reads it. */
function buildArgs(op: Operation, target: string, input: CodegraphInput, cwd: string): string[] {
  if (op === 'status') return ['status', cwd, '--json'];
  if (op === 'search') {
    return ['query', target, '--json', '--limit', String(input.limit ?? SEARCH_LIMIT_DEFAULT), '--path', cwd];
  }
  if (op === 'explore') {
    const args = ['explore', target, '--path', cwd];
    if (input.maxFiles !== undefined) args.push('--max-files', String(input.maxFiles));
    return args;
  }
  return [op, target, '--json', '--path', cwd];
}

function refLine(ref: CodeRef): string {
  const file = ref.filePath ?? ref.file;
  const line = ref.startLine ?? ref.line;
  return `  - ${String(ref.name)} (${String(ref.kind)}), ${String(file)}:${String(line)}`;
}

function listOf(data: Record<string, unknown>, key: string): CodeRef[] {
  const list = data[key];
  if (!Array.isArray(list)) throw new Error(`codegraph output has no list "${key}".`);
  return list as CodeRef[];
}

/** Renders the CLI output of one operation as the text the model reads. Throws when the output does not have its shape. */
function render(op: Operation, target: string, stdout: string): string {
  if (op === 'explore') return stdout.trim() || `No exploration results for "${target}".`;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error(`codegraph ${op} returned output that is not JSON.`);
  }
  if (op === 'search') {
    if (!Array.isArray(parsed)) throw new Error('codegraph search returned no list of symbols.');
    const hits = parsed as Array<{ node: CodeNode }>;
    if (hits.length === 0) return `No symbols matched "${target}".`;
    return [
      `${hits.length} symbol(s) matching "${target}":`,
      ...hits.map(({ node }) => {
        const exported = node.isExported ? ' [exported]' : '';
        const signature = node.signature ? ` ${String(node.signature)}` : '';
        return `  - ${String(node.name)} (${String(node.kind)})${signature}${exported}, ${String(node.filePath ?? node.file)}:${String(node.startLine ?? node.line)}`;
      }),
    ].join('\n');
  }
  if (typeof parsed !== 'object' || parsed === null) throw new Error(`codegraph ${op} returned no object.`);
  const data = parsed as Record<string, unknown>;
  if (op === 'callers' || op === 'callees') {
    const symbol = String(data.symbol ?? target);
    const list = listOf(data, op);
    if (list.length === 0) {
      return op === 'callers' ? `No callers found for "${symbol}".` : `"${symbol}" has no recorded callees.`;
    }
    const heading = op === 'callers' ? 'caller(s) of' : 'callee(s) of';
    return [`${list.length} ${heading} "${symbol}":`, ...list.map(refLine)].join('\n');
  }
  if (op === 'impact') {
    const header = `Impact of changing "${String(data.symbol ?? target)}" (depth ${String(data.depth)}): ${String(data.nodeCount)} node(s), ${String(data.edgeCount)} edge(s) affected.`;
    const affected = Array.isArray(data.affected) ? (data.affected as CodeRef[]) : [];
    return affected.length === 0 ? header : [header, 'Affected:', ...affected.map(refLine)].join('\n');
  }
  // status
  if (!data.initialized) return `CodeGraph is not initialized for ${String(data.projectPath)}. Run \`codegraph init\`.`;
  const lines = [
    `CodeGraph index for ${String(data.projectPath)}:`,
    `  files: ${String(data.fileCount)}, nodes: ${String(data.nodeCount)}, edges: ${String(data.edgeCount)}`,
  ];
  if (Array.isArray(data.languages) && data.languages.length > 0) lines.push(`  languages: ${data.languages.join(', ')}`);
  const pending = data.pendingChanges as { added: number; modified: number; removed: number } | undefined;
  if (pending && (pending.added || pending.modified || pending.removed)) {
    lines.push(`  pending sync: +${pending.added} ~${pending.modified} -${pending.removed}`);
  }
  return lines.join('\n');
}

/**
 * The text of a CLI answer, capped to OUTPUT_MAX_BYTES with the frame included, and framed as untrusted data: the answer
 * is built from file contents and symbol names that anyone may have written.
 */
function framed(text: string, op: Operation): string {
  const meta = { tool: 'codegraph', source: op };
  const overhead = Buffer.byteLength(frameUntrusted('', meta));
  return frameUntrusted(capToolText(text, OUTPUT_MAX_BYTES - overhead), meta);
}

function fail(text: string): CodegraphResult {
  return { content: [{ type: 'text', text }], isError: true };
}

async function codegraphHandler(args: unknown): Promise<CodegraphResult> {
  const parsed = inputSchema.safeParse(args ?? {});
  if (!parsed.success) {
    return fail(`Invalid input: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`);
  }
  const input = parsed.data;
  const op = input.op;
  const target = input.target?.trim() ?? '';
  if (op !== 'status' && target === '') return fail(`${op} needs a non-empty target.`);
  if (target.startsWith('-')) return fail('target cannot start with "-".');
  try {
    const executable = codegraphExecutable();
    const cwd = validateWorkingDirectory();
    const run = await runCodegraphCli(executable, buildArgs(op, target, input, cwd), cwd);
    if (run.code !== 0) {
      const stderr = run.stderr.toLowerCase();
      if (stderr.includes('not initialized') || stderr.includes('.codegraph') || stderr.includes('no index')) {
        return fail(INIT_ADVICE);
      }
      const diagnostic = run.stderr.trim() || 'no diagnostic output';
      return fail(`codegraph ${op} exited with code ${run.code}.\n${framed(diagnostic, op)}`);
    }
    return { content: [{ type: 'text', text: framed(render(op, target, run.stdout), op) }] };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fail(INSTALL_ADVICE);
    return fail(error instanceof Error ? error.message : String(error));
  }
}

export const codegraphTool = {
  name: 'codegraph',
  description:
    "Questions about the project's code graph through the local CodeGraph CLI: explore context for a question, search symbols, list callers or callees, impact of changing a symbol, index status. Read-only. Needs codegraph init in the project.",
  annotations: { readOnlyHint: true },
  schema: codegraphSchema,
  handler: codegraphHandler,
};
