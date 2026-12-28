/**
 * `omc deck status --json` and `omc deck reply <session> --id <id> --key <key>`: the Stream Deck side of the pending-action
 * entries that the hooks write (scripts/lib/deck-events.mjs). Scope and the reply checks: docs/STREAMDECK.md.
 */

import { existsSync, readdirSync } from 'node:fs';
import {
  answerDeckEntry,
  claimDeckEntry,
  clearDeckEntry,
  consumeDeckEntry,
  deckEnabled,
  deckEntryPath,
  deckMatchText,
  isDeckEntry,
  readDeckEntry,
  releaseDeckEntry,
  type DeckEntry,
  type DeckKind,
} from '../../../scripts/lib/deck-events.mjs';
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
// A permission prompt sits at the bottom of the screen: the tool name is searched in this many non-empty lines.
const SCREEN_TAIL_LINES = 12;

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
  // A session added with register_session has no gates: the coordinator lists no request or question for it, so the reply goes to the cmux surface.
  if (!registry.some((row) => row.sessionId === entry.session_id && !row.registered)) return null;
  if (entry.kind === 'question') return 'submit_answer';
  if (entry.kind === 'permission') return 'decide_permission';
  return null;
}

/** Every pending action on disk, oldest first. Nothing is listed while deck.enabled is off. */
export function deckStatus(): DeckStatusRow[] {
  if (!deckEnabled()) return [];
  const dir = getGlobalOmcStatePath('deck');
  if (!existsSync(dir)) return [];
  const registry = safeRegistry();
  const rows: DeckStatusRow[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue;
    const sessionId = name.slice(0, -'.json'.length);
    const entry = readDeckEntry(sessionId);
    // A file that is not an entry is skipped and kept: it may come from another version.
    if (!isDeckEntry(entry)) continue;
    // The host process is gone, so nothing can answer this action: the entry is removed.
    if (!processAlive(entry.host_pid)) {
      clearDeckEntry(sessionId);
      continue;
    }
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

/**
 * What the host shows for the session, from its row of `claude agents --json` (agent view: "Read session state").
 * An interactive session has `status`. `waiting` names what it waits for in `waitingFor`: `permission prompt` for a
 * permission, `input needed` for a question. `busy` and `idle` mean it waits for nothing. A session with no `status` has
 * no live process: its waiting value is not verified here, so it does not match.
 * - 'match': the host waits for this kind of action.
 * - 'stale': the host is busy or idle and waits for nothing: the entry is removed.
 * - 'mismatch': the host waits for another kind, shows a value this command does not know, or has no `status`: the entry
 *   stays and the reply is refused.
 */
type HostState = 'match' | 'stale' | 'mismatch';

const WAITING_FOR: Partial<Record<DeckKind, string>> = { permission: 'permission prompt', question: 'input needed' };

function hostStateFor(agent: HostAgent | undefined, kind: DeckKind): HostState {
  if (!agent) return 'stale';
  if (agent.status === 'waiting') {
    const expected = WAITING_FOR[kind];
    return expected !== undefined && agent.waitingFor === expected ? 'match' : 'mismatch';
  }
  if (agent.status === 'idle') return kind === 'idle' ? 'match' : 'stale';
  if (agent.status === 'busy') return 'stale';
  return 'mismatch';
}

/**
 * The surface shows this session's action. An idle prompt is recognised by paneLooksReady. A question's stored first line is
 * already masked by the same whitespace-equivalent stored-literal rule as the screen, so only its whitespace is normalised
 * before the masked screen is searched for it: masking it again would let a credential field rule replace an existing
 * [REDACTED] token with ***. A permission is its tool name, searched in the last lines of the screen only; stored-literal
 * masking is skipped there so the tool-name anchor stays intact.
 */
function screenShowsAction(entry: DeckEntry, screen: string): boolean {
  if (entry.kind === 'idle') return paneLooksReady(screen, 'claude');
  if (entry.kind === 'question') {
    const first = entry.question?.split('\n').find((line) => line.trim() !== '');
    if (!first) return false;
    return deckMatchText(screen).includes(first.replace(/\s+/g, ' ').trim());
  }
  const tool = entry.tool_name;
  if (!tool) return false;
  const tail = screen.split('\n').filter((line) => line.trim() !== '').slice(-SCREEN_TAIL_LINES);
  const normalizedTool = deckMatchText(tool, { literals: false });
  return tail.some((line) => deckMatchText(line, { literals: false }).includes(normalizedTool));
}

function isMissingCmux(error: unknown): boolean {
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
  return (error as { code?: unknown } | null)?.code === 'ENOENT' || cause?.code === 'ENOENT';
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface ReplyOutcome {
  result: DeckReplyResult;
  /** 'remove': the entry is answered or stale and goes. 'answered': a question got its key and stays, marked. 'keep': it goes back to its file. */
  finish: 'keep' | 'remove' | 'answered';
}

/** The five checks and the send, for an entry this reply has claimed. */
async function checkAndSend(
  session: string,
  entry: DeckEntry,
  options: { id: string; key: string },
  env: NodeJS.ProcessEnv,
): Promise<ReplyOutcome> {
  const kept = (message: string): ReplyOutcome => ({ result: { exitCode: EXIT_REFUSED, message }, finish: 'keep' });

  // 1. The id names the action the operator saw.
  if (entry.id !== options.id) return kept(`the pending action of ${session} has another id; read deck status again`);

  // 2. The entry names the cmux surface and its workspace.
  const surface = entry.cmux?.CMUX_SURFACE_ID ?? '';
  const workspace = entry.cmux?.CMUX_WORKSPACE_ID ?? '';
  if (!surface) return kept('the entry has no CMUX_SURFACE_ID: the session is not in cmux');
  if (!workspace) return kept('the entry has no CMUX_WORKSPACE_ID');

  // 3. The host process that owns the session is alive.
  if (!processAlive(entry.host_pid)) return kept(`the host process ${entry.host_pid} of session ${session} is not running`);

  // 4. The host lists the session as waiting for this kind of action.
  const agents = readAgents(env);
  if (agents === null) return kept('claude agents --json could not be read: nothing was sent');
  const agent = agents.find((row) => row.sessionId === session || row.id === session);
  const hostState = hostStateFor(agent, entry.kind);
  if (hostState === 'stale') {
    return {
      result: { exitCode: EXIT_REFUSED, message: `the host does not show session ${session} waiting for ${entry.kind}: the entry was removed` },
      finish: 'remove',
    };
  }
  if (hostState === 'mismatch') {
    return kept(`the host of session ${session} waits for something other than ${entry.kind}: nothing was sent`);
  }

  // A question that already got its key waits for the host to move on: a second key would answer the next question.
  if (entry.answered_at) return kept(`a key was already sent for the question of session ${session}: nothing was sent`);

  // 5. The screen of the surface shows this session's action.
  let screen: string;
  try {
    screen = await cmuxCaptureSurface(surface, workspace);
  } catch (error) {
    if (isMissingCmux(error)) return { result: { exitCode: EXIT_ERROR, message: 'cmux is not in PATH' }, finish: 'keep' };
    return { result: { exitCode: EXIT_ERROR, message: `cmux read-screen failed: ${errorText(error)}` }, finish: 'keep' };
  }
  if (!screenShowsAction(entry, screen)) return kept('the surface does not show this pending action: nothing was sent');

  // An entry written at the session's path while the screen was read is a newer action the operator has not seen: no key is sent.
  const entryPath = deckEntryPath(session);
  if (entryPath !== null && existsSync(entryPath)) {
    return kept(`a newer pending action of session ${session} appeared while the screen was read: nothing was sent`);
  }

  try {
    await cmuxSendSurfaceKey(surface, options.key, workspace);
  } catch (error) {
    if (isMissingCmux(error)) return { result: { exitCode: EXIT_ERROR, message: 'cmux is not in PATH' }, finish: 'keep' };
    return { result: { exitCode: EXIT_ERROR, message: `cmux send-key failed: ${errorText(error)}` }, finish: 'keep' };
  }
  return {
    result: { exitCode: 0, message: `sent ${options.key} to session ${session}` },
    finish: entry.kind === 'question' ? 'answered' : 'remove',
  };
}

/**
 * Sends one key to the cmux surface of a pending action, after five checks. Every refusal is exit code 2 and sends no key.
 * A refusal at check 4 for a stale entry removes the entry. A successful send removes the entry it answered, except a
 * question, which is marked answered. A coordinator session is refused before the checks. A missing
 * cmux binary is exit code 1. The entry is claimed before the checks, so a reply that runs at the same time finds no entry
 * and sends nothing; every other outcome returns the entry to its file.
 */
export async function deckReply(
  session: string,
  options: { id: string; key: string },
  env: NodeJS.ProcessEnv = process.env,
): Promise<DeckReplyResult> {
  if (!deckEnabled()) return { exitCode: EXIT_REFUSED, message: 'deck.enabled is off in .omc-config.json: nothing was sent' };
  if (!DECK_KEYS.has(options.key)) {
    return { exitCode: EXIT_REFUSED, message: `unknown key "${options.key}": use 1, 2, 3, 4, enter, esc or shift+tab` };
  }

  const claim = claimDeckEntry(session);
  if (!claim) {
    return {
      exitCode: EXIT_REFUSED,
      message: `no pending action for session ${session}, or another reply is answering it: nothing was sent`,
    };
  }
  if (!isDeckEntry(claim.entry)) {
    releaseDeckEntry(claim);
    return { exitCode: EXIT_REFUSED, message: `no pending action for session ${session}` };
  }

  const coordinator = coordinatorActionFor(claim.entry, safeRegistry());
  if (coordinator !== null) {
    releaseDeckEntry(claim);
    return {
      exitCode: EXIT_REFUSED,
      message: `session ${session} is a coordinator session: answer it with ${coordinator} of the coordinator, not omc deck reply: nothing was sent`,
    };
  }

  const outcome = await checkAndSend(session, claim.entry, options, env);
  if (outcome.finish === 'remove') consumeDeckEntry(claim);
  else if (outcome.finish === 'answered') answerDeckEntry(claim);
  else releaseDeckEntry(claim);
  return outcome.result;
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
