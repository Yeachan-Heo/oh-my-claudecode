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
export declare const ASK_STALE_MS: number;
export declare const CLAIM_LEASE_MS: number;

export declare function sharedProjectDir(directory: string): string;

/** `cd <directory> && <command>`, or `cd <directory>; <command>` on win32; the directory is quoted when it has other characters. */
export declare function cdCommand(directory: string, command: string, platform?: string): string;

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
export type AskDropStatus = 'dropped' | 'unknown_ask' | 'not_open';
export type AskRoute = 'main' | 'agent' | 'parent-after-end' | 'orphan';

export interface AskOwner {
  session_id: string;
  agent_id: string | null;
}

/** One answer due for a recipient (routed, claimed, awaiting confirmAskClaims), or a damaged-file notice. */
export type AskDelivery =
  | {
      damaged: true;
      ask_id: string;
      text: string;
    }
  | {
      ask_id: string;
      question: string;
      assumption: string;
      answer: string;
      route: AskRoute;
      owner: AskOwner | null;
      attempts: number;
    };

export declare function captureAsk(
  omcRoot: string,
  input: unknown,
  now?: Date,
): { status: AskCaptureStatus; ask_id?: string };
export declare function stampAskOwner(omcRoot: string, askId: string, owner: { session_id: string; agent_id?: string | null }): boolean;
export declare function markAskAgentEnded(omcRoot: string, agentId: string, now?: Date): boolean;
export declare function markAskSessionEnded(omcRoot: string, sessionId: string, now?: Date): boolean;
export declare function reviveAgent(omcRoot: string, agentId: string, now?: Date): void;
export declare function reviveSession(omcRoot: string, sessionId: string, now?: Date): void;
export declare function openAsks(omcRoot: string): AskRecord[];
export declare function unreadableAsks(omcRoot: string): string[];
export declare function answerAsk(omcRoot: string, askId: string, answerText: unknown, now?: Date): { status: AskAnswerStatus };
export declare function dropAsk(omcRoot: string, askId: string, now?: Date): { status: AskDropStatus };
export declare function askDeliveryTarget(omcRoot: string, askId: string): string;
export declare function takeAskAnswers(
  omcRoot: string,
  recipient: { sessionId: string; agentId: string | null },
  now?: Date,
): AskDelivery[];
export declare function confirmAskClaims(): void;
export declare function claimOpenAskStopList(omcRoot: string, sessionId: string): AskRecord[];
export declare function plainAskText(text: string): string;
export declare function askAnswerText(due: AskDelivery): string;
export declare function askStopText(named: AskRecord[]): string;
/** The shell command that answers an open ask from its project, with the `<text>` placeholder for the answer. */
export declare function askAnswerCommand(project: string, askId: string, platform?: string): string;
/** The text a session start shows for the open questions of an omc root; '' when none is open. */
export declare function askStartText(omcRoot: string, project: string, now?: Date): string;
