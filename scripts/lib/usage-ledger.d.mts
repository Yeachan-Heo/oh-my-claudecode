/** Token counts of one assistant message, as written to usage/<session>.jsonl. Rows of older ledgers may lack the optional fields. */
export interface UsageRow {
  ts: string | null;
  id: string;
  agent: string;
  model: string | null;
  input: number;
  output: number;
  cacheCreation: number;
  cacheRead: number;
  cacheCreation5m?: number;
  /** Set by readUsageRows: the ledger key of the session the row came from. */
  session?: string;
}

export interface UsageTotals {
  input: number;
  output: number;
  cacheCreation: number;
  cacheRead: number;
  total: number;
  messages: number;
}

/** Price per million tokens. `over` applies to prompts above `over.threshold` tokens. */
export interface ModelPrice {
  input?: number;
  output?: number;
  cacheWrite?: number;
  cacheWrite5m?: number;
  cacheRead?: number;
  over?: {
    threshold: number;
    input?: number;
    output?: number;
    cacheWrite?: number;
    cacheWrite5m?: number;
    cacheRead?: number;
  };
}

/** Prices keyed by model id. */
export type PriceTable = Record<string, ModelPrice>;

/** An ultragoal ledger event; goalId carries the plan prefix when the event comes from a plan ledger. */
export interface GoalEvent {
  goalId: string;
  event?: string;
  ts?: string;
  [field: string]: unknown;
}

export interface GoalWindow {
  startMs: number;
  /** null while the window is open. */
  endMs: number | null;
}

export interface GoalState {
  id: string;
  windows: GoalWindow[];
  state: 'running' | 'blocked' | 'closed';
}

export interface UsageTarget extends UsageTotals {
  costUsd: number | null;
  costPartial: boolean;
  durationMs: number;
}

export interface UsageSummary {
  goals: Record<string, UsageTarget>;
  total: UsageTarget;
  unattributed: number;
}

/** A subagent transcript under a subagents folder: `agent` is its file name without `.jsonl`, `cursor` its path below the folder without `.jsonl`. */
export interface SubagentTranscript {
  agent: string;
  path: string;
  cursor: string;
}

export const BUCKETS: readonly ['input', 'output', 'cacheCreation', 'cacheRead'];

/** Name of the folder that holds a session's subagent transcripts. */
export const SUBAGENT_FOLDER: string;

/** Directory of the usage ledgers under the OMC state root. */
export function usageDir(stateRoot: string): string;

/** Ledger key of a session: its session id when that is a safe file name, otherwise a digest of the transcript path. */
export function sessionKey(sessionId: string | null | undefined, transcriptPath: string | null | undefined): string;

/** Appends the usage of one transcript that was not read yet. null when the transcript is missing or unreadable, or the ledger cannot be written. */
export function scanTranscript(options: {
  stateRoot: string;
  key: string;
  transcriptPath?: string | null;
  agent?: string;
  cursorKey?: string;
}): { appended: number; offset: number } | null;

/** Folder of the subagent transcripts of a session: `<session>/subagents/`, next to `<session>.jsonl`. */
export function subagentFolderOf(transcriptPath: string): string;

/** The subagent transcripts under a folder, at any depth. Symbolic links are neither followed nor listed. [] when the folder is missing; throws when a folder cannot be read, unless `onUnreadable` is given: then an unreadable subfolder is passed to it with its error and skipped. */
export function walkSubagents(folder: string, prefix?: string, onUnreadable?: ((folder: string, error: unknown) => void) | null): SubagentTranscript[];

/** Scans the main transcript and the subagent transcripts under its subagents folder, at any depth. null when the main transcript is missing or unreadable, or the ledger cannot be written. */
export function scanSessionUsage(options: {
  stateRoot: string;
  key: string;
  transcriptPath?: string | null;
}): { appended: number; offset: number; changed: boolean } | null;

/** Rows of the ledger: the last row per message id in each session file. */
export function readUsageRows(stateRoot: string, options?: { key?: string }): UsageRow[];

export function sumRows(rows: readonly UsageRow[]): UsageTotals;

/** Total tokens of the rows whose timestamp lies in [sinceMs, untilMs]. Rows without a timestamp do not count. */
export function sumSince(rows: readonly UsageRow[], sinceMs: number, untilMs: number): number;

/** Milliseconds since the epoch of an ISO timestamp, or null when it is not one. */
export function millisOf(ts: unknown): number | null;

/** Price of a model: the exact id, else the id without its -YYYYMMDD snapshot suffix. Null when the model has no price. */
export function priceOf(model: string | null | undefined, prices: PriceTable | null | undefined): ModelPrice | null;

/**
 * Price table in force: the bundled Anthropic table, with the models of OMC_PRICING_FILE added or replaced when a file is
 * given. A model the file does not name keeps its bundled price. Throws on a malformed file, so a damaged file is never
 * priced as if it were absent: a caller that catches the error must refuse or warn.
 */
export function pricesFor(pricingFile: string | null | undefined): PriceTable;

/** Cost of one row in USD. Null when the model has no price for a bucket that carries tokens. */
export function costOf(row: UsageRow, prices: PriceTable | null | undefined): number | null;

/** Reads a pricing file (OMC_PRICING_FILE). Throws on a malformed file. */
export function loadPricing(file: string): PriceTable;

/** Goal windows from ultragoal ledger events, keyed by goal id. */
export function goalWindows(events: readonly GoalEvent[]): Map<string, GoalState>;

/** Id of the goal whose window contains ms, or null. An open window has no end. */
export function goalAt(goals: ReadonlyMap<string, GoalState>, ms: number): string | null;

/** Milliseconds covered by a goal's windows; an open window counts up to nowMs. */
export function goalDurationMs(goal: GoalState, nowMs: number): number;

/** Id of the running goal, or null. */
export function runningGoalOf(goals: ReadonlyMap<string, GoalState>): string | null;

/** Ultragoal ledger events of the state root: the legacy ledger and each plan's ledger. */
export function readGoalLedgers(stateRoot: string): GoalEvent[];

/** Usage per goal and in total. Cost is null for a row whose model has no price (costPartial is then true). */
export function usageSummary(options: {
  stateRoot: string;
  prices?: PriceTable | null;
  nowMs?: number;
  sinceMs?: number | null;
}): UsageSummary;
