/**
 * The attention overview of several computers: this one, and each computer of the ssh registry through its remote
 * runner's `overview` op. A computer that gives no overview is still listed, with the reason. Nothing in a remote
 * answer is run: the answer is parsed, checked against the overview shape, cut and cleaned for the terminal.
 */
import { hostname } from 'os';
import { z } from 'zod';
import { loadSshHosts, type SshHost } from '../../lib/ssh-hosts.js';
import { terminalText } from '../../lib/terminal-text.js';
import { addReplyPart, exchange, type ReplyParts } from '../../tools/remote-tools.js';
import { clipOverview, renderOverviewText, type Overview } from './overview.js';

export type MachineStatus = 'ok' | 'unreachable' | 'timeout' | 'not_allowed' | 'outdated' | 'not_a_runner' | 'failed';

export interface MachineOverview {
  machine: string;
  status: MachineStatus;
  /** A short reason for a status that has no overview; null when there is nothing to add. */
  detail: string | null;
  overview: Overview | null;
}

/** The longest a computer gets to answer: more than the ssh connection itself takes (src/lib/ssh-hosts.ts). */
export const MACHINE_TIMEOUT_MS = 15_000;
/** The most text of one overview a computer may send. A larger one fails its read. */
const OVERVIEW_MAX_BYTES = 4 * 1024 * 1024;
/** Exit status of ssh itself for a connection or authentication failure. */
const SSH_CONNECT_FAILED = 255;
const CODE_PATTERN = /^[a-z0-9_]{1,64}$/;

/** One event of the remote runner, as exchange passes it on. */
type RemoteEvent = { event: string; [key: string]: unknown };

const nullableText = z.string().nullable();

const overviewRowSchema = z.object({
  kind: z.enum(['session', 'worker']),
  id: z.string(),
  name: z.string(),
  provider: z.string(),
  team: nullableText,
  directory: nullableText,
  group: nullableText,
  state: z.enum(['working', 'waiting', 'idle', 'dead', 'unknown']),
  since: nullableText,
  waiting_on: nullableText,
  note: nullableText,
  last_answer: nullableText,
  last_answer_source: z.enum(['transcript', 'terminal']).nullable(),
  refs: z.array(z.number().int()),
});

const attentionItemSchema = z.object({
  source: z.enum(['host', 'ultragoal', 'mission', 'recover']),
  kind: z.enum(['permission', 'question', 'worker', 'dialog', 'blocked', 'decision', 'worker-blocked', 'interrupted']),
  severity: z.enum(['high', 'medium', 'low']),
  waiting_on: z.literal('user'),
  session_id: nullableText,
  location: nullableText,
  started_at: nullableText,
  summary: z.string(),
  recommended_action: z.string(),
  operator_question: nullableText,
});

const overviewAskSchema = z.object({
  ask_id: z.string(),
  question: z.string(),
  assumption: z.string(),
  created_at: z.string(),
  session_id: nullableText,
  agent_id: nullableText,
  project: z.string(),
});

const unreadableTeamSchema = z.object({
  team_name: z.string(),
  cwd: z.string(),
  reason: z.string(),
});

const count = z.number().int().nonnegative();

const overviewSchema = z.object({
  schema_version: z.literal(1),
  generated_at: z.string(),
  host: z.enum(['ok', 'unavailable', 'timeout']),
  rows: z.array(overviewRowSchema),
  items: z.array(attentionItemSchema),
  asks: z.array(overviewAskSchema),
  unreadable_teams: z.array(unreadableTeamSchema),
  hidden_finished: count,
  hidden_off_record: count,
  omitted: z.object({ rows: count, items: count, asks: count, unreadable_teams: count }),
});

function parseOverview(text: string): Overview | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  const parsed = overviewSchema.safeParse(value);
  return parsed.success ? (parsed.data satisfies Overview) : undefined;
}

function secondsText(ms: number): string {
  return `${ms / 1000} s`;
}

function failed(machine: string, detail: string): MachineOverview {
  return { machine, status: 'failed', detail, overview: null };
}

function errorMachine(machine: string, event: RemoteEvent): MachineOverview {
  if (event.code === 'op_not_allowed') return { machine, status: 'not_allowed', detail: null, overview: null };
  if (event.code === 'unsupported_op' || event.code === 'bad_request') {
    return { machine, status: 'outdated', detail: null, overview: null };
  }
  const code = typeof event.code === 'string' && CODE_PATTERN.test(event.code) ? event.code : 'error';
  return failed(machine, `the remote runner reported ${code}`);
}

/** One computer's overview, read through its remote runner. Every outcome is a status: nothing is thrown. */
async function readMachine(host: SshHost, timeoutMs: number): Promise<MachineOverview> {
  const machine = host.name;
  const reply: ReplyParts = { parts: [] };
  const seen: { events: number; overviewBytes: number; tooLarge: boolean; terminal?: RemoteEvent } = {
    events: 0,
    overviewBytes: 0,
    tooLarge: false,
  };
  const outcome = await exchange(host, { op: 'overview' }, timeoutMs, (event) => {
    seen.events += 1;
    if (event.event === 'overview') {
      seen.overviewBytes += typeof event.text === 'string' ? Buffer.byteLength(event.text) : 0;
      // Past the cap the call ends at once: its remaining parts are not read.
      if (seen.overviewBytes > OVERVIEW_MAX_BYTES) {
        seen.tooLarge = true;
        return true;
      }
      addReplyPart(reply, event);
      return false;
    }
    if (event.event === 'error' || event.event === 'settled') {
      seen.terminal = event;
      return true;
    }
    return false;
  });

  const { terminal } = seen;
  const completion = reply.completion;
  if (seen.tooLarge) return failed(machine, `the answer is larger than ${OVERVIEW_MAX_BYTES / (1024 * 1024)} MiB`);
  if (terminal?.event === 'error') return errorMachine(machine, terminal);
  if (terminal?.event === 'settled' && completion !== undefined) {
    const overview = typeof completion.text === 'string' ? parseOverview(completion.text) : undefined;
    if (overview === undefined) return failed(machine, 'the answer has an unexpected shape');
    return { machine, status: 'ok', detail: null, overview: clipOverview(overview) };
  }
  if (outcome.timedOut) return { machine, status: 'timeout', detail: secondsText(timeoutMs), overview: null };
  if (outcome.exitCode === SSH_CONNECT_FAILED) return { machine, status: 'unreachable', detail: null, overview: null };
  if (outcome.badLine !== undefined || seen.events === 0) {
    return { machine, status: 'not_a_runner', detail: null, overview: null };
  }
  return failed(machine, 'the answer was incomplete');
}

/** A name that is not in the registry is listed as failed, so it is not silently dropped. */
async function readNamed(name: string, registry: SshHost[], timeoutMs: number): Promise<MachineOverview> {
  const host = registry.find((candidate) => candidate.name === name);
  if (host === undefined) return failed(name, 'no ssh host has this name');
  return readMachine(host, timeoutMs);
}

/**
 * The overview of this computer and of the named registry computers, read in parallel. `names` null means every
 * computer of the registry. This computer comes first, then the others in the order given (or of the registry).
 */
export async function collectMachines(
  names: string[] | null,
  local: Overview,
  options: { timeoutMs?: number } = {},
): Promise<MachineOverview[]> {
  const timeoutMs = options.timeoutMs ?? MACHINE_TIMEOUT_MS;
  const registry = loadSshHosts();
  const remote = await Promise.all(
    names === null
      ? registry.map((host) => readMachine(host, timeoutMs))
      : names.map((name) => readNamed(name, registry, timeoutMs)),
  );
  return [{ machine: hostname(), status: 'ok', detail: null, overview: local }, ...remote];
}

function missingLine(name: string, status: Exclude<MachineStatus, 'ok'>, detail: string | null): string {
  switch (status) {
    case 'unreachable':
      return `no contact: ${name} (ssh could not connect)`;
    case 'timeout':
      return `no answer: ${name} (nothing in ${detail}; it may be slow or not run the OMC remote runner)`;
    case 'not_allowed':
      return `not shown: ${name} (not allowed; run there: omc remote allow <grant> overview)`;
    case 'outdated':
      return `not shown: ${name} (its OMC is too old for this list)`;
    case 'not_a_runner':
      return `not shown: ${name} (does not run the OMC remote runner)`;
    case 'failed':
      return `failed: ${name} (${detail ?? 'no usable answer'})`;
  }
}

/**
 * The machines as text: the computers without an overview first, one line each; then the overview of each computer
 * that has one, under its name. With no other computer registered, the text says how to add one.
 */
export function renderMachinesText(machines: MachineOverview[]): string {
  const lines: string[] = [];
  for (const machine of machines) {
    if (machine.status !== 'ok') lines.push(missingLine(terminalText(machine.machine), machine.status, machine.detail));
  }
  for (const machine of machines) {
    if (machine.overview === null) continue;
    lines.push(`== ${terminalText(machine.machine)} ==`, renderOverviewText(machine.overview));
  }
  if (machines.length === 1) {
    lines.push('No other computers are registered: add one with omc ssh add <name> <host>.');
  }
  return lines.join('\n');
}
