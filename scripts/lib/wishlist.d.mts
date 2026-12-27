export declare const WISH_KINDS: readonly ['question', 'decision', 'review', 'idea'];
export declare const WISH_STATUSES: readonly ['open', 'done', 'dropped'];
export declare const OPEN_WISH_LIMIT: number;
export declare const WISH_TEXT_MAX: number;
export declare const WISH_EVIDENCE_MAX: number;
export declare const WISH_KEY_PATTERN: RegExp;
export declare const WISH_BOUND_AGENT_PATTERN: RegExp;
export declare const WISH_SUMMARY_BYTES: number;

export type WishKind = (typeof WISH_KINDS)[number];
export type WishStatus = (typeof WISH_STATUSES)[number];

export interface WishRecord {
  wish_key: string;
  kind: WishKind;
  text: string;
  evidence: string;
  bound_agent: string;
  status: WishStatus;
  created_at: string;
  updated_at: string;
}

/** A capture input. Fields not listed here are refused; bound_agent defaults to main. */
export interface WishInput {
  wish_key: string;
  kind: string;
  text: string;
  evidence: string;
  bound_agent?: string;
}

export type CaptureStatus = 'accepted' | 'duplicate' | 'wish_limit_turn' | 'wish_list_full';

export interface CaptureResult {
  status: CaptureStatus;
  wish?: WishRecord;
}

export interface WishTurnState {
  turn: number;
  capturedTurn: number | null;
}

export declare class WishInputError extends Error {}

export declare function wishesPath(omcRoot: string): string;
export declare function readWishTurn(omcRoot: string): WishTurnState;
export declare function advanceWishTurn(omcRoot: string): number;
export declare function captureWish(omcRoot: string, input: unknown, now?: Date): CaptureResult;
export declare function setWishStatus(
  omcRoot: string,
  wishKey: string,
  status: WishStatus,
  now?: Date,
): WishRecord | null;
export declare function listWishes(omcRoot: string, status?: WishStatus): WishRecord[];
export declare function openWishes(omcRoot: string): WishRecord[];
export declare function wishSummary(omcRoot: string): string;
