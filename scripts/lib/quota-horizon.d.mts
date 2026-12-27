export type QuotaEnv = Record<string, string | undefined>;

export interface QuotaSnapshot {
  fiveHourPct: number;
  weekPct: number | null;
  /** Epoch milliseconds when the 5 hour window resets, or null when the source gives no reset time. */
  resetsAtMs: number | null;
  source: 'hud' | 'usage';
}

export interface QuotaGoal {
  id: string;
  title?: string;
  status: string;
}

export interface QuotaHorizon {
  posture: 'ample' | 'tight' | 'critical';
  /** Twelve hex digits: a hash of the posture and the goal ids with their statuses. */
  basis: string;
  text: string;
}

/** True only for OMC_QUOTA_HORIZON=1. */
export function quotaHorizonEnabled(env?: QuotaEnv): boolean;
/** The first non-empty CLAUDE_SESSION_ID, CLAUDECODE_SESSION_ID or CLAUDE_CODE_SESSION_ID, else ''. */
export function sessionIdFromEnv(env?: QuotaEnv): string;
export function readUsageSnapshot(options: { omcRoot: string; sessionId?: string; now?: number }): QuotaSnapshot | null;
export function readGoals(omcRoot: string): QuotaGoal[];
export function buildHorizon(options: { snapshot: QuotaSnapshot; goals: QuotaGoal[]; now?: number }): QuotaHorizon;
export function currentHorizon(options: { omcRoot: string; sessionId?: string; now?: number }): QuotaHorizon | null;
/** The packet a hook adds, with commit() to record it as sent once it is in the context; null when there is nothing to add. */
export function quotaHorizonNote(options: { omcRoot: string; sessionId?: string; now?: number; env?: QuotaEnv }): { text: string; commit(): void } | null;
