/**
 * Teams that a restart interrupted, and the settling of their leader's pane after the leader is resumed. A team is listed only when it
 * is active and its recorded host is this machine in an earlier boot. Its files are read here; nothing is written, and no pane key is
 * sent except the one that answers the resume offer.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmuxExec } from '../../cli/tmux-utils.js';
import { bootTimeNow, globalStateRoot, readRecoverRecord, recoverIndexPath } from '../../../scripts/lib/session-recover.mjs';
import { WORKER_NAME_SAFE_PATTERN } from '../../team/contracts.js';
import { hostBootNow, isTeamFromEarlierBoot } from '../../team/host-boot.js';
import {
  claudeResumeChoiceFocus,
  detectClaudeStartupDialog,
  detectPaneTrustPromptKind,
  paneHasActiveTask,
  paneLooksReady,
} from '../../team/pane-readiness.js';
import type { TeamConfig, TeamHostBoot, WorkerInfo } from '../../team/types.js';
import { validateTeamName } from '../../team/team-name.js';
import { locateTranscript } from '../../team/worker-conversation.js';

/** A team whose newest file is older than this, counted back from the boot, is reported and not resumed. */
const TOO_OLD_SECONDS = 24 * 60 * 60;
const SETTLE_POLL_MS = 500;
const SETTLE_TIMEOUT_MS = 60_000;
/** After Enter answers the resume offer, the offer may stay drawn this long before the leader counts as waiting for an answer. */
const RESUME_WINDOW_MS = 5_000;
const PANE_NOT_FOUND = /can't find (pane|window|session)|no such pane|pane not found|unknown pane/;

export interface InterruptedTeam {
  name: string;
  projectRoot: string;
  omcRoot: string;
  /** Where the team's leader ran: its leader_cwd, else the project root. */
  cwd: string;
  config: TeamConfig;
  /** Newest modification time of the team's files in ms since the epoch; 0 when none is readable. */
  lastActivityMs: number;
  /** The newest file is more than a day older than the boot. The team is reported and not resumed. */
  tooOld: boolean;
}

export interface InterruptedTeamScan {
  teams: InterruptedTeam[];
  /** Files that could not be read or parsed, each with its error. A broken team file leaves the other teams in the scan. */
  unreadable: string[];
}

export interface InterruptedTeamOptions {
  globalRoot?: string;
  /** Seconds since the epoch at which this boot began. Defaults to the machine's. */
  bootTime?: number;
  /** The host this process runs on. Defaults to the machine's. */
  hostBoot?: TeamHostBoot;
}

type JsonObject = Record<string, unknown>;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function objectOf(text: string): JsonObject | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return isJsonObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function readJsonObject(path: string): JsonObject {
  const value = objectOf(readFileSync(path, 'utf8'));
  if (value === undefined) throw new Error('not a JSON object');
  return value;
}

function readTeamConfig(path: string): TeamConfig {
  const value = readJsonObject(path);
  if (!Array.isArray(value.workers)) throw new Error('workers is not a list');
  return value as unknown as TeamConfig;
}

function isTeamName(name: string): boolean {
  try {
    validateTeamName(name);
    return true;
  } catch {
    return false;
  }
}

/** The project and state root of each row of the recovery index, one per state root. Rows that do not read are noted. */
function indexedRoots(globalRoot: string, unreadable: string[]): Array<{ projectRoot: string; omcRoot: string }> {
  const path = recoverIndexPath(globalRoot);
  if (!existsSync(path)) return [];
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    unreadable.push(`${path}: ${errorText(error)}`);
    return [];
  }
  const roots = new Map<string, { projectRoot: string; omcRoot: string }>();
  text.split('\n').forEach((line, index) => {
    if (line.trim() === '') return;
    const row = objectOf(line);
    const projectRoot = row?.projectRoot;
    const omcRoot = row?.omcRoot;
    if (typeof projectRoot !== 'string' || typeof omcRoot !== 'string') {
      unreadable.push(`${path}: line ${index + 1} is not a project row`);
      return;
    }
    if (!roots.has(omcRoot)) roots.set(omcRoot, { projectRoot, omcRoot });
  });
  return [...roots.values()];
}

/** Modification time in ms since the epoch; 0 for a file that is missing or cannot be read, which is no sign of activity. */
function mtimeOf(path: string | undefined): number {
  if (path === undefined) return 0;
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

function leaderTranscript(omcRoot: string, sessionId: string | undefined): string | undefined {
  if (sessionId === undefined) return undefined;
  const path = readRecoverRecord(omcRoot, sessionId)?.transcript_path;
  return typeof path === 'string' ? path : undefined;
}

/** The transcript of a worker's conversation, from its provider-session.json; undefined when there is none. */
function workerTranscript(workerDir: string, worker: WorkerInfo, unreadable: string[]): string | undefined {
  const path = join(workerDir, 'provider-session.json');
  if (!existsSync(path)) return undefined;
  let record: JsonObject;
  try {
    record = readJsonObject(path);
  } catch (error) {
    unreadable.push(`${path}: ${errorText(error)}`);
    return undefined;
  }
  const { provider, session_id: sessionId, transcript_path: transcriptPath } = record;
  if ((provider !== 'claude' && provider !== 'codex') || typeof sessionId !== 'string') return undefined;
  return (
    locateTranscript(worker, {
      provider,
      session_id: sessionId,
      transcript_path: typeof transcriptPath === 'string' ? transcriptPath : null,
    }) ?? undefined
  );
}

/** The newest modification time of the team's files: its config, its leader's transcript, and each worker's transcript, status and heartbeat. */
function newestActivity(omcRoot: string, teamRoot: string, config: TeamConfig, unreadable: string[]): number {
  const times = [
    mtimeOf(join(teamRoot, 'config.json')),
    mtimeOf(leaderTranscript(omcRoot, config.leader_session_id)),
  ];
  for (const worker of config.workers) {
    if (!WORKER_NAME_SAFE_PATTERN.test(worker.name)) continue;
    const workerDir = join(teamRoot, 'workers', worker.name);
    times.push(
      mtimeOf(join(workerDir, 'status.json')),
      mtimeOf(join(workerDir, 'heartbeat.json')),
      mtimeOf(workerTranscript(workerDir, worker, unreadable)),
    );
  }
  return Math.max(0, ...times);
}

function interruptedTeamAt(args: {
  name: string;
  projectRoot: string;
  omcRoot: string;
  host: TeamHostBoot;
  bootTime: number;
  unreadable: string[];
}): InterruptedTeam | undefined {
  const { name, projectRoot, omcRoot, host, bootTime, unreadable } = args;
  const teamRoot = join(omcRoot, 'state', 'team', name);
  const configPath = join(teamRoot, 'config.json');
  if (!existsSync(configPath)) return undefined;
  const config = readTeamConfig(configPath);
  if (config.lifecycle_state !== 'active' || !isTeamFromEarlierBoot(config, host)) return undefined;
  const lastActivityMs = newestActivity(omcRoot, teamRoot, config, unreadable);
  return {
    name,
    projectRoot,
    omcRoot,
    cwd: typeof config.leader_cwd === 'string' ? config.leader_cwd : projectRoot,
    config,
    lastActivityMs,
    tooOld: lastActivityMs < (bootTime - TOO_OLD_SECONDS) * 1000,
  };
}

/**
 * The active teams of this machine that an earlier boot of it interrupted, across the project roots of the recovery index. A team
 * whose files cannot be read is noted in `unreadable` and does not stop the scan.
 */
export function scanInterruptedTeams(options: InterruptedTeamOptions = {}): InterruptedTeamScan {
  const bootTime = options.bootTime ?? bootTimeNow();
  const host = options.hostBoot ?? hostBootNow();
  const unreadable: string[] = [];
  const teams: InterruptedTeam[] = [];
  for (const { projectRoot, omcRoot } of indexedRoots(options.globalRoot ?? globalStateRoot(), unreadable)) {
    const teamsDir = join(omcRoot, 'state', 'team');
    if (!existsSync(teamsDir)) continue;
    let names: string[];
    try {
      names = readdirSync(teamsDir);
    } catch (error) {
      unreadable.push(`${teamsDir}: ${errorText(error)}`);
      continue;
    }
    for (const name of names) {
      if (!isTeamName(name)) continue;
      try {
        const team = interruptedTeamAt({ name, projectRoot, omcRoot, host, bootTime, unreadable });
        if (team) teams.push(team);
      } catch (error) {
        unreadable.push(`${join(teamsDir, name, 'config.json')}: ${errorText(error)}`);
      }
    }
  }
  return { teams, unreadable };
}

/** What the leader's pane shows once its resume is settled: ready, waiting for an answer, gone, or unknown. */
export type LeaderResumeState = 'ready' | 'waiting' | 'gone' | 'unknown';

/** The pane reads, key presses and clock of a settle. Tests inject them; the defaults are tmux and the system clock. */
export interface LeaderPaneIo {
  capture(paneId: string): string;
  enter(paneId: string): void;
  now(): number;
  sleep(ms: number): Promise<void>;
}

export const leaderPaneIo: LeaderPaneIo = {
  capture: (paneId) => tmuxExec(['capture-pane', '-p', '-t', paneId], { stripTmux: true }),
  enter: (paneId) => {
    tmuxExec(['send-keys', '-t', paneId, 'Enter'], { stripTmux: true });
  },
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** The pane is gone when tmux cannot find it. Any other failure is a read that did not work. */
function paneGone(error: unknown): boolean {
  const parts = error instanceof Error ? [error.message] : [];
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  if (typeof stderr === 'string') parts.push(stderr);
  return PANE_NOT_FOUND.test(parts.join('\n').toLowerCase());
}

/** The conversation is up: no startup dialog or trust prompt is drawn, and the pane is ready for input or busy with a turn. */
function conversationUp(captured: string): boolean {
  return (
    detectClaudeStartupDialog(captured, { resumeChoice: true }) === null &&
    detectPaneTrustPromptKind(captured, 'claude') === null &&
    (paneLooksReady(captured, 'claude') || paneHasActiveTask(captured, 'claude'))
  );
}

/**
 * Reads the leader's pane after its conversation was resumed, until the conversation is up, waits for an answer, or the pane is
 * gone. A focused "Resume" offer gets one Enter; any other option gets no key. Gives up as unknown after 60 s.
 */
export async function settleLeaderResume(paneId: string, io: LeaderPaneIo = leaderPaneIo): Promise<LeaderResumeState> {
  const deadline = io.now() + SETTLE_TIMEOUT_MS;
  let enteredAt: number | null = null;
  while (io.now() < deadline) {
    let captured: string;
    try {
      captured = io.capture(paneId);
    } catch (error) {
      return paneGone(error) ? 'gone' : 'unknown';
    }
    const focus = claudeResumeChoiceFocus(captured);
    if (focus === 'other') return 'waiting';
    if (focus === 'resume') {
      if (enteredAt === null) {
        try {
          io.enter(paneId);
        } catch (error) {
          return paneGone(error) ? 'gone' : 'unknown';
        }
        enteredAt = io.now();
      } else if (io.now() - enteredAt >= RESUME_WINDOW_MS) {
        return 'waiting';
      }
    } else if (conversationUp(captured)) {
      return 'ready';
    }
    await io.sleep(SETTLE_POLL_MS);
  }
  return 'unknown';
}
