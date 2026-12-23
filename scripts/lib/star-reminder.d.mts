export interface StarReminderState {
  /** ISO time of the last GitHub check, or null. */
  checkedAt: string | null;
  /** true or false after a check that could tell, null when unknown. */
  starred: boolean | null;
  /** ISO time the request was shown, or null. */
  shownAt: string | null;
  /** ISO time before which an unknown result is not checked again, or null. */
  retryAt: string | null;
}

export const STAR_REMINDER_RECHECK_MS: number;
export const STAR_REMINDER_RETRY_MS: number;
export const STAR_REMINDER_GH_TIMEOUT_MS: number;
export const STAR_REMINDER_MESSAGE: string;

export function starReminderStatePath(): string;
export function readStarReminderState(): StarReminderState;
export function writeStarReminderState(state: StarReminderState): void;
export function starReminderNeedsCheck(state: StarReminderState, nowMs: number): boolean;
export function starredFromGhResult(result: {
  status?: number | null;
  stdout?: string | Buffer | null;
  stderr?: string | Buffer | null;
  error?: Error;
} | null | undefined): boolean | null;
export function checkStarredOnGitHub(): boolean | null;
export function refreshStarReminderState(nowMs: number): StarReminderState;
export function resetStarReminderCheck(): void;
export function markStarReminderShown(nowMs: number): void;
