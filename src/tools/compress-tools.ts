/**
 * Compress group tools (OMC_ENABLE_TOOLS=compress). `ctx_compress` cuts a project file or a text on the model's request with
 * the compression core of tool results (scripts/lib/tool-output-compress.mjs). The masked original is kept in the output index
 * and in the state root, so `output_fetch` reads it back by the hash. Savings are written to the savings log, which ctx_stats
 * sums. The cut text comes from outside the model's context, so the reply frames it as untrusted.
 */

import { closeSync, existsSync, fstatSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { appendSavingsRows, savingsLogPath } from '../../scripts/lib/compress-savings-log.mjs';
import { ftsStoreUnavailableReason } from '../../scripts/lib/fts-store.mjs';
import { openRegularFile, readRegularFile } from '../../scripts/lib/regular-file.mjs';
import { loadSecretLiterals, maskStoredSecretsIn } from '../../scripts/lib/secret-literals.mjs';
import { compressToolOutput, indexOriginal, originalPath, storeOriginal } from '../../scripts/lib/tool-output-compress.mjs';
import { COMPRESS_MAX_INPUT_BYTES } from '../../scripts/lib/tool-output-cut.mjs';
import { REDACT_BUDGET_MS, redactToolResponse } from '../../scripts/lib/tool-output-redact.mjs';
import { TOOL_CATEGORIES } from '../constants/index.js';
import { parseDisabledGroups } from '../mcp/disable-tools.js';
import { resolveSessionId } from '../lib/session-id.js';
import { validateWorkingDirectory } from '../lib/worktree-paths.js';
import { indexStateRoot, UNMASKABLE_REFUSAL } from './output-tools.js';
import { capToolText, frameUntrusted, resolveToolFile } from './tool-output.js';

/** The longest reply of ctx_compress, in bytes: the cut text is capped so that the frame and the lines around it fit. */
const REPLY_MAX_BYTES = 8192;
/** A project file larger than this is refused before it is read. */
const FILE_MAX_BYTES = 50 * 1024 * 1024;
/** Token counts are estimates at 4 bytes per token: the server has no tokenizer. */
const BYTES_PER_TOKEN = 4;
/** The bytes a cut note takes at most: "\n[<bytes> bytes cut]\n" for a text of up to 2 MiB. */
const CUT_NOTE_RESERVE_BYTES = 32;
/** The room for a meta line whose percentage is wider than the one it is sized with ("0.0" against "100.0"). */
const META_SLACK_BYTES = 8;

type Reply = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

const ctxCompressSchema = {
  path: z.string().min(1).optional().describe('Project file the server reads, so its text does not pass through the model'),
  content: z.string().optional().describe('Text to compress, e.g. a command result that code already holds'),
};

const ctxStatsSchema = {
  scope: z.enum(['session', 'all']).optional().describe('session (default) or all'),
};

function reply(text: string, isError = false): Reply {
  const body = { content: [{ type: 'text' as const, text: capToolText(text, REPLY_MAX_BYTES) }] };
  return isError ? { ...body, isError: true } : body;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

const invalidArguments = (tool: string, error: z.ZodError) =>
  reply(`${tool}: ${error.issues.map((issue) => `${issue.path.join('.') || 'arguments'}: ${issue.message}`).join('; ')}`, true);

// The session of the call: OMC_SESSION_ID, the source that state_list_active reads too. Undefined when it is not set.
const sessionOfCall = (): string | undefined => resolveSessionId({ context: 'cli' });

// The session name of a call without OMC_SESSION_ID: its savings rows and stored originals carry it.
const UNKNOWN_SESSION = 'unknown';

// output_fetch is in the output category: OMC_DISABLE_TOOLS=output hides it, and then the reply does not name it.
const outputFetchOn = (): boolean => !parseDisabledGroups(process.env.OMC_DISABLE_TOOLS).has(TOOL_CATEGORIES.OUTPUT);

// The text of a project file. A relative path is read from the root of the session's project, else of the host's; the file must lie inside it. openRegularFile refuses a
// FIFO, a device or a directory without waiting for a writer. The size is read from the open descriptor, and the bytes read are
// checked too, so a file that grows after the check is refused.
function readProjectFile(path: string, sessionDirectory?: string): string {
  const relative = sessionDirectory === undefined && !isAbsolute(path) ? join(validateWorkingDirectory(), path) : path;
  const file = resolveToolFile(relative, { insideProject: true, workingDirectory: sessionDirectory });
  const tooLarge = new Error(`ctx_compress: ${path} is larger than 50 MiB`);
  const fd = openRegularFile(file);
  try {
    if (fstatSync(fd).size > FILE_MAX_BYTES) throw tooLarge;
    const bytes = readFileSync(fd);
    if (bytes.length > FILE_MAX_BYTES) throw tooLarge;
    return bytes.toString('utf8');
  } finally {
    closeSync(fd);
  }
}

// Masks the text, cuts it, keeps the masked original in the output index and the state root, and writes the savings row.
function compressText(label: string, raw: string, sessionDirectory?: string): Reply {
  // The state root output_fetch reads the originals from.
  const stateRoot = indexStateRoot(sessionDirectory);
  const session = sessionOfCall() ?? UNKNOWN_SESSION;

  // Masking comes first, stored secret literals before the credential patterns: the reply and the stored original hold only
  // masked text. A secret store that cannot be read leaves the text neither kept nor answered.
  const secrets = loadSecretLiterals();
  if (secrets.notice !== '') return reply(`ctx_compress: ${UNMASKABLE_REFUSAL}`, true);
  const masked = redactToolResponse('ctx_compress', maskStoredSecretsIn(raw, secrets.literals), { budgetMs: REDACT_BUDGET_MS });
  if (masked.unscanned > 0) return reply('ctx_compress: the text could not be masked in time; nothing was compressed', true);
  const original = masked.value as string;
  if (Buffer.byteLength(original, 'utf8') > COMPRESS_MAX_INPUT_BYTES) {
    return reply('ctx_compress: not compressed: the text is larger than 2 MiB, the most the compression core takes. No content returned.');
  }

  // The store option lets a JSON cut write the original (as the hook does). Any other cut is stored below.
  const result = compressToolOutput({ toolName: 'ctx_compress', text: original, store: { stateRoot, session, dryRun: false } });
  if (!result) {
    return reply('ctx_compress: not compressed: the cut saves less than 20% and 1 KiB, or the text is under 4 KiB. No content returned.');
  }

  const sha = indexOriginal(stateRoot, { session, agent: null, toolName: 'ctx_compress', text: original });
  if (sha === null) {
    return reply(`ctx_compress: the output index is unavailable (${ftsStoreUnavailableReason() ?? 'write failed'}); output_fetch cannot read the original`, true);
  }
  // A JSON cut that keeps records has written the original already; a whitespace-only JSON cut and every other cut store it here, once.
  if (!existsSync(originalPath(stateRoot, session, original))) storeOriginal(stateRoot, session, original);

  const originalBytes = Buffer.byteLength(original, 'utf8');
  const frame = { tool: 'ctx_compress', source: label };
  const tail = outputFetchOn() ? [`retrieve: output_fetch {sha: ${sha}, pattern}`] : [];
  // The meta line gives the sizes of the text the reply returns, so the cut text is sized first: it takes what the reply has left
  // after the lines around it. Those lines are sized with the original's size, the widest numbers they can show; META_SLACK_BYTES
  // covers the wider percentage of the final meta line.
  const linesAround = (compressedBytes: number) =>
    [compressMeta(sha, originalBytes, compressedBytes, result.kind), frameUntrusted('', frame), ...tail].join('\n');
  const body = capMiddle(result.text, REPLY_MAX_BYTES - Buffer.byteLength(linesAround(originalBytes), 'utf8') - META_SLACK_BYTES);
  // The savings row and the meta line count the bytes of the cut text that the reply returns.
  const compressedBytes = Buffer.byteLength(body, 'utf8');
  try {
    appendSavingsRows(savingsLogPath(stateRoot), [{
      ts: new Date().toISOString(),
      session,
      agent: null,
      tool: 'ctx_compress',
      kind: result.kind,
      rule: null,
      before: originalBytes,
      after: compressedBytes,
      shadow: false,
    }]);
  } catch {
    // The savings log is advisory (see compress-savings-log.mjs): a failed write keeps the compression.
  }

  return reply([compressMeta(sha, originalBytes, compressedBytes, result.kind), frameUntrusted(body, frame), ...tail].join('\n'));
}

// The meta line of a compression: the hash, the token estimates of the original and of the text returned, the savings in percent.
function compressMeta(sha: string, originalBytes: number, compressedBytes: number, kind: string): string {
  return [
    `[ctx_compress hash=${sha}`,
    `original_tokens=${Math.ceil(originalBytes / BYTES_PER_TOKEN)}`,
    `compressed_tokens=${Math.ceil(compressedBytes / BYTES_PER_TOKEN)}`,
    `savings_percent=${(((originalBytes - compressedBytes) / originalBytes) * 100).toFixed(1)}`,
    `transforms=${kind}]`,
  ].join(' ');
}

// Keeps the start and the end of a text within maxBytes UTF-8 bytes; a line between them says how many bytes were cut. A cut never
// splits a UTF-8 sequence.
function capMiddle(text: string, maxBytes: number): string {
  const all = Buffer.from(text, 'utf8');
  if (all.length <= maxBytes) return text;
  const keep = maxBytes - CUT_NOTE_RESERVE_BYTES;
  let headEnd = Math.floor(keep / 2);
  while (headEnd > 0 && (all[headEnd] & 0xc0) === 0x80) headEnd--;
  let tailStart = all.length - (keep - headEnd);
  while (tailStart < all.length && (all[tailStart] & 0xc0) === 0x80) tailStart++;
  return `${all.subarray(0, headEnd).toString('utf8')}\n[${tailStart - headEnd} bytes cut]\n${all.subarray(tailStart).toString('utf8')}`;
}

const ctxCompressTool = (sessionDirectory?: string) => ({
  name: 'ctx_compress',
  description: 'Compress a project file (path) or a text (content). Returns the compressed text and a hash; with the output category on, output_fetch {sha: hash} reads the original back. A text the cut does not shrink enough is not returned.',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  schema: ctxCompressSchema,
  handler: async (args: unknown): Promise<Reply> => {
    const parsed = z.object(ctxCompressSchema).safeParse(args ?? {});
    if (!parsed.success) return invalidArguments('ctx_compress', parsed.error);
    const { path, content } = parsed.data;
    if ((path === undefined) === (content === undefined)) {
      return reply('ctx_compress: give exactly one of path and content', true);
    }
    try {
      return path === undefined
        ? compressText('content', content as string, sessionDirectory)
        : compressText(path, readProjectFile(path, sessionDirectory), sessionDirectory);
    } catch (error) {
      return reply(errorText(error), true);
    }
  },
});

type Totals = { compressions: number; before: number; after: number };

const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

// The rows of the savings log that ctx_compress wrote. A line that does not parse is skipped, as the log is advisory.
function compressRows(stateRoot: string): Array<Record<string, unknown>> {
  const file = savingsLogPath(stateRoot);
  if (!existsSync(file)) return [];
  const rows: Array<Record<string, unknown>> = [];
  for (const line of readRegularFile(file).split('\n')) {
    if (line === '') continue;
    try {
      const row = JSON.parse(line) as Record<string, unknown>;
      if (row?.tool === 'ctx_compress') rows.push(row);
    } catch {
      // a line that does not parse is left out
    }
  }
  return rows;
}

function totalsOf(rows: Array<Record<string, unknown>>): Totals {
  return rows.reduce<Totals>(
    (sum, row) => ({ compressions: sum.compressions + 1, before: sum.before + num(row.before), after: sum.after + num(row.after) }),
    { compressions: 0, before: 0, after: 0 },
  );
}

function summary(label: string, totals: Totals): string {
  const saved = totals.before > 0 ? (((totals.before - totals.after) / totals.before) * 100).toFixed(1) : '0.0';
  return `${label}: compressions=${totals.compressions} before=${totals.before} B after=${totals.after} B savings_percent=${saved}`;
}

const ctxStatsTool = (sessionDirectory?: string) => ({
  name: 'ctx_stats',
  description: 'Sums of ctx_compress: compressions and bytes before and after, for the session (default) or all sessions in the savings log (30 days). The session is OMC_SESSION_ID; without it the reply counts all sessions and says so.',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  schema: ctxStatsSchema,
  handler: async (args: unknown): Promise<Reply> => {
    const parsed = z.object(ctxStatsSchema).safeParse(args ?? {});
    if (!parsed.success) return invalidArguments('ctx_stats', parsed.error);
    const scope = parsed.data.scope ?? 'session';
    // Without OMC_SESSION_ID no session is known, and a sum over one session would be a sum of an arbitrary set: every session is
    // counted instead, and the reply says so.
    const session = scope === 'session' ? sessionOfCall() : undefined;
    const label = scope === 'all' ? 'ctx_stats scope=all'
      : session === undefined ? 'ctx_stats scope=session (session unknown, so all sessions are counted)'
        : 'ctx_stats scope=session';
    try {
      const rows = compressRows(indexStateRoot(sessionDirectory)).filter((row) => session === undefined || row.session === session);
      return reply(summary(label, totalsOf(rows)));
    } catch (error) {
      return reply(errorText(error), true);
    }
  },
});

/** The compress tools bound to a session's directory, or to the host's project when none is given. */
export function createCompressTools(sessionDirectory?: string) {
  return [ctxCompressTool(sessionDirectory), ctxStatsTool(sessionDirectory)];
}
