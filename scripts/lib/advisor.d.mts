export interface AdvisorConfig {
  everyMinutes: number;
  everyTools: number;
  model: string;
  maxUsd: number;
  sessionMaxUsd: number | null;
  claudeBin: string;
}

export interface AdvisorStateRecord {
  toolsSinceRun: number;
  lastRunAt: number | null;
  offset: number;
  runs: number;
  costUsd: number;
  reservedUsd: number;
  lastError: { at: string; message: string } | null;
  lastErrorAt: number | null;
}

export const ADVISOR_DIR: string;
export const RUN_SCRIPT: string;
export const RETRY_AFTER_ERROR_MS: number;
export const LOCK_STALE_MS: number;
export const NOTE_MAX_BYTES: number;
export const SEVERITIES: readonly string[];
export const VERDICTS: readonly string[];

export function advisorEnabled(env?: NodeJS.ProcessEnv): boolean;
export function advisorStopMode(env?: NodeJS.ProcessEnv): 'block' | 'note';
export function advisorConfig(env?: NodeJS.ProcessEnv): AdvisorConfig;
export function advisorDir(stateDir: string): string;
export function readAdvisorState(dir: string): AdvisorStateRecord;
export function updateAdvisorState(
  dir: string,
  change: (current: AdvisorStateRecord) => Partial<AdvisorStateRecord>,
): AdvisorStateRecord;
export function updateAdvisorStateWhenFree(
  dir: string,
  change: (current: AdvisorStateRecord) => Partial<AdvisorStateRecord>,
): AdvisorStateRecord;
export function capBytes(text: string, maxBytes: number): string;
export function appendInboxEntry(dir: string, entry: Record<string, unknown>): void;
export interface AdvisorInboxEntry {
  id: string;
  at: string;
  sessionId: string;
  severity: string;
  note: string;
  read: boolean;
  stopBlocked: boolean;
}

export function readAdvisorInbox(dir: string): AdvisorInboxEntry[];
export function sessionAdvisorDir(dir: string, sessionId: string): string;
export function readAdvisorTotals(dir: string): Omit<AdvisorStateRecord, 'lastRunAt' | 'offset'> | null;
export function peekAdvisorNotes(stateDir: string, sessionId: string): { text: string; keys: string[] } | null;
export function peekAdvisorStop(stateDir: string, sessionId: string): { text: string; keys: string[] } | null;
export function markAdvisorDelivered(stateDir: string, keys: string[]): void;
export function isRunDue(state: AdvisorStateRecord, now: number, config: AdvisorConfig): boolean;
export function runInProgress(dir: string, now?: number): boolean;
export function releaseReservation(current: AdvisorStateRecord, amount: number): number;
export function releaseRunLock(dir: string): void;
export function startAdvisorRun(options: {
  dir: string;
  job: Record<string, unknown>;
  env: NodeJS.ProcessEnv;
  now: number;
}): boolean;
export function onMainToolCall(options: {
  stateDir: string;
  directory: string;
  transcriptPath: string | undefined;
  sessionId: string;
  env?: NodeJS.ProcessEnv;
  now?: number;
}): boolean;
export function takeAdvisorNotes(stateDir: string, sessionId: string): string | null;
export function takeAdvisorStopBlock(stateDir: string, sessionId: string): string | null;
