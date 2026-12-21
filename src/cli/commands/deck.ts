/**
 * `omc deck status --json` and `omc deck reply <session> --id <id> --key <key>`: the Stream Deck side of the pending-action
 * entries that the hooks write (scripts/lib/deck-events.mjs). Scope and the reply checks: docs/STREAMDECK.md.
 */

import { existsSync, readdirSync } from 'node:fs';
import { clearDeckEntry, readDeckEntry, type DeckEntry, type DeckKind } from '../../../scripts/lib/deck-events.mjs';
import { readRegistry, type RegistryEntry } from '../../coordinator/registry.js';
import { readHostAgents, type HostAgent } from '../../coordinator/agents.js';
import { cmuxCaptureSurface, cmuxSendSurfaceKey } from '../../team/cmux.js';
import { paneLooksReady } from '../../team/pane-readiness.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';

export const DECK_HELP = `Usage: omc deck <status|reply>
  omc deck status --json
  omc deck reply <session> --id <id> --key <1-4|enter|esc|shift+tab>
Needs deck.enabled in .omc-config.json. See docs/STREAMDECK.md.`;

const DECK_KEYS = new Set(['1', '2', '3', '4', 'enter', 'esc', 'shift+tab']);
const EXIT_ERROR = 1;
const EXIT_REFUSED = 2;
const SCREEN_NEEDLE_CHARS = 40;

export type CoordinatorAction = 'submit_answer' | 'decide_permission';

export interface DeckStatusRow {
  session: string;
  id: string;
  kind: DeckKind;
  tool_name: string | null;
  question: string | null;
  created_at: string;
  /** False for a session with no cmux surface: the reply path cannot reach it. */
  reachable: boolean;
  /** The coordinator tool that answers this action, for a session in the coordinator registry. */
  coordinator: CoordinatorAction | null;
}

export interface DeckReplyResult {
  exitCode: number;
  message: string;
}

function safeRegistry(): RegistryEntry[] {
  try {
    return readRegistry();
  } catch {
    return [];
  }
}

function coordinatorActionFor(entry: DeckEntry, registry: RegistryEntry[]): CoordinatorAction | null {
  if (!registry.some((row) => row.sessionId === entry.session_id)) return null;
  if (entry.kind === 'question') return 'submit_answer';
  if (entry.kind === 'permission') return 'decide_permission';
  return null;
}

/** Every pending action on disk, oldest first. */
export function deckStatus(): DeckStatusRow[] {
  const dir = getGlobalOmcStatePath('deck');
  if (!existsSync(dir)) return [];
  const registry = safeRegistry();
  const rows: DeckStatusRow[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const entry = readDeckEntry(name.slice(0, -'.json'.length));
    if (!entry) continue;
    rows.push({
      session: entry.session_id,
      id: entry.id,
      kind: entry.kind,
      tool_name: entry.tool_name,
      question: entry.question,
      created_at: entry.created_at,
      reachable: typeof entry.cmux?.CMUX_SURFACE_ID === 'string' && entry.cmux.CMUX_SURFACE_ID !== '',
      coordinator: coordinatorActionFor(entry, registry),
    });
  }
  return rows.sort((a, b) => a.created_at.localeCompare(b.created_at));
}

function processAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** The host's row of `claude agents --json`, or null when the list cannot be read. */
function readAgents(env: NodeJS.ProcessEnv): HostAgent[] | null {
  const starter = env.OMC_JEV_SESSION_STARTER?.trim() || 'claude';
  try {
    return readHostAgents(starter, env);
  } catch {
    return null;
  }
}

// The host shows a waiting row with a waitingFor text. Permission and question rows say so; an idle row has no waiting state.
function hostShowsWaiting(agent: HostAgent | undefined, kind: DeckKind): boolean {
  if (!agent) return false;
  const reason = typeof agent.waitingFor === 'string' ? agent.waitingFor : '';
  const waiting = agent.status === 'waiting' || agent.state === 'blocked';
  if (kind === 'permission') return waiting && /permission/i.test(reason);
  if (kind === 'question') return waiting && /question|input|answer/i.test(reason);
  return agent.status === 'idle' || (waiting && /input/i.test(reason));
}

// The surface shows this session's action: the idle prompt, or the tool name or the start of the question.
function screenShowsAction(entry: DeckEntry, screen: string): boolean {
  if (entry.kind === 'idle') return paneLooksReady(screen, 'claude');
  const needles = [entry.tool_name, entry.question?.slice(0, SCREEN_NEEDLE_CHARS)].filter((needle): needle is string => Boolean(needle));
  return needles.some((needle) => screen.includes(needle));
}

function isMissingCmux(error: unknown): boolean {
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
  return (error as { code?: unknown } | null)?.code === 'ENOENT' || cause?.code === 'ENOENT';
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Sends one key to the cmux surface of a pending action, after five checks. Every refusal is exit code 2 and sends no key.
 * A refusal at check 4 also removes the entry. A missing cmux binary is exit code 1.
 */
export async function deckReply(
  session: string,
  options: { id: string; key: string },
  env: NodeJS.ProcessEnv = process.env,
): Promise<DeckReplyResult> {
  const refuse = (message: string): DeckReplyResult => ({ exitCode: EXIT_REFUSED, message });
  if (!DECK_KEYS.has(options.key)) return refuse(`unknown key "${options.key}": use 1, 2, 3, 4, enter, esc or shift+tab`);

  const entry = readDeckEntry(session);
  if (!entry) return refuse(`no pending action for session ${session}`);

  // 1. The id names the action the operator saw.
  if (entry.id !== options.id) return refuse(`the pending action of ${session} has another id; read deck status again`);

  // 2. The entry names the cmux surface and its workspace.
  const surface = entry.cmux?.CMUX_SURFACE_ID ?? '';
  const workspace = entry.cmux?.CMUX_WORKSPACE_ID ?? '';
  if (!surface) return refuse('the entry has no CMUX_SURFACE_ID: the session is not in cmux');
  if (!workspace) return refuse('the entry has no CMUX_WORKSPACE_ID');

  // 3. The host process that owns the session is alive.
  if (!processAlive(entry.host_pid)) return refuse(`the host process ${entry.host_pid} of session ${session} is not running`);

  // 4. The host lists the session as waiting for this kind of action; otherwise the entry is stale and is removed.
  const agents = readAgents(env);
  if (agents === null) return refuse('claude agents --json could not be read: nothing was sent');
  const agent = agents.find((row) => row.sessionId === session || row.id === session);
  if (!hostShowsWaiting(agent, entry.kind)) {
    clearDeckEntry(session);
    return refuse(`the host does not show session ${session} waiting for ${entry.kind}: the entry was removed`);
  }

  // 5. The screen of the surface shows this session's action.
  let screen: string;
  try {
    screen = await cmuxCaptureSurface(surface, workspace);
  } catch (error) {
    if (isMissingCmux(error)) return { exitCode: EXIT_ERROR, message: 'cmux is not in PATH' };
    return { exitCode: EXIT_ERROR, message: `cmux read-screen failed: ${errorText(error)}` };
  }
  if (!screenShowsAction(entry, screen)) return refuse('the surface does not show this pending action: nothing was sent');

  try {
    await cmuxSendSurfaceKey(surface, options.key, workspace);
  } catch (error) {
    if (isMissingCmux(error)) return { exitCode: EXIT_ERROR, message: 'cmux is not in PATH' };
    return { exitCode: EXIT_ERROR, message: `cmux send-key failed: ${errorText(error)}` };
  }
  return { exitCode: 0, message: `sent ${options.key} to session ${session}` };
}

function parseReplyArgs(args: string[]): { session?: string; id?: string; key?: string } {
  const parsed: { session?: string; id?: string; key?: string } = {};
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--id') parsed.id = args[++index];
    else if (arg === '--key') parsed.key = args[++index];
    else if (!arg.startsWith('--') && parsed.session === undefined) parsed.session = arg;
  }
  return parsed;
}

/** `omc deck status|reply`. Returns the exit code. */
export async function deckCommand(subcommand: string | undefined, args: string[] = []): Promise<number> {
  if (subcommand === 'status') {
    const rows = deckStatus();
    if (args.includes('--json')) {
      console.log(JSON.stringify({ sessions: rows }, null, 2));
    } else {
      for (const row of rows) {
        console.log(`${row.session}\t${row.kind}\t${row.id}\t${row.reachable ? 'reachable' : 'unreachable'}`);
      }
    }
    return 0;
  }
  if (subcommand === 'reply') {
    const { session, id, key } = parseReplyArgs(args);
    if (!session || !id || !key) {
      console.error(DECK_HELP);
      return EXIT_REFUSED;
    }
    const result = await deckReply(session, { id, key });
    (result.exitCode === 0 ? console.log : console.error)(result.message);
    return result.exitCode;
  }
  console.error(DECK_HELP);
  return EXIT_REFUSED;
}
