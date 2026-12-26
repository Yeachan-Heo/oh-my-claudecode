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

export declare const ASK_OPEN_LIMIT: number;
export declare const ASK_TEXT_MAX: number;
export declare const ASK_ANSWER_MAX: number;
export declare const ASK_ID_PATTERN: RegExp;

/** An open ask. session_id and agent_id are null until the PostToolUse of the ask_later call stamps the owner. */
export interface AskRecord {
  ask_id: string;
  question: string;
  assumption: string;
  created_at: string;
  session_id: string | null;
  agent_id: string | null;
}

export type AskCaptureStatus = 'accepted' | 'ask_list_full';
export type AskAnswerStatus = 'answered' | 'unknown_ask' | 'not_open' | 'empty_answer' | 'answer_too_long';

export interface AskDelivery {
  ask_id: string;
  question: string;
  assumption: string;
  answer: string;
  agent_id: string | null;
  route: 'main' | 'agent' | 'parent-after-end';
}

export declare function captureAsk(
  omcRoot: string,
  input: unknown,
  now?: Date,
): { status: AskCaptureStatus; ask_id?: string };
export declare function stampAskOwner(
  omcRoot: string,
  askId: string,
  owner: { session_id: string; agent_id?: string | null },
): boolean;
export declare function markAskAgentEnded(omcRoot: string, agentId: string): boolean;
export declare function openAsks(omcRoot: string): AskRecord[];
export declare function answerAsk(omcRoot: string, askId: string, answerText: unknown, now?: Date): { status: AskAnswerStatus };
export declare function takeAskAnswers(
  omcRoot: string,
  recipient: { sessionId: string; agentId: string | null },
): AskDelivery[];
export declare function claimOpenAskStopList(omcRoot: string, sessionId: string): AskRecord[];
export declare function askAnswerText(due: AskDelivery): string;
export declare function askStopText(named: AskRecord[]): string;
