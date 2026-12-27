/**
 * Phase reactions. The reaction on the message that started a turn shows the turn's phase: Reading, Searching,
 * Running, Editing, Done, Failed or Stopped. The reply daemon follows the turn's progress.jsonl rows (channel stream,
 * written by the hooks) and changes the reaction through the `react` action. Only the phase name is sent, never a
 * tool argument. Used only with OMC_CHANNEL_MEDIA=1.
 *
 * The phase of a row follows the tools the hooks name: Read to Reading, Glob and Grep to Searching, Bash to Running,
 * Edit and Write to Editing; end is Done, error is Failed and interrupt (Escape) is Stopped.
 */

import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { getGlobalOmcStateRoot } from "../utils/paths.js";

export type Phase = "reading" | "searching" | "running" | "editing" | "done" | "failed" | "stopped";

/** The chat platforms that take a reaction. */
export type ReactionPlatform = "telegram" | "discord-bot" | "slack-bot";

/** The fields of a progress row this module reads. `ts` is the ISO time the hook wrote the row. */
export interface PhaseRow {
  kind: string;
  tool?: string;
  ts?: string;
}

const TOOL_PHASES: ReadonlyMap<string, Phase> = new Map<string, Phase>([
  ["Read", "reading"],
  ["Glob", "searching"],
  ["Grep", "searching"],
  ["Bash", "running"],
  ["Edit", "editing"],
  ["Write", "editing"],
  ["MultiEdit", "editing"],
  ["NotebookEdit", "editing"],
]);

const KIND_PHASES: ReadonlyMap<string, Phase> = new Map<string, Phase>([
  ["end", "done"],
  ["error", "failed"],
  ["interrupt", "stopped"],
]);

/** Kinds that end a turn: the follow stops after them. */
const TURN_END_KINDS: ReadonlySet<string> = new Set(["end", "error", "interrupt"]);

/** The reaction phase a row moves to, or null when the row keeps the phase. */
export function phaseOfRow(row: PhaseRow): Phase | null {
  if (row.kind === "tool") return row.tool === undefined ? null : (TOOL_PHASES.get(row.tool) ?? null);
  return KIND_PHASES.get(row.kind) ?? null;
}

/**
 * Each platform's reaction for a phase. Telegram takes only its own list of reactions, which has no check mark, so
 * Telegram gets 👌 for Done. Slack takes the names of its reactions.
 */
const REACTIONS: Record<ReactionPlatform, Record<Phase, string>> = {
  telegram: { reading: "👀", searching: "🤔", running: "⚡", editing: "✍", done: "👌", failed: "😱", stopped: "🤷" },
  "discord-bot": { reading: "👀", searching: "🔎", running: "⚙️", editing: "✏️", done: "✅", failed: "❌", stopped: "⏹️" },
  "slack-bot": {
    reading: "eyes",
    searching: "mag",
    running: "gear",
    editing: "pencil2",
    done: "white_check_mark",
    failed: "x",
    stopped: "octagonal_sign",
  },
};

/** The reaction that shows `phase` on `platform`. */
export function reactionEmoji(platform: ReactionPlatform, phase: Phase): string {
  return REACTIONS[platform][phase];
}

/**
 * The reaction that confirms an injected reply on Discord and Slack while phase reactions are on. It is not a phase
 * emoji: the first phase replaces it, so the confirmation never reads as Done.
 */
export const INJECTION_REACTIONS: Readonly<Record<"discord-bot" | "slack-bot", string>> = {
  "discord-bot": "📥",
  "slack-bot": "inbox_tray",
};

/**
 * Applies phases one at a time. A send in flight is not interrupted: the phases that come meanwhile are merged, and
 * only the latest one is sent after it. A phase whose send failed is not sent again.
 */
export class PhaseReactor {
  private desired: Phase | null = null;
  private applied: Phase | null = null;
  private inFlight: Promise<void> | null = null;

  constructor(
    private readonly send: (phase: Phase) => Promise<void>,
    private readonly onError: (error: unknown) => void = () => {},
  ) {}

  /** Asks for `phase`. The send starts now when none is in flight. */
  setPhase(phase: Phase): void {
    this.desired = phase;
    this.pump();
  }

  /** Resolves when no send is in flight. */
  async idle(): Promise<void> {
    while (this.inFlight) await this.inFlight;
  }

  private pump(): void {
    if (this.inFlight || this.desired === null || this.desired === this.applied) return;
    const phase = this.desired;
    this.inFlight = new Promise<void>((resolve) => resolve(this.send(phase)))
      .catch((error: unknown) => this.onError(error))
      .finally(() => {
        this.applied = phase;
        this.inFlight = null;
        this.pump();
      });
  }
}

/** Options of followTurnPhases. */
export interface FollowOptions {
  progressPath: string;
  /** Rows written before this time (ms since the epoch) belong to earlier turns and are skipped. */
  since: number;
  /**
   * False for a reply written into a turn already running (an answer to AskUserQuestion): its rows are that
   * turn's rows, with no start row first. Default true.
   */
  awaitStart?: boolean;
  /** Receives the phase of each row that has one, in the order the rows were written. */
  setPhase: (phase: Phase) => void;
  /** How often the file is read. Default 300 ms. */
  intervalMs?: number;
  /** The follow ends after this long with no new row in the progress file. Default 60 minutes. */
  idleTimeoutMs?: number;
}

const FOLLOW_INTERVAL_MS = 300;
const FOLLOW_IDLE_MS = 60 * 60_000;

/** How long the daemon waits, after an injection, for the hook's pointer to the progress file. */
export const POINTER_WAIT_MS = 30_000;

/**
 * Reads the progress file of a turn and reports the phase of each row of the turn, in file order. The turn's rows
 * start at its start row written at or after `since`: rows before it belong to an earlier turn and are not taken.
 * The follow ends at the end, error or interrupt row, at a start row that follows a row of this turn, or when the file has not grown for `idleTimeoutMs`. A long turn
 * that keeps writing rows is followed to its end. Returns the function that ends the follow early.
 */
export function followTurnPhases(options: FollowOptions): () => void {
  const idleMs = options.idleTimeoutMs ?? FOLLOW_IDLE_MS;
  let offset = 0;
  let partial = "";
  let started = options.awaitStart === false;
  // Rows of this turn taken so far, its start row included.
  let turnRows = 0;
  let stopped = false;
  let lastActivity = Date.now();
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
  };
  const read = (): void => {
    if (stopped) return;
    const appended = readAppended(options.progressPath, offset);
    if (appended === null || appended.text === "") {
      if (Date.now() - lastActivity >= idleMs) stop();
      return;
    }
    lastActivity = Date.now();
    offset = appended.size;
    const lines = (partial + appended.text).split("\n");
    partial = lines.pop() ?? "";
    for (const line of lines) {
      const row = parseRow(line);
      if (row === null || !isSinceTurn(row, options.since)) continue;
      if (row.kind === "start") {
        // A start row after a row of this turn: the turn ended without an end, error or interrupt row, and the next turn began.
        if (started && turnRows > 0) {
          stop();
          return;
        }
        // Otherwise it is this turn's own start: the first row of a reply's own turn, when it entered no running turn.
        started = true;
        turnRows++;
        continue;
      }
      // Rows of an earlier turn that is still running can follow `since`; they wait for this turn's start row.
      if (!started) continue;
      turnRows++;
      const phase = phaseOfRow(row);
      if (phase !== null) options.setPhase(phase);
      if (TURN_END_KINDS.has(row.kind)) {
        stop();
        return;
      }
    }
  };
  const timer = setInterval(read, options.intervalMs ?? FOLLOW_INTERVAL_MS);
  return stop;
}

/**
 * The progress file of a session, waiting up to `waitMs` for the hook's pointer to it. The hook writes the pointer when
 * the injected prompt starts its turn, which is after the injection. Null when the pointer never appears.
 */
export async function waitForPointerProgressPath(
  sessionId: string,
  waitMs: number,
  intervalMs: number = FOLLOW_INTERVAL_MS,
): Promise<string | null> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const progressPath = pointerProgressPath(sessionId);
    if (progressPath !== null || Date.now() >= deadline) return progressPath;
    await new Promise<void>((resolve) => setTimeout(resolve, intervalMs));
  }
}

/** A row belongs to the turn when its time is not before `since`. A row without a readable time is not taken. */
function isSinceTurn(row: PhaseRow, since: number): boolean {
  const at = row.ts === undefined ? Number.NaN : Date.parse(row.ts);
  return at >= since;
}

/**
 * The bytes appended after `from`, as text, with the new size. A file that became shorter was rotated: it is read whole.
 * Null when the file cannot be read now (missing after a rotation, or not a file); the next read tries again.
 */
function readAppended(path: string, from: number): { text: string; size: number } | null {
  try {
    const size = statSync(path).size;
    const start = size < from ? 0 : from;
    if (size === start) return { text: "", size };
    const fd = openSync(path, "r");
    try {
      const bytes = Buffer.alloc(size - start);
      readSync(fd, bytes, 0, bytes.length, start);
      return { text: bytes.toString("utf8"), size };
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

function parseRow(line: string): PhaseRow | null {
  if (line.trim() === "") return null;
  try {
    const row = JSON.parse(line) as unknown;
    if (typeof row !== "object" || row === null || typeof (row as PhaseRow).kind !== "string") return null;
    return row as PhaseRow;
  } catch {
    return null;
  }
}

/**
 * The progress file of a session, from the pointer that the hooks leave in the global state root
 * (channel-stream/<session id>.json), or null when there is no pointer or the session id is not a plain name.
 */
export function pointerProgressPath(sessionId: string): string | null {
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(sessionId)) return null;
  try {
    const pointer = JSON.parse(readFileSync(join(getGlobalOmcStateRoot(), "channel-stream", `${sessionId}.json`), "utf8")) as {
      progressPath?: unknown;
    };
    return typeof pointer.progressPath === "string" ? pointer.progressPath : null;
  } catch {
    return null;
  }
}
