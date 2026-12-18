/**
 * Sandbox tools: `sandbox_run` runs python, node or bash code in a child process of the project, and keeps the output of a
 * large run in the output index (`output`, source `run:`), so that the reply holds only its best chunks and its sha.
 * Registered only with OMC_ENABLE_TOOLS=sandbox (opt-in-tools.ts).
 */

import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { add, search, type FtsStore } from '../../../scripts/lib/fts-store.mjs';
import { withOutputIndex } from '../output-tools.js';
import { capToolText } from '../tool-output.js';
import { RUN_TIMEOUT_MS, runProgram, type RunResult, type SandboxLanguage } from './runner.js';

/** A run whose full output is at most this many bytes comes back whole. */
const INLINE_MAX_BYTES = 4096;
/** The longest reply of a sandbox tool, in bytes (the same bound as output_fetch). */
const REPLY_MAX_BYTES = 3000;
/** The code of one run, in characters. */
const CODE_MAX = 100_000;
/** The search reads this many hits of the index, and the reply keeps the first CHUNKS_MAX of this run. */
const SEARCH_LIMIT = 50;
const CHUNKS_MAX = 8;
const CHUNK_SEPARATOR = '\n...\n';
/** Bytes of the head, and of the tail, of a large run that has no intent. */
const HEAD_TAIL_BYTES = 1200;

const sandboxRunSchema = {
  language: z.enum(['python', 'node', 'bash']).describe('python, node or bash'),
  code: z.string().min(1).max(CODE_MAX).describe('The program; 30 s limit'),
  intent: z.string().min(1).max(200).optional().describe('Text whose best chunks a large output shows'),
};

type Reply = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const bytes = (text: string) => Buffer.byteLength(text, 'utf8');

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function reply(text: string, isError = false): Reply {
  const body = { content: [{ type: 'text' as const, text: capToolText(text, REPLY_MAX_BYTES) }] };
  return isError ? { ...body, isError: true } : body;
}

// The stdout and stderr of a run as one text: stdout without its final newline, then stderr under its own label.
function fullText(result: RunResult): string {
  const parts = [result.stdout.replace(/\n$/, '')];
  if (result.stderr !== '') parts.push(`[stderr]\n${result.stderr.replace(/\n$/, '')}`);
  return parts.filter((part) => part !== '').join('\n');
}

// The leading characters of `text` that hold at most `max` bytes, and the trailing ones; whole characters only.
function headWithin(text: string, max: number): string {
  let size = 0;
  let end = 0;
  for (const char of text) {
    size += bytes(char);
    if (size > max) break;
    end += char.length;
  }
  return text.slice(0, end);
}

function tailWithin(text: string, max: number): string {
  let size = 0;
  let start = text.length;
  for (const char of [...text].reverse()) {
    size += bytes(char);
    if (size > max) break;
    start -= char.length;
  }
  return text.slice(start);
}

// The part of `text` around its first word of `terms`, at most `budget` bytes; the head when no term is in it.
function excerpt(text: string, terms: string[], budget: number): string {
  if (bytes(text) <= budget) return text;
  const lower = text.toLowerCase();
  const found = terms.map((term) => lower.indexOf(term)).filter((at) => at >= 0);
  if (found.length === 0) return capToolText(text, budget);
  const at = Math.min(...found);
  // A character takes at most 4 bytes: a quarter of the budget on each side keeps the window within the budget.
  const side = Math.floor(budget / 4);
  const start = Math.max(0, at - side);
  const end = Math.min(text.length, at + side);
  return capToolText(`${start > 0 ? '...' : ''}${text.slice(start, end)}${end < text.length ? '...' : ''}`, budget);
}

// The chunks of the run `sha` that match `intent`, best first, with an equal share of `budget` for each.
function bestChunks(store: FtsStore, intent: string, sha: string, budget: number): string | null {
  const hits = search(store, intent, { limit: SEARCH_LIMIT, source: 'run:', sort: 'rank' })
    .filter((hit) => hit.sha === sha)
    .slice(0, CHUNKS_MAX);
  if (hits.length === 0) return null;
  const terms = intent.toLowerCase().split(/\s+/).filter((term) => term.length >= 2);
  const share = Math.floor((budget - bytes(CHUNK_SEPARATOR) * (hits.length - 1)) / hits.length);
  return hits.map((hit) => excerpt(hit.text, terms, share)).join(CHUNK_SEPARATOR);
}

// The head and the tail of a large run, with the count of the bytes between them.
function headAndTail(text: string): string {
  const head = headWithin(text, HEAD_TAIL_BYTES);
  const tail = tailWithin(text.slice(head.length), HEAD_TAIL_BYTES);
  const omitted = bytes(text) - bytes(head) - bytes(tail);
  return `${head}\n[... ${omitted} bytes omitted ...]\n${tail}`;
}

/** Runs one program and answers with its output: whole when it is short, else its best chunks and the sha of the stored output. */
async function runAndAnswer(language: SandboxLanguage, code: string, intent: string | undefined): Promise<Reply> {
  let result: RunResult;
  try {
    result = await runProgram(language, code);
  } catch (error) {
    return reply(`sandbox_run: ${errorText(error)}`, true);
  }
  if (result.timedOut) return reply(`sandbox_run: timed out after ${RUN_TIMEOUT_MS / 1000} s`, true);

  const status = result.exitCode === 0 ? '' : `[exit ${result.exitCode ?? 'signal'}]`;
  const text = fullText(result);
  const whole = status === '' ? text : `${text}\n${status}`;
  if (bytes(text) <= INLINE_MAX_BYTES && !result.cut) return reply(whole);

  return withOutputIndex((store) => {
    const stored = add(store, { sourceKey: `run:${randomUUID()}`, kind: `run:${language}`, tool: 'sandbox_run', text: fullText(result) });
    if (!stored) return reply('sandbox_run: the output index did not keep the output', true);
    const header = `[sandbox_run ${language} sha=${stored.sha} bytes=${bytes(text)}${result.cut ? ' cut at 4 MB' : ''}${status === '' ? '' : ` ${status}`}]`;
    const budget = REPLY_MAX_BYTES - bytes(header) - 1;
    const chunks = intent === undefined ? null : bestChunks(store, intent, stored.sha, budget);
    return reply(`${header}\n${chunks ?? headAndTail(text)}`);
  });
}

const sandboxRunTool = {
  name: 'sandbox_run',
  description: 'Run python, node or bash code in the project (30 s limit). Output over 4 KB is kept in the output index: the reply shows its best chunks for intent (else head and tail) and its sha (read more with output_fetch).',
  schema: sandboxRunSchema,
  annotations: { destructiveHint: true },
  handler: async (args: unknown): Promise<Reply> => {
    const parsed = z.object(sandboxRunSchema).safeParse(args ?? {});
    if (!parsed.success) {
      return reply(`sandbox_run: ${parsed.error.issues.map((issue) => `${issue.path.join('.') || 'arguments'}: ${issue.message}`).join('; ')}`, true);
    }
    return runAndAnswer(parsed.data.language, parsed.data.code, parsed.data.intent);
  },
};

/** The sandbox tools, registered only with OMC_ENABLE_TOOLS=sandbox. */
export const sandboxTools = [sandboxRunTool];
