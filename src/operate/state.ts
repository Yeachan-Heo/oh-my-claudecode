/**
 * State of one `omc operate` run, kept at `<omcRoot>/state/operate/<id>.json`. The loop writes it after every
 * observation, so a run that stops can be resumed with the same id and a stop request reaches a running loop.
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PaneClass } from './classify.js';
import type { PaneSendOutcome } from '../features/rate-limit-wait/tmux-detector.js';

export const OPERATE_DEFAULTS = {
  maxIterations: 10,
  maxRepairsPerClass: 3,
  maxRepairs: 8,
} as const;

export type OperateStatus =
  | 'running'
  | 'complete'
  | 'completed_unverified'
  | 'budget_exhausted'
  | 'blocked'
  | 'awaiting_input'
  | 'owner_confirmation_required'
  | 'pane_dead'
  | 'window_closed'
  | 'stopped';

/** Statuses after which a run does not continue. Every other status can be resumed. */
export const TERMINAL_STATUSES: readonly OperateStatus[] = ['complete', 'completed_unverified', 'budget_exhausted', 'pane_dead'];

export interface OperateState {
  id: string;
  goal: string;
  status: OperateStatus;
  reason: string | null;
  paneId: string;
  panePid: string;
  sessionId: string;
  transcriptPath: string | null;
  promptSent: boolean;
  iteration: number;
  maxIterations: number;
  maxRepairsPerClass: number;
  maxRepairs: number;
  repairs: { total: number; byClass: Partial<Record<PaneClass, number>> };
  lastClass: PaneClass | null;
  lastSend: PaneSendOutcome | null;
  resumedBy: 'daemon' | 'operate' | null;
  noFinalize: boolean;
  restart: boolean;
  stopRequested: boolean;
  /** When the pane content and the transcript last changed, as the loop saw them (ms since epoch). */
  watch: { contentHash: string | null; contentSince: number; transcriptKey: string | null; transcriptSince: number };
  createdAt: string;
  updatedAt: string;
}

export interface NewOperateState {
  goal: string;
  paneId: string;
  panePid: string;
  sessionId: string;
  transcriptPath: string | null;
  maxIterations: number;
  maxRepairsPerClass: number;
  maxRepairs: number;
  noFinalize: boolean;
  restart: boolean;
}

const OPERATE_ID_PATTERN = /^[a-f0-9]{8}$/;

export function newOperateId(): string {
  return randomBytes(4).toString('hex');
}

export function createOperateState(init: NewOperateState, id: string = newOperateId()): OperateState {
  if (!OPERATE_ID_PATTERN.test(id)) throw new Error(`invalid operate id: ${id}`);
  const now = new Date().toISOString();
  return {
    id,
    goal: init.goal,
    status: 'running',
    reason: null,
    paneId: init.paneId,
    panePid: init.panePid,
    sessionId: init.sessionId,
    transcriptPath: init.transcriptPath,
    promptSent: false,
    iteration: 0,
    maxIterations: init.maxIterations,
    maxRepairsPerClass: init.maxRepairsPerClass,
    maxRepairs: init.maxRepairs,
    repairs: { total: 0, byClass: {} },
    lastClass: null,
    lastSend: null,
    resumedBy: null,
    noFinalize: init.noFinalize,
    restart: init.restart,
    stopRequested: false,
    watch: { contentHash: null, contentSince: 0, transcriptKey: null, transcriptSince: 0 },
    createdAt: now,
    updatedAt: now,
  };
}

export function operateStateDir(omcRoot: string): string {
  return join(omcRoot, 'state', 'operate');
}

export function readOperateState(omcRoot: string, id: string): OperateState | null {
  if (!OPERATE_ID_PATTERN.test(id)) return null;
  try {
    return JSON.parse(readFileSync(join(operateStateDir(omcRoot), `${id}.json`), 'utf-8')) as OperateState;
  } catch {
    return null;
  }
}

/** Writes the state through a temporary file, so a reader never sees half of it. */
function writeOperateState(omcRoot: string, state: OperateState): void {
  if (!OPERATE_ID_PATTERN.test(state.id)) throw new Error(`invalid operate id: ${state.id}`);
  const dir = operateStateDir(omcRoot);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${state.id}.json`);
  state.updatedAt = new Date().toISOString();
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, file);
}

/**
 * Saves the state a loop holds. A stop request already on disk is kept: the loop that writes its own copy must not
 * undo `omc operate stop`. Only a resume clears the request, through writeOperateState.
 */
export function saveOperateState(omcRoot: string, state: OperateState): void {
  if (readOperateState(omcRoot, state.id)?.stopRequested) state.stopRequested = true;
  writeOperateState(omcRoot, state);
}

/**
 * Stores a state for a new observation window: the stop request is cleared and the window counts from zero again, so a
 * run that closed its window gets a full window. Repairs and their budgets carry over. For `omc operate resume`.
 */
export function resumeOperateState(omcRoot: string, state: OperateState): void {
  state.stopRequested = false;
  state.iteration = 0;
  writeOperateState(omcRoot, state);
}

/** Every saved run, the most recently updated first. */
export function listOperateStates(omcRoot: string): OperateState[] {
  let names: string[];
  try {
    names = readdirSync(operateStateDir(omcRoot));
  } catch {
    return [];
  }
  const states: OperateState[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const state = readOperateState(omcRoot, name.slice(0, -'.json'.length));
    if (state) states.push(state);
  }
  return states.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
