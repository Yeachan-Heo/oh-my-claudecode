/**
 * omc review-notify: a secondary Lark/Feishu message that mentions the reviewer GitHub has just been asked.
 *
 * GitHub stays the source of truth. The input is the result of `scripts/reviewer-plan.mjs request --execute`; only
 * requested_verified and commented_verified lead to a message. Ported from loopx (Apache-2.0), the sink contract in
 * capabilities/issue_fix/docs/protocols/issue-fix-reviewer-notification-sinks-v0.md: one send plus readback, a
 * delivery window with a queue, a stable idempotency key and a queue that drains later. The code is written for this
 * repository. Off unless OMC_REVIEW_NOTIFY=1.
 *
 * The local files are <state>/review-notify.json (mode 0600, read only, not tracked by git) and
 * <state>/review-notify/ledger.jsonl (one record per decision; the latest record of a key is its status). A send or drain
 * holds <state>/review-notify/delivery.lock from the duplicate check to the record of its message, so two runs cannot
 * post the same request.
 */
import { type FeishuDomain } from "../../notifications/feishu.js";
export declare const REVIEW_NOTIFY_SCHEMA = "omc.review_notify.v0";
/** sent_unverified: the message is in the chat (it has a message_id) but the readback did not confirm the reviewer. */
export type ReviewNotifyStatus = "sent_verified" | "sent_unverified" | "duplicate" | "queued_until_window" | "skipped" | "failed";
export declare class ReviewNotifyError extends Error {
}
export interface ReviewNotifySink {
    sink_kind: "lark_chat";
    sink_instance_key: string;
    destination_id: string;
    /** Lower-cased GitHub login to Feishu open_id (ou_...) of the same person; loadReviewNotifyConfig lower-cases the keys. */
    reviewer_identities: Record<string, string>;
}
export interface ReviewNotifyConfig {
    delivery_policy: {
        timezone: string;
        allowed_local_time: {
            start: string;
            end: string;
        };
        outside_window: "queue_without_send";
    };
    /** argv of a command that reads the decision input as JSON on stdin and prints {"decision":"allow|defer|deny"}. */
    before_send?: string[];
    sinks: ReviewNotifySink[];
}
/** The reviewer request as reviewer-plan.mjs request --execute prints it. */
export interface ReviewRequest {
    status: string;
    pr: string;
    reviewer: string;
}
export interface PullRequestHead {
    url: string;
    headRefOid: string;
    state: string;
}
export interface ReviewNotifyEnv {
    /** The OMC state root; the ledger lives under it. */
    stateDir: string;
    config: ReviewNotifyConfig;
    feishu: {
        appId: string;
        appSecret: string;
        domain: FeishuDomain;
    };
    now: Date;
    readPullRequest: (url: string) => PullRequestHead;
    /** Runs the beforeSend argv with the input on stdin and returns its stdout. Throws when it fails. */
    runBeforeSend: (argv: string[], input: string) => string;
    /** Wait limit for the delivery lock; default 120 s. */
    deliveryLockTimeoutMs?: number;
}
export interface SinkResult {
    sink: string;
    status: ReviewNotifyStatus;
    reason?: string;
    /** Set only when the message went out but its ledger record could not be written. */
    message_id?: string;
}
export interface ReviewNotifyOutcome {
    schema: string;
    pr: string;
    reviewer: string;
    results: SinkResult[];
}
export interface DrainResult extends SinkResult {
    pr: string;
    reviewer: string;
}
export interface LedgerRecord {
    key: string;
    status: ReviewNotifyStatus;
    reason?: string;
    pr: string;
    reviewer: string;
    head_sha: string;
    sink: string;
    /** Only on queued records: the text to send when the window opens. */
    summary?: string;
    message_id?: string;
    ts: string;
}
export declare function reviewNotifyStatus(stateDir: string): LedgerRecord[];
/** True inside allowed_local_time in the policy's timezone; a window whose start is after its end wraps past midnight. */
export declare function inDeliveryWindow(now: Date, policy: ReviewNotifyConfig["delivery_policy"]): boolean;
/** Sends the verified reviewer request to every configured sink. Nothing is sent unless GitHub verified the request. */
export declare function sendReviewRequest(env: ReviewNotifyEnv, request: ReviewRequest, summary: string): Promise<ReviewNotifyOutcome>;
/** Sends the queued messages whose delivery window is open now. A queued request whose head moved is cancelled. */
export declare function drainReviewNotifications(env: ReviewNotifyEnv): Promise<{
    schema: string;
    results: DrainResult[];
}>;
/**
 * Reads and checks review-notify.json. It must not be readable by other users: it names Feishu destinations. It must not be
 * tracked by git either: before_send runs from it, so a repository must not supply it.
 */
export declare function loadReviewNotifyConfig(path: string): ReviewNotifyConfig;
/**
 * The Feishu app that sends the reviewer notification: the steward when OMC_FEISHU_STEWARD_APP_ID is set, otherwise
 * the assistant from OMC_FEISHU_APP_ID.
 */
export declare function feishuSenderFromEnv(env: NodeJS.ProcessEnv): ReviewNotifyEnv["feishu"];
export declare function reviewNotifySendCommand(options: {
    requestResult: string;
    reviewerSummary?: string;
}): Promise<number>;
export declare function reviewNotifyDrainCommand(): Promise<number>;
export declare function reviewNotifyStatusCommand(): number;
