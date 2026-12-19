export interface AccountChange {
  /** ISO time of the journal row (fixed width, compares as text). */
  t: string;
  from: string;
  to: string;
  /** Reason of the change row: benched, pinned_benched, pinned, sticky, first. */
  reason: string;
  /** Reason of the bench that moved the session, or null. */
  cause: string | null;
  /** Epoch milliseconds when that bench ends, or null. */
  reset: number | null;
}

export interface SessionCursor {
  t: string;
  n: number;
}

export interface SessionAccount {
  account: string | null;
  mode: 'auto' | 'soft' | 'hard';
  benched: { reason: string; reset: number } | null;
}

export declare function readState(dir: string): Record<string, unknown> | null;
export declare function readJournal(dir: string): Record<string, unknown>[];
export declare function changesOf(rows: Record<string, unknown>[], session: string): AccountChange[];
export declare function journalChanges(dir: string, session: string): { changes: AccountChange[]; fullRead: boolean };
export declare function formatTime(ms: number): string;
export declare function causeWord(reason: string): string;
export declare function changeText(change: AccountChange): string;
export declare function cursorAfter(changes: AccountChange[]): SessionCursor | null;
export declare function unseenChanges(changes: AccountChange[], cursor: SessionCursor | null): AccountChange[];
export declare function sessionAccount(state: Record<string, unknown> | null, session: string, now: number): SessionAccount;
