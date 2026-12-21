import { spawn } from "node:child_process";
import { statSync } from "node:fs";
// @ts-expect-error the finalize core is a standalone hook-safe JavaScript module
import { readProjectFinalizeSection } from "../../../scripts/lib/finalize-config.mjs";
import { analyzePaneContent, capturePaneContent, isPaneAlive } from "../../features/rate-limit-wait/tmux-detector.js";
import { getOmcRoot } from "../../lib/worktree-paths.js";
import { runOperate, type FinalizeConfig } from "../../operate/loop.js";
import { findSessionForPane, sessionMarkerForPane, startClaudeSession } from "../../operate/session-link.js";
import {
  createOperateState,
  listOperateStates,
  OPERATE_DEFAULTS,
  readOperateState,
  resumeOperateState,
  saveOperateState,
  TERMINAL_STATUSES,
  type OperateState,
} from "../../operate/state.js";
import { classifyPane, observePane } from "../../team/pane-readiness.js";

type Out = (line: string) => void;

function transcriptAgeSec(transcriptPath: string | null): number | null {
  if (!transcriptPath) return null;
  try {
    return Math.round((Date.now() - statSync(transcriptPath).mtimeMs) / 1000);
  } catch {
    return null;
  }
}

export interface OperateObserveOptions {
  cwd: string;
  pane: string;
  json?: boolean;
  out?: Out;
}

/**
 * `omc operate observe` — prints what the pane shows and which session runs in it. Sends nothing to the pane.
 * Exit code 0 when the pane is linked to a session, 1 when it is blocked.
 */
export function operateObserve({ cwd, pane, json = false, out = console.log }: OperateObserveOptions): number {
  const marker = sessionMarkerForPane(getOmcRoot(cwd), pane);
  const content = capturePaneContent(pane, 40);
  const observed = {
    pane,
    status: marker ? "observed" : "blocked",
    ...(marker ? {} : { reason: `no session start marker names pane ${pane}` }),
    paneAlive: isPaneAlive(pane),
    paneState: classifyPane(observePane(content, "claude")).kind,
    analysis: analyzePaneContent(content),
    sessionId: marker?.sessionId ?? null,
    transcriptPath: marker?.transcriptPath ?? null,
    transcriptAgeSec: transcriptAgeSec(marker?.transcriptPath ?? null),
  };
  if (json) {
    out(JSON.stringify(observed));
  } else {
    const session = observed.sessionId ? `session ${observed.sessionId}` : observed.reason;
    out(`${pane}: ${observed.status} (${session}); pane ${observed.paneAlive ? "alive" : "dead"}, state ${observed.paneState}`);
  }
  return marker ? 0 : 1;
}

function exitCodeFor(state: OperateState): number {
  return state.status === "complete" || state.status === "completed_unverified" ? 0 : 1;
}

function finalizeConfigOf(cwd: string): FinalizeConfig | null {
  return readProjectFinalizeSection(cwd) as FinalizeConfig | null;
}

function describe(state: OperateState): string {
  return `operate ${state.id}: ${state.status}${state.reason ? ` - ${state.reason}` : ""}`;
}

export interface OperateStartOptions {
  cwd: string;
  goal: string;
  /** A running session's pane (path A). Without it, claude starts in a new pane (path B). */
  pane?: string;
  maxIterations: number;
  noFinalize: boolean;
  restart: boolean;
  detach: boolean;
  out?: Out;
}

/**
 * `omc operate start` — links a session, sends the goal and drives the session until the finalize gate passes, the
 * budget is spent, or the owner is needed. Returns 0 only for complete or completed_unverified.
 */
export async function operateStart(options: OperateStartOptions): Promise<number> {
  const out = options.out ?? console.log;
  const goal = options.goal.trim();
  if (goal === "") {
    out("omc operate start: --goal must say what to achieve.");
    return 1;
  }
  if (!Number.isInteger(options.maxIterations) || options.maxIterations < 1) {
    out("omc operate start: --max-iterations must be a positive whole number.");
    return 1;
  }
  const finalizeConfig = finalizeConfigOf(options.cwd);
  if (finalizeConfig === null && !options.noFinalize) {
    out("omc operate start: the project has no finalize section. Run `omc finalize init` first, or pass --no-finalize (a completed session then ends as completed_unverified, never COMPLETE).");
    return 1;
  }

  const omcRoot = getOmcRoot(options.cwd);
  const base = {
    goal,
    maxIterations: options.maxIterations,
    maxRepairsPerClass: OPERATE_DEFAULTS.maxRepairsPerClass,
    maxRepairs: OPERATE_DEFAULTS.maxRepairs,
    noFinalize: options.noFinalize,
    restart: options.restart,
  };
  const linked = options.pane !== undefined
    ? findSessionForPane(omcRoot, options.pane)
    : await startClaudeSession({ cwd: options.cwd, omcRoot });

  if (!linked.ok) {
    const state = createOperateState({
      ...base,
      paneId: options.pane ?? "",
      panePid: "",
      sessionId: "",
      transcriptPath: null,
    });
    state.status = "blocked";
    state.reason = linked.reason;
    saveOperateState(omcRoot, state);
    out(describe(state));
    return 1;
  }

  const state = createOperateState({
    ...base,
    paneId: linked.link.paneId,
    panePid: linked.link.panePid,
    sessionId: linked.link.sessionId,
    transcriptPath: linked.link.transcriptPath,
  });
  saveOperateState(omcRoot, state);

  if (options.detach) {
    const child = spawn(process.execPath, [process.argv[1], "operate", "resume", state.id], {
      cwd: options.cwd,
      detached: true,
      stdio: "ignore",
    });
    child.unref();
    out(`operate ${state.id}: started detached in pane ${state.paneId}; follow it with omc operate status ${state.id}`);
    return 0;
  }

  const done = await runOperate(state, { cwd: options.cwd, omcRoot, finalizeConfig });
  out(describe(done));
  return exitCodeFor(done);
}

export interface OperateResumeOptions {
  cwd: string;
  id: string;
  out?: Out;
}

/** `omc operate resume <id>` — continues a run that stopped in a state that can be resumed. */
export async function operateResume({ cwd, id, out = console.log }: OperateResumeOptions): Promise<number> {
  const omcRoot = getOmcRoot(cwd);
  const state = readOperateState(omcRoot, id);
  if (!state) {
    out(`omc operate resume: no run with id ${id}.`);
    return 1;
  }
  if ((TERMINAL_STATUSES as readonly string[]).includes(state.status)) {
    out(describe(state));
    return exitCodeFor(state);
  }
  resumeOperateState(omcRoot, state);
  const done = await runOperate(state, { cwd, omcRoot, finalizeConfig: finalizeConfigOf(cwd) });
  out(describe(done));
  return exitCodeFor(done);
}

function summaryOf(state: OperateState): Record<string, unknown> {
  return {
    id: state.id,
    status: state.status,
    reason: state.reason,
    iteration: state.iteration,
    maxIterations: state.maxIterations,
    repairs: state.repairs,
    lastClass: state.lastClass,
    lastSend: state.lastSend,
    sessionId: state.sessionId,
    paneId: state.paneId,
    resumedBy: state.resumedBy,
    updatedAt: state.updatedAt,
  };
}

export interface OperateStatusOptions {
  cwd: string;
  id?: string;
  json?: boolean;
  out?: Out;
}

/** `omc operate status [id]` — one run, or every saved run when no id is given. */
export function operateStatus({ cwd, id, json = false, out = console.log }: OperateStatusOptions): number {
  const omcRoot = getOmcRoot(cwd);
  if (id !== undefined) {
    const state = readOperateState(omcRoot, id);
    if (!state) {
      out(`omc operate status: no run with id ${id}.`);
      return 1;
    }
    if (json) {
      out(JSON.stringify(summaryOf(state)));
    } else {
      out(describe(state));
      out(`  iteration ${state.iteration} of ${state.maxIterations}; repairs ${state.repairs.total}; last class ${state.lastClass ?? "none"}; session ${state.sessionId}`);
    }
    return 0;
  }
  const states = listOperateStates(omcRoot);
  if (json) {
    out(JSON.stringify(states.map(summaryOf)));
  } else if (states.length === 0) {
    out("No operate runs.");
  } else {
    for (const state of states) out(describe(state));
  }
  return 0;
}

export interface OperateStopOptions {
  cwd: string;
  id: string;
  out?: Out;
}

/** `omc operate stop <id>` — asks the running loop to end at its next observation. */
export function operateStop({ cwd, id, out = console.log }: OperateStopOptions): number {
  const omcRoot = getOmcRoot(cwd);
  const state = readOperateState(omcRoot, id);
  if (!state) {
    out(`omc operate stop: no run with id ${id}.`);
    return 1;
  }
  state.stopRequested = true;
  saveOperateState(omcRoot, state);
  out(`operate ${id}: stop requested; the loop ends at its next observation.`);
  return 0;
}
