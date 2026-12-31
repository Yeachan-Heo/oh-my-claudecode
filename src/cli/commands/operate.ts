import { spawn, type ChildProcess } from "node:child_process";
import { statSync } from "node:fs";
import { readProjectFinalizeSection } from "../../../scripts/lib/finalize-config.mjs";
import { analyzePaneContent, capturePaneContent, isPaneAlive } from "../../features/rate-limit-wait/tmux-detector.js";
import { getOmcRoot, resolveSessionStateAnchor } from "../../lib/worktree-paths.js";
import { runOperate, type FinalizeConfig } from "../../operate/loop.js";
import { callerTmuxSocket, findSessionForPane, sessionMarkerForPane, startClaudeSession, type LinkResult } from "../../operate/session-link.js";
import {
  createOperateState,
  listOperateStates,
  OPERATE_DEFAULTS,
  operateLoopLive,
  readOperateState,
  requestOperateStop,
  resumeOperateState,
  saveOperateState,
  TERMINAL_STATUSES,
  type OperateState,
} from "../../operate/state.js";
import { classifyPane, observePane } from "../../team/pane-readiness.js";

type Out = (line: string) => void;

/**
 * The state root of the project `cwd` belongs to: the root the SessionStart and SessionEnd hooks and `omc finalize` use, so a
 * command started in a subdirectory reads the same runs and markers as one started at the root. `cwd` itself is not changed.
 */
function omcRootOf(cwd: string): string {
  return getOmcRoot(resolveSessionStateAnchor(cwd));
}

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
  // A pane id names a pane only on its tmux server: the pane is read on the server of the caller.
  const socket = callerTmuxSocket();
  const marker = sessionMarkerForPane(omcRootOf(cwd), pane, socket);
  const content = capturePaneContent(pane, 40, socket);
  const observed = {
    pane,
    status: marker ? "observed" : "blocked",
    ...(marker ? {} : { reason: `no session start marker names pane ${pane}` }),
    paneAlive: isPaneAlive(pane, socket),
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

/** How long a detached start may take to fail: a child that exits inside this window never ran its loop. */
const DETACH_START_WINDOW_MS = 500;

/** The exit of a child that ends within `windowMs`, or null when it is still running after that. */
function earlyExit(child: ChildProcess, windowMs: number): Promise<{ code: number | null } | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), windowMs);
    child.once("exit", (code) => {
      clearTimeout(timer);
      resolve({ code });
    });
    child.once("error", () => {
      clearTimeout(timer);
      resolve({ code: null });
    });
  });
}

/**
 * The link of the most recent run that drove pane `paneId` on the tmux server `socket`. A restart of a pane whose marker is
 * gone takes its session from that run.
 */
function previousRunLink(omcRoot: string, paneId: string, socket: string): LinkResult {
  const previous = listOperateStates(omcRoot).find((state) => state.paneId === paneId && state.tmuxSocket === socket && state.sessionId !== "");
  if (previous === undefined) {
    return { ok: false, reason: `no session start marker names pane ${paneId} on tmux server ${socket}, and no earlier run drove that pane` };
  }
  return {
    ok: true,
    link: {
      paneId,
      panePid: previous.panePid,
      tmuxSocket: socket,
      sessionId: previous.sessionId,
      transcriptPath: previous.transcriptPath,
      cwd: previous.cwd ?? null,
    },
  };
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

  const omcRoot = omcRootOf(options.cwd);
  const base = {
    goal,
    maxIterations: options.maxIterations,
    maxRepairsPerClass: OPERATE_DEFAULTS.maxRepairsPerClass,
    maxRepairs: OPERATE_DEFAULTS.maxRepairs,
    noFinalize: options.noFinalize,
    restart: options.restart,
  };
  let linked: LinkResult;
  if (options.pane !== undefined) {
    const socket = callerTmuxSocket();
    linked = findSessionForPane(omcRoot, options.pane, socket);
    // SessionEnd removes the marker of a claude that exited normally. A restart of that pane takes its session from the
    // last run that drove the pane on this tmux server.
    if (!linked.ok && options.restart) linked = previousRunLink(omcRoot, options.pane, socket);
  } else {
    linked = await startClaudeSession({ cwd: options.cwd, omcRoot });
  }

  if (!linked.ok) {
    const state = createOperateState({
      ...base,
      paneId: options.pane ?? "",
      panePid: "",
      tmuxSocket: null,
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
    tmuxSocket: linked.link.tmuxSocket,
    sessionId: linked.link.sessionId,
    transcriptPath: linked.link.transcriptPath,
    cwd: linked.link.cwd,
  });
  saveOperateState(omcRoot, state);

  if (options.detach) {
    const child = spawn(process.execPath, [process.argv[1], "operate", "resume", state.id], {
      cwd: options.cwd,
      detached: true,
      stdio: "ignore",
    });
    const exit = await earlyExit(child, DETACH_START_WINDOW_MS);
    if (exit !== null) {
      // The child records its own pid only once its loop runs, so a child that never got there leaves the run as it was:
      // it is marked blocked here, unless the run has already moved on.
      const current = readOperateState(omcRoot, state.id) ?? state;
      if (current.status === "running") {
        current.status = "blocked";
        current.reason = `the detached loop exited at startup (${exit.code === null ? "no exit code" : `exit ${exit.code}`})`;
        current.loopPid = null;
        current.loopBootId = null;
        saveOperateState(omcRoot, current);
      }
      out(describe(current));
      return exitCodeFor(current);
    }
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
  const omcRoot = omcRootOf(cwd);
  const state = readOperateState(omcRoot, id);
  if (!state) {
    out(`omc operate resume: no run with id ${id}.`);
    return 1;
  }
  if ((TERMINAL_STATUSES as readonly string[]).includes(state.status)) {
    out(describe(state));
    return exitCodeFor(state);
  }
  if (operateLoopLive(state)) {
    out(`omc operate resume: run ${id} is already driven by loop pid ${state.loopPid}; stop it with omc operate stop ${id} first.`);
    return 1;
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
    loopPid: state.loopPid,
    loopLive: operateLoopLive(state),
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
  const omcRoot = omcRootOf(cwd);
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
      if (state.status === "running" && state.loopPid !== null && !operateLoopLive(state)) {
        out(`  stale: loop pid ${state.loopPid} is not running; omc operate resume ${state.id} continues the run`);
      }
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
  const omcRoot = omcRootOf(cwd);
  const state = readOperateState(omcRoot, id);
  if (!state) {
    out(`omc operate stop: no run with id ${id}.`);
    return 1;
  }
  requestOperateStop(omcRoot, id);
  out(`operate ${id}: stop requested; the loop ends at its next observation.`);
  return 0;
}
