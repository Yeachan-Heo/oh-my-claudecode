/**
 * Sandbox tools. `sandbox_run` runs python, node or bash code in a child process of the project; `sandbox_batch` runs bash
 * commands in order and answers with the hits of its queries. The output of a large run, and every output of a batch, is kept
 * in the output index (`output`, source `run:`), so the reply holds only the best chunks and the sha of each output.
 * Registered only with OMC_ENABLE_TOOLS=sandbox-run (opt-in-tools.ts).
 */

import { createHash } from 'node:crypto';
import { z } from 'zod';
import { ftsStoreUnavailableReason, replaceSource, search, type FtsStore } from '../../../scripts/lib/fts-store.mjs';
import { loadSecretLiterals, maskStoredSecretsIn } from '../../../scripts/lib/secret-literals.mjs';
import { UNMASKABLE_REFUSAL, withOutputIndex } from '../output-tools.js';
import { capToolText } from '../tool-output.js';
import { toolProjectRoot } from '../../lib/worktree-paths.js';
import { resolveStoredSource, storedSourceEnabled, withSourceFile } from '../stored-source.js';
import { RUN_TIMEOUT_MS, runProgram, type RunResult, type SandboxLanguage } from './runner.js';
import { createStoreAddTool } from './store-add.js';

/** The longest reply of sandbox_run, in bytes (the same bound as output_fetch). A run whose output and exit status fit in it comes back whole. */
const REPLY_MAX_BYTES = 3000;
/** The longest reply of sandbox_batch, in bytes. */
const BATCH_REPLY_MAX_BYTES = 16584;
/** The code of one run, in characters. */
const CODE_MAX = 100_000;
/** The search reads this many hits of the index. */
const SEARCH_LIMIT = 50;
/** sandbox_run keeps this many chunks of its own output for intent. */
const CHUNKS_MAX = 8;
const CHUNK_SEPARATOR = '\n...\n';
/** Bytes of the head, and of the tail, of a large run that has no intent. */
const HEAD_TAIL_BYTES = 1200;
const BATCH_COMMANDS_MAX = 10;
const BATCH_QUERIES_MAX = 5;
/** Bytes of the head of each command's output in a batch reply, and the hits and bytes of each query. */
const COMMAND_HEAD_BYTES = 600;
const QUERY_HITS_MAX = 4;
const QUERY_HIT_BYTES = 400;

const sandboxRunSchema = {
  language: z.enum(['python', 'node', 'bash']).describe('python, node or bash'),
  code: z.string().min(1).max(CODE_MAX).describe('The program; 30 s limit'),
  intent: z.string().min(1).max(200).optional().describe('Text whose best chunks a large output shows'),
  // Advertised only with OMC_STORED_SOURCE=1 when the server starts: the program reads the named result from the file OMC_SOURCE.
  ...(storedSourceEnabled()
    ? { source: z.string().min(1).max(300).optional().describe('Saved result the program reads from the file OMC_SOURCE: sha:<sha> (a sandbox run or tool output), doc:<label> (store_add) or agent:<id> (a subagent report)') }
    : {}),
};

const sandboxBatchSchema = {
  commands: z.array(z.string().min(1).max(2000)).min(1).max(BATCH_COMMANDS_MAX).describe('Bash commands, run in order'),
  queries: z.array(z.string().min(1).max(200)).max(BATCH_QUERIES_MAX).optional().describe('Words to find in their outputs'),
};

type Reply = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const bytes = (text: string) => Buffer.byteLength(text, 'utf8');

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function reply(text: string, isError = false, max = REPLY_MAX_BYTES): Reply {
  const body = { content: [{ type: 'text' as const, text: capToolText(text, max) }] };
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

// A word of a text: a run of letters, digits and underscores. The terms of a query or an intent are taken from these words.
const WORD = /[\p{L}\p{N}_]+/gu;

// The words of a query or an intent that a match is looked for: lower case, two characters or more.
const termsOf = (text: string) => new Set([...text.matchAll(WORD)].map((match) => match[0].toLowerCase()).filter((word) => word.length >= 2));

// The offset of the word whose window (one side of `side` characters around it) holds the most different terms. The window
// slides over the sorted offsets of the found words, so the cost stays linear in their number.
function bestAnchor(found: Array<{ at: number; word: string }>, side: number): number {
  const counts = new Map<string, number>();
  let best = { at: found[0].at, count: 0 };
  let lo = 0;
  let hi = 0;
  for (const anchor of found) {
    while (hi < found.length && found[hi].at <= anchor.at + side) {
      counts.set(found[hi].word, (counts.get(found[hi].word) ?? 0) + 1);
      hi += 1;
    }
    while (found[lo].at < anchor.at - side) {
      const left = found[lo].word;
      const remaining = (counts.get(left) ?? 1) - 1;
      if (remaining === 0) counts.delete(left);
      else counts.set(left, remaining);
      lo += 1;
    }
    if (counts.size > best.count) best = { at: anchor.at, count: counts.size };
  }
  return best.at;
}

// The matches of `terms` in `text`, in order of offset. A term of three characters or more matches inside a longer word
// ("error" in "TypeError", "fail" in "FAILED"); a shorter one matches only a whole word ("in" is not found in "info").
function termMatches(text: string, terms: Set<string>): Array<{ at: number; word: string }> {
  const found: Array<{ at: number; word: string }> = [];
  for (const term of terms) {
    const escaped = term.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
    const pattern = term.length >= 3 ? escaped : `(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`;
    for (const match of text.matchAll(new RegExp(pattern, 'giu'))) found.push({ at: match.index ?? 0, word: term });
  }
  return found.sort((a, b) => a.at - b.at);
}

// The part of `text` around the match of `terms` that brings the most different terms, at most `budget` bytes; the head
// when no term is in it.
function excerpt(text: string, terms: Set<string>, budget: number): string {
  if (bytes(text) <= budget) return text;
  const found = termMatches(text, terms);
  if (found.length === 0) return capToolText(text, budget);
  // A character takes at most 4 bytes: an eighth of the budget on each side keeps the window within the budget.
  const side = Math.floor(budget / 8);
  const at = bestAnchor(found, side);
  const start = Math.max(0, at - side);
  const end = Math.min(text.length, at + side);
  return capToolText(`${start > 0 ? '...' : ''}${text.slice(start, end)}${end < text.length ? '...' : ''}`, budget);
}

// The chunks of the run `sha` that match `intent`, best first, with an equal share of `budget` for each.
function bestChunks(store: FtsStore, intent: string, sha: string, budget: number): string | null {
  const hits = search(store, intent, { limit: SEARCH_LIMIT, source: 'run:', shas: [sha], sort: 'rank' }).slice(0, CHUNKS_MAX);
  if (hits.length === 0) return null;
  const share = Math.floor((budget - bytes(CHUNK_SEPARATOR) * (hits.length - 1)) / hits.length);
  return hits.map((hit) => excerpt(hit.text, termsOf(intent), share)).join(CHUNK_SEPARATOR);
}

// The head and the tail of a large run, with the count of the bytes between them.
function headAndTail(text: string): string {
  const head = headWithin(text, HEAD_TAIL_BYTES);
  const tail = tailWithin(text.slice(head.length), HEAD_TAIL_BYTES);
  const omitted = bytes(text) - bytes(head) - bytes(tail);
  return `${head}\n[... ${omitted} bytes omitted ...]\n${tail}`;
}

// A run is keyed by the sha256 of its text: the same output kept twice is one source, dated by its last run, so a search finds one copy of it.
const runSourceKey = (text: string) => `run:${createHash('sha256').update(text).digest('hex')}`;

// Runs the program with the text of a stored source in the file OMC_SOURCE names. A source that cannot be read stops the run before it starts.
async function runWithStoredSource(language: SandboxLanguage, code: string, source: string, workingDirectory?: string): Promise<RunResult> {
  const stored = resolveStoredSource(source, toolProjectRoot(workingDirectory));
  if ('error' in stored) throw new Error(stored.error);
  return withSourceFile(stored.text, (path) => runProgram(language, code, workingDirectory, { OMC_SOURCE: path }));
}

/** Runs one program and answers with its output: whole when it is short, else its best chunks and the sha of the stored output. */
async function runAndAnswer(language: SandboxLanguage, code: string, intent: string | undefined, workingDirectory?: string, source?: string): Promise<Reply> {
  // Checked before the program runs, as runBatch does: a store that cannot be read leaves the output unmaskable, so the program does not run.
  const secrets = loadSecretLiterals();
  if (secrets.notice !== '') return reply(`sandbox_run: ${UNMASKABLE_REFUSAL}`, true);

  let result: RunResult;
  try {
    result = source === undefined
      ? await runProgram(language, code, workingDirectory)
      : await runWithStoredSource(language, code, source, workingDirectory);
  } catch (error) {
    return reply(`sandbox_run: ${errorText(error)}`, true);
  }
  if (result.timedOut) return reply(`sandbox_run: timed out after ${RUN_TIMEOUT_MS / 1000} s`, true);

  const status = result.exitCode === 0 ? '' : `[exit ${result.exitCode ?? 'signal'}]`;
  // The stored secret literals are masked in the output before it is answered, kept or hashed, short or large.
  const kept = maskStoredSecretsIn(fullText(result), secrets.literals);
  const whole = status === '' ? kept : `${kept}\n${status}`;
  if (bytes(whole) <= REPLY_MAX_BYTES && !result.cut) return reply(whole);

  // The run has already happened: with the index off, its output is answered as head and tail, without a sha, not lost.
  if (ftsStoreUnavailableReason() !== null) {
    return reply(`[sandbox_run ${language} bytes=${bytes(kept)}${result.cut ? ' cut at 4 MB' : ''}${status === '' ? '' : ` ${status}`} no sha: the output index is off]\n${headAndTail(kept)}`);
  }

  return withOutputIndex((store) => {
    const stored = replaceSource(store, { sourceKey: runSourceKey(kept), kind: `run:${language}`, tool: 'sandbox_run', text: kept });
    if (!stored) return reply('sandbox_run: the output index did not keep the output', true);
    const header = `[sandbox_run ${language} sha=${stored.sha} bytes=${bytes(kept)}${result.cut ? ' cut at 4 MB' : ''}${status === '' ? '' : ` ${status}`}]`;
    const budget = REPLY_MAX_BYTES - bytes(header) - 1;
    const chunks = intent === undefined ? null : bestChunks(store, intent, stored.sha, budget);
    return reply(`${header}\n${chunks ?? headAndTail(kept)}`);
  }, workingDirectory);
}

const sandboxRunTool = (workingDirectory?: string) => ({
  name: 'sandbox_run',
  description: 'Run python, node or bash code in the project (30 s limit). Output over 3 000 bytes is kept in the output index: the reply shows its best chunks for intent (else head and tail) and its sha (read more with output_fetch).',
  schema: sandboxRunSchema,
  annotations: { destructiveHint: true },
  handler: async (args: unknown): Promise<Reply> => {
    const parsed = z.object(sandboxRunSchema).safeParse(args ?? {});
    if (!parsed.success) {
      return reply(`sandbox_run: ${parsed.error.issues.map((issue) => `${issue.path.join('.') || 'arguments'}: ${issue.message}`).join('; ')}`, true);
    }
    // A source argument reaches the schema only with OMC_STORED_SOURCE=1 at start; without it the argument is refused, not dropped.
    const rawSource = typeof args === 'object' && args !== null ? (args as { source?: unknown }).source : undefined;
    if (rawSource !== undefined && parsed.data.source === undefined) {
      return reply('sandbox_run: source needs OMC_STORED_SOURCE=1 in the environment the server starts with.', true);
    }
    const source = typeof parsed.data.source === 'string' ? parsed.data.source : undefined;
    return runAndAnswer(parsed.data.language, parsed.data.code, parsed.data.intent, workingDirectory, source);
  },
});

// The outputs of a batch run in order, then the hits of each query among them. The index is written once all commands ended.
async function runBatch(commands: string[], queries: string[], workingDirectory?: string): Promise<Reply> {
  const unavailable = ftsStoreUnavailableReason();
  if (unavailable !== null) return reply(`sandbox_batch: ${unavailable}`, true);
  // Checked before any command runs: every output of the batch is kept in the index, so none of them can be kept unmasked.
  const secrets = loadSecretLiterals();
  if (secrets.notice !== '') return reply(`sandbox_batch: ${UNMASKABLE_REFUSAL}`, true);

  const runs: RunResult[] = [];
  for (const command of commands) {
    try {
      runs.push(await runProgram('bash', command, workingDirectory));
    } catch (error) {
      return reply(`sandbox_batch: ${errorText(error)}`, true);
    }
  }

  return withOutputIndex((store) => {
    const shas: string[] = [];
    const lines: string[] = [];
    for (const [index, run] of runs.entries()) {
      const status = `${run.timedOut ? `timed out after ${RUN_TIMEOUT_MS / 1000} s` : `exit ${run.exitCode ?? 'signal'}`}${run.cut ? ' cut at 4 MB' : ''}`;
      const text = maskStoredSecretsIn(fullText(run), secrets.literals);
      const body = `[${status}]\n${text}`;
      const stored = replaceSource(store, { sourceKey: runSourceKey(body), kind: 'run:bash', tool: 'sandbox_batch', text: body });
      if (!stored) return reply('sandbox_batch: the output index did not keep an output', true, BATCH_REPLY_MAX_BYTES);
      shas.push(stored.sha);
      lines.push(`[${index + 1}] ${status} sha=${stored.sha} bytes=${bytes(text)}\n${headWithin(text, COMMAND_HEAD_BYTES)}`);
    }

    for (const query of queries) {
      const hits = search(store, query, { limit: SEARCH_LIMIT, source: 'run:', shas, sort: 'rank' }).slice(0, QUERY_HITS_MAX);
      if (hits.length === 0) {
        lines.push(`query "${query}": no hit among the ${SEARCH_LIMIT} best hits of the index`);
        continue;
      }
      lines.push(`query "${query}": ${hits.length} hit(s)`);
      for (const hit of hits) lines.push(`sha=${hit.sha} ${excerpt(hit.text, termsOf(query), QUERY_HIT_BYTES)}`);
    }
    return reply(lines.join('\n'), false, BATCH_REPLY_MAX_BYTES);
  }, workingDirectory);
}

const sandboxBatchTool = (workingDirectory?: string) => ({
  name: 'sandbox_batch',
  description: 'Run up to 10 bash commands in the project, in order (30 s each). Each output goes to the output index; the reply gives each exit code and sha with its head, then the hits of up to 5 queries among these outputs.',
  schema: sandboxBatchSchema,
  annotations: { destructiveHint: true },
  handler: async (args: unknown): Promise<Reply> => {
    const parsed = z.object(sandboxBatchSchema).safeParse(args ?? {});
    if (!parsed.success) {
      return reply(`sandbox_batch: ${parsed.error.issues.map((issue) => `${issue.path.join('.') || 'arguments'}: ${issue.message}`).join('; ')}`, true);
    }
    return runBatch(parsed.data.commands, parsed.data.queries ?? [], workingDirectory);
  },
});

/** The sandbox-run tools bound to a project: the session's working directory, or the host's project when none is given. */
export function createSandboxTools(workingDirectory?: string) {
  return [sandboxRunTool(workingDirectory), sandboxBatchTool(workingDirectory), createStoreAddTool(workingDirectory)];
}

/** The sandbox-run tools, registered only with OMC_ENABLE_TOOLS=sandbox-run. */
export const sandboxTools = createSandboxTools();
