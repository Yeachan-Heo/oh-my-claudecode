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
import { COMPRESS_MAX_INPUT_BYTES, compressToolOutput, indexOriginal, originalPath, storeOriginal } from '../../scripts/lib/tool-output-compress.mjs';
import { REDACT_BUDGET_MS, redactToolResponse } from '../../scripts/lib/tool-output-redact.mjs';
import { TOOL_CATEGORIES } from '../constants/index.js';
import { parseDisabledGroups } from '../mcp/disable-tools.js';
import { resolveSessionId } from '../lib/session-id.js';
import { getOmcRoot, validateWorkingDirectory } from '../lib/worktree-paths.js';
import { capToolText, frameUntrusted, resolveToolFile } from './tool-output.js';

/** The longest reply of ctx_compress, in bytes: the cut text is capped so that the frame and the lines around it fit. */
const REPLY_MAX_BYTES = 8192;
/** A project file larger than this is refused before it is read. */
const FILE_MAX_BYTES = 50 * 1024 * 1024;
/** Token counts are estimates at 4 bytes per token: the server has no tokenizer. */
const BYTES_PER_TOKEN = 4;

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

// The session of the call: OMC_SESSION_ID, as for the other CLI-side tools. The savings row and the stored original carry it.
const currentSession = (): string => resolveSessionId({ context: 'cli' }) ?? 'unknown';

// The subagent that made the call, from OMC_AGENT_ID. Null for the main agent.
const currentAgent = (): string | null => process.env.OMC_AGENT_ID?.trim() || null;

// output_fetch is in the output category: OMC_DISABLE_TOOLS=output hides it, and then the reply does not name it.
const outputFetchOn = (): boolean => !parseDisabledGroups(process.env.OMC_DISABLE_TOOLS).has(TOOL_CATEGORIES.OUTPUT);

// The text of a project file. A relative path is read from the project root; the file must lie inside it. openRegularFile refuses a
// FIFO, a device or a directory without waiting for a writer. The size is read from the open descriptor, and the bytes read are
// checked too, so a file that grows after the check is refused.
function readProjectFile(path: string): string {
  const file = resolveToolFile(isAbsolute(path) ? path : join(validateWorkingDirectory(), path), { insideProject: true });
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
function compressText(label: string, raw: string): Reply {
  const stateRoot = getOmcRoot(validateWorkingDirectory());
  const session = currentSession();
  const agent = currentAgent();

  // Masking comes first: the reply and the stored original hold only masked text.
  const masked = redactToolResponse('ctx_compress', raw, { budgetMs: REDACT_BUDGET_MS });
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

  const sha = indexOriginal(stateRoot, { session, agent, toolName: 'ctx_compress', text: original });
  if (sha === null) {
    return reply(`ctx_compress: the output index is unavailable (${ftsStoreUnavailableReason() ?? 'write failed'}); output_fetch cannot read the original`, true);
  }
  // A JSON cut that keeps records has written the original already; a whitespace-only JSON cut and every other cut store it here, once.
  if (!existsSync(originalPath(stateRoot, session, original))) storeOriginal(stateRoot, session, original);

  const originalBytes = Buffer.byteLength(original, 'utf8');
  const compressedBytes = Buffer.byteLength(result.text, 'utf8');
  try {
    appendSavingsRows(savingsLogPath(stateRoot), [{
      ts: new Date().toISOString(),
      session,
      agent,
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

  const frame = { tool: 'ctx_compress', source: label };
  const meta = [
    `[ctx_compress hash=${sha}`,
    `original_tokens=${Math.ceil(originalBytes / BYTES_PER_TOKEN)}`,
    `compressed_tokens=${Math.ceil(compressedBytes / BYTES_PER_TOKEN)}`,
    `savings_percent=${(((originalBytes - compressedBytes) / originalBytes) * 100).toFixed(1)}`,
    `transforms=${result.kind}]`,
  ].join(' ');
  const tail = outputFetchOn() ? [`retrieve: output_fetch {sha: ${sha}, pattern}`] : [];
  // The meta and retrieve lines always fit; the cut text takes what is left of the reply.
  const fixed = Buffer.byteLength([meta, frameUntrusted('', frame), ...tail].join('\n'), 'utf8');
  const body = capToolText(result.text, REPLY_MAX_BYTES - fixed);
  return reply([meta, frameUntrusted(body, frame), ...tail].join('\n'));
}

const ctxCompressTool = {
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
        ? compressText('content', content as string)
        : compressText(path, readProjectFile(path));
    } catch (error) {
      return reply(errorText(error), true);
    }
  },
};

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

const ctxStatsTool = {
  name: 'ctx_stats',
  description: "Sums of ctx_compress: compressions and bytes before and after, for the session (default) or all sessions in the savings log (30 days); subagent rows shown apart. The session is OMC_SESSION_ID; without it all calls share session 'unknown'.",
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  schema: ctxStatsSchema,
  handler: async (args: unknown): Promise<Reply> => {
    const parsed = z.object(ctxStatsSchema).safeParse(args ?? {});
    if (!parsed.success) return invalidArguments('ctx_stats', parsed.error);
    const scope = parsed.data.scope ?? 'session';
    const session = currentSession();
    try {
      const rows = compressRows(getOmcRoot(validateWorkingDirectory())).filter((row) => scope === 'all' || row.session === session);
      const main = rows.filter((row) => row.agent === undefined || row.agent === null);
      const agents = new Map<string, Array<Record<string, unknown>>>();
      for (const row of rows) {
        if (typeof row.agent !== 'string') continue;
        agents.set(row.agent, [...(agents.get(row.agent) ?? []), row]);
      }
      const lines = [summary(`ctx_stats scope=${scope}`, totalsOf(rows)), summary('main', totalsOf(main))];
      for (const agent of [...agents.keys()].sort()) lines.push(summary(`agent ${agent}`, totalsOf(agents.get(agent) ?? [])));
      return reply(lines.join('\n'));
    } catch (error) {
      return reply(errorText(error), true);
    }
  },
};

export { ctxCompressTool, ctxStatsTool };
