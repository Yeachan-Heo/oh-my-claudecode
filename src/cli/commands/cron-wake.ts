/**
 * The model part of a cron job (`omc cron add --prompt-file`): one `claude -p` call per run that printed output.
 *
 * The script's output is the model's input, so it is untrusted. The model gets only the tools in WAKE_TOOLS (read-only), no
 * MCP servers, no settings and no slash commands (ISOLATED_ARGS), and the output reaches it inside an untrusted-content
 * envelope. Every call is booked in a cost ledger per job (`<name>.runs.jsonl`), and a lock per job keeps two runs apart.
 * cron.ts decides when a run happens and where its result goes; this module starts the model and keeps the books.
 */

import { spawn } from 'child_process';
import { appendFileSync, existsSync, readFileSync } from 'fs';
import { delimiter, dirname } from 'path';
import { untrustedEnvelope } from '../../../scripts/lib/context-text-sanitize.mjs';
import { providerLib } from '../../../scripts/lib/provider-lib.mjs';
import { ISOLATED_ARGS } from '../../a2a/claude-run.js';
import { acquireFileLockSync, lockPathFor, releaseFileLockSync } from '../../lib/file-lock.js';

export const WAKE_TOOLS = ['Read', 'Grep', 'Glob'] as const;
export const WAKE_DEFAULT_MAX_TURNS = 5;
const WAKE_MAX_TURNS_LIMIT = 50;
/** Time limit of one model call: the child is killed when it is reached. */
const WAKE_TIMEOUT_MS = 600_000;
const WAKE_ID = /^[0-9a-f]{16}$/;
/** A model name as `claude --model` takes it. It starts with a letter or digit, so it can never read as an option. */
export const CLAUDE_MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:\/@\[\]-]{0,99}$/;
/** The whole answer of a model with nothing to report; a quiet job sends nothing for it. */
export const WAKE_QUIET_REPLY = 'NOTHING_TO_REPORT';
const QUIET_REPLY = new RegExp(`^[\`*"']*${WAKE_QUIET_REPLY}[\`*"'.]*$`);
const QUIET_INSTRUCTION = `If the output holds nothing the user needs to know, answer with exactly ${WAKE_QUIET_REPLY} and nothing else. No message is sent then.`;

export interface CronWake {
  /** Random id of this wake job. The cost ledger counts the runs of this id, so a job removed and added again starts with a new budget. */
  id: string;
  /** Prompt file relative to the project, inside .omc/cron-scripts; its text is the prompt, the script output follows it. */
  promptFile: string;
  /** From this instant (ISO 8601) the job runs nothing, not even its script. */
  until: string;
  /** Budget of one model call (claude --max-budget-usd). */
  maxUsd: number;
  /** Budget of all model calls of this job together, from the cost ledger. */
  maxTotalUsd: number;
  /** A non-empty subset of WAKE_TOOLS. */
  tools: string[];
  /** Turns of one model call (claude --max-turns). */
  maxTurns: number;
  /** The claude binary that `add` found; a run starts this file, not whatever is on PATH then. */
  claude: string;
  /** The model of each call (claude --model), e.g. haiku. Absent means the default model of claude. */
  model?: string;
  /** With true, a model answer that is only WAKE_QUIET_REPLY is not sent (`cron add --allow-silence`). Absent means every answer is sent. */
  quiet?: boolean;
}

export type WakeCheck = { ok: true; wake: CronWake } | { ok: false; reason: string };

/** One row of the cost ledger: a call is `started` (reserving maxUsd) and then `done` (with its cost, when claude reported one). */
export type WakeLedgerRow =
  | { event: 'started'; job: string; run: string; maxUsd: number; at: string }
  | { event: 'done'; job: string; run: string; total_cost_usd?: number; at: string };

interface ClaudeChildLib {
  childEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
}

interface SettingsLib {
  starterCommand(program: string, args: string[], options: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv }): { file: string; args: string[] };
  resolveClaudeBinary(profile: object, env: NodeJS.ProcessEnv): string | null;
}

function isBudget(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code;
  return code ?? (error instanceof Error ? error.message : String(error));
}

/**
 * Checks a wake object as `add` wrote it or as `run` reads it from jobs.json. The tools are checked again at every run: a
 * registry edited by hand cannot grant Bash, Edit or Write.
 */
export function checkWake(value: unknown): WakeCheck {
  const no = (reason: string): WakeCheck => ({ ok: false, reason });
  if (typeof value !== 'object' || value === null) return no('wake is not an object');
  const w = value as Record<string, unknown>;
  if (typeof w.id !== 'string' || !WAKE_ID.test(w.id)) return no('wake id must be 16 lowercase hex digits');
  if (typeof w.promptFile !== 'string' || w.promptFile === '') return no('wake prompt file is missing');
  if (typeof w.until !== 'string' || !Number.isFinite(Date.parse(w.until))) return no('wake until is not a date');
  if (!isBudget(w.maxUsd)) return no('wake maxUsd must be a positive number');
  if (!isBudget(w.maxTotalUsd) || w.maxTotalUsd < w.maxUsd) return no('wake maxTotalUsd must be a positive number, not below maxUsd');
  const tools = w.tools;
  if (!Array.isArray(tools) || tools.length === 0 || new Set(tools).size !== tools.length
    || !tools.every((tool) => typeof tool === 'string' && (WAKE_TOOLS as readonly string[]).includes(tool))) {
    return no(`wake tools must be a non-empty list of ${WAKE_TOOLS.join(', ')}`);
  }
  if (typeof w.maxTurns !== 'number' || !Number.isInteger(w.maxTurns) || w.maxTurns < 1 || w.maxTurns > WAKE_MAX_TURNS_LIMIT) {
    return no(`wake maxTurns must be a whole number from 1 to ${WAKE_MAX_TURNS_LIMIT}`);
  }
  if (typeof w.claude !== 'string' || w.claude.trim() === '') return no('wake claude binary is missing');
  const model = w.model;
  if (model !== undefined && (typeof model !== 'string' || !CLAUDE_MODEL_NAME.test(model))) return no('wake model is not a model name');
  const quiet = w.quiet;
  if (quiet !== undefined && typeof quiet !== 'boolean') return no('wake quiet must be true or false');
  return {
    ok: true,
    wake: {
      id: w.id,
      promptFile: w.promptFile,
      until: w.until,
      maxUsd: w.maxUsd,
      maxTotalUsd: w.maxTotalUsd,
      tools: tools as string[],
      maxTurns: w.maxTurns,
      claude: w.claude,
      ...(typeof model === 'string' ? { model } : {}),
      ...(typeof quiet === 'boolean' ? { quiet } : {}),
    },
  };
}

/** The claude binary that `add` stores: the same search as the provider launchers (OMC_PROVIDER_CLAUDE_BIN first). */
export function resolveWakeClaude(env: NodeJS.ProcessEnv = process.env): string | null {
  return (providerLib('settings.cjs') as SettingsLib).resolveClaudeBinary({}, env);
}

/** The environment of a model call: the same cleaning as the other one-shot calls, the login token of claude kept, and the node directory first on PATH. */
export function wakeEnv(env: NodeJS.ProcessEnv, execPath: string): NodeJS.ProcessEnv {
  const clean = (providerLib('claude-child.cjs') as ClaudeChildLib).childEnv(env);
  const token = env.CLAUDE_CODE_OAUTH_TOKEN;
  if (token) clean.CLAUDE_CODE_OAUTH_TOKEN = token;
  clean.PATH = [dirname(execPath), clean.PATH].filter(Boolean).join(delimiter);
  return clean;
}

/** The arguments of one call. The order is fixed: the run tests compare it exactly. */
export function wakeArgs(wake: CronWake): string[] {
  return [
    '-p',
    '--output-format',
    'json',
    ...(wake.model === undefined ? [] : ['--model', wake.model]),
    '--tools',
    wake.tools.join(','),
    '--disallowedTools',
    'mcp__*',
    '--permission-mode',
    'dontAsk',
    '--max-turns',
    String(wake.maxTurns),
    '--max-budget-usd',
    String(wake.maxUsd),
    '--no-session-persistence',
    ...ISOLATED_ARGS,
  ];
}

/** Whether a whole model answer is the quiet marker (trimmed; quotes, emphasis and a period around it are allowed). */
export function isQuietReply(text: string): boolean {
  return QUIET_REPLY.test(text.trim());
}

/**
 * The stdin of one call: the prompt file's text, then the script output inside the untrusted-content envelope. A quiet job adds
 * the instruction that the marker is the answer when nothing needs saying.
 */
export function wakeInput(prompt: string, output: string, quiet = false): string {
  const silence = quiet ? `${QUIET_INSTRUCTION}\n\n` : '';
  return `${prompt}\n\n${silence}${untrustedEnvelope(output, 'file-content')}\n`;
}

/** The program and arguments that start the claude of a wake job on `platform`; a Windows .cmd shim is started through node. */
export function wakeInvocation(wake: CronWake, platform: NodeJS.Platform, env: NodeJS.ProcessEnv): { file: string; args: string[] } {
  return (providerLib('settings.cjs') as SettingsLib).starterCommand(wake.claude, wakeArgs(wake), { platform, env });
}

/** Usage is compared in micro-dollars: a sum of cents-sized costs drifts in floating point. */
export function overBudget(spentUsd: number, maxUsd: number, maxTotalUsd: number): boolean {
  return Math.round((spentUsd + maxUsd) * 1_000_000) > Math.round(maxTotalUsd * 1_000_000);
}

function parseLedgerRow(line: string): WakeLedgerRow | null {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const r = value as Record<string, unknown>;
  if (typeof r.job !== 'string' || typeof r.run !== 'string' || typeof r.at !== 'string') return null;
  if (r.event === 'started' && isBudget(r.maxUsd)) {
    return { event: 'started', job: r.job, run: r.run, maxUsd: r.maxUsd, at: r.at };
  }
  if (r.event === 'done' && (r.total_cost_usd === undefined || (typeof r.total_cost_usd === 'number' && Number.isFinite(r.total_cost_usd) && r.total_cost_usd >= 0))) {
    return { event: 'done', job: r.job, run: r.run, ...(r.total_cost_usd === undefined ? {} : { total_cost_usd: r.total_cost_usd as number }), at: r.at };
  }
  return null;
}

/**
 * USD spent by the runs of one wake job. A run counts the cost claude reported; a run without one, or one with no `done` row
 * (its process was killed), counts the maxUsd it reserved. An unreadable row is an error: the caller must not call the model.
 */
export function wakeSpentUsd(ledger: string, jobId: string): { ok: true; spent: number } | { ok: false; reason: string } {
  if (!existsSync(ledger)) return { ok: true, spent: 0 };
  let text: string;
  try {
    text = readFileSync(ledger, 'utf8');
  } catch (error) {
    return { ok: false, reason: `cost ledger cannot be read: ${ledger}: ${errorCode(error)}` };
  }
  const runs = new Map<string, { job: string; maxUsd: number; done: boolean; cost?: number }>();
  const lines = text.split('\n');
  for (const [index, line] of lines.entries()) {
    if (line.trim() === '') continue;
    const row = parseLedgerRow(line);
    const run = row?.event === 'done' ? runs.get(row.run) : undefined;
    const unreadable = { ok: false as const, reason: `cost ledger row ${index + 1} is unreadable: ${ledger}` };
    if (!row) return unreadable;
    if (row.event === 'started') {
      if (runs.has(row.run)) return unreadable;
      runs.set(row.run, { job: row.job, maxUsd: row.maxUsd, done: false });
      continue;
    }
    // A done row must follow its started row, once, from the same job.
    if (!run || run.done || run.job !== row.job) return unreadable;
    run.done = true;
    run.cost = row.total_cost_usd;
  }
  let spent = 0;
  for (const run of runs.values()) {
    if (run.job === jobId) spent += run.cost ?? run.maxUsd;
  }
  return { ok: true, spent };
}

/** Books one row of the cost ledger. A row that cannot be written throws: no call may follow a `started` row that is missing. */
export function appendWakeRow(ledger: string, row: WakeLedgerRow): void {
  appendFileSync(ledger, `${JSON.stringify(row)}\n`);
}

/**
 * Takes the lock of one wake job. A lock whose owner (PID and start identity) is gone is replaced; a live owner keeps it, and
 * the caller then runs nothing. Returns the release function, or null when the job is held.
 */
export function takeWakeLock(ledger: string): (() => void) | null {
  // staleLockMs 0: the owner decides, not the age of the lock file.
  const handle = acquireFileLockSync(lockPathFor(ledger), { staleLockMs: 0 });
  return handle ? () => releaseFileLockSync(handle) : null;
}

interface WakeReplyOk {
  ok: true;
  text: string;
  totalCostUsd?: number;
}

interface WakeReplyFailed {
  ok: false;
  reason: string;
  totalCostUsd?: number;
}

export type WakeReply = WakeReplyOk | WakeReplyFailed;

function readReply(stdout: string, status: number | null, signal: NodeJS.Signals | null, timedOut: boolean): WakeReply {
  if (timedOut) return { ok: false, reason: `timed out after ${WAKE_TIMEOUT_MS / 1000} s` };
  if (status !== 0) return { ok: false, reason: status !== null ? `exit ${status}` : `signal ${signal}` };
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { ok: false, reason: 'printed no JSON' };
  }
  if (typeof parsed !== 'object' || parsed === null) return { ok: false, reason: 'printed no JSON' };
  const reply = parsed as { result?: unknown; is_error?: unknown; total_cost_usd?: unknown };
  const totalCostUsd = typeof reply.total_cost_usd === 'number' && Number.isFinite(reply.total_cost_usd) && reply.total_cost_usd >= 0
    ? reply.total_cost_usd
    : undefined;
  if (reply.is_error === true) return { ok: false, reason: 'reported an error', totalCostUsd };
  if (typeof reply.result !== 'string' || reply.result.trim() === '') return { ok: false, reason: 'returned no text', totalCostUsd };
  return { ok: true, text: reply.result.trim(), totalCostUsd };
}

/**
 * One model call in `cwd`, with `input` on stdin. Never rejects: a start error, a timeout and a failed run all come back as a
 * failed reply, which the caller sends as an alert.
 */
export function callWake(wake: CronWake, input: string, cwd: string): Promise<WakeReply> {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    let stdout = '';
    const finish = (reply: WakeReply): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(reply);
    };
    const env = wakeEnv(process.env, process.execPath);
    let child: ReturnType<typeof spawn>;
    try {
      const invocation = wakeInvocation(wake, process.platform, env);
      child = spawn(invocation.file, invocation.args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    } catch (error) {
      finish({ ok: false, reason: `cannot start claude (${errorCode(error)})` });
      return;
    }
    timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, WAKE_TIMEOUT_MS);
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stdin?.on('error', () => {
      // EPIPE when claude exits before it reads its input: the exit decides the outcome.
    });
    child.on('error', (error) => finish({ ok: false, reason: `cannot start claude (${errorCode(error)})` }));
    child.on('close', (status, signal) => finish(readReply(stdout, status, signal, timedOut)));
    child.stdin?.end(input);
  });
}
