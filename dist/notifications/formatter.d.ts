/**
 * Notification Message Formatters
 *
 * Produces human-readable notification messages for each event type.
 * Supports markdown (Discord/Telegram) and plain text (Slack/webhook) formats.
 */
import type { NotificationPayload } from "./types.js";
/**
 * Format session-start notification message.
 */
export declare function formatSessionStart(payload: NotificationPayload): string;
/**
 * Format session-stop notification message.
 * Sent when a Stop hook lets the session continue (persistent mode), with the mode and iteration.
 */
export declare function formatSessionStop(payload: NotificationPayload): string;
/**
 * Format session-end notification message.
 * Full summary with duration, agents, modes, and context.
 */
export declare function formatSessionEnd(payload: NotificationPayload): string;
/**
 * Format session-idle notification message.
 * Sent when Claude stops and no persistent mode is blocking (truly idle).
 */
export declare function formatSessionIdle(payload: NotificationPayload): string;
/**
 * Parse raw tmux output into clean, human-readable lines.
 * - Strips ANSI escape codes
 * - Drops lines starting with OMC chrome characters (●, ⎿, ✻, ·, ◼)
 * - Drops "ctrl+o to expand" hint lines
 * - Returns at most `maxLines` non-empty lines (default 10)
 */
export declare function parseTmuxTail(raw: string, maxLines?: number): string;
/**
 * Format agent-call notification message.
 * Sent when a new agent (Task) is spawned.
 */
export declare function formatAgentCall(payload: NotificationPayload): string;
/**
 * Format approval-request notification message.
 * Notifies the user that a graph run is paused on a human approval gate.
 */
export declare function formatApprovalRequest(payload: NotificationPayload): string;
/**
 * Format compact-start notification message.
 * Sent when the host starts a context compaction (PreCompact).
 */
export declare function formatCompactStart(payload: NotificationPayload): string;
/**
 * Format agent-stuck notification message.
 * Sent when an agent reports with report_stuck and the agent-stuck event is enabled.
 */
export declare function formatAgentStuck(payload: NotificationPayload): string;
/**
 * Format ask-user-question notification message.
 * Notifies the user that Claude is waiting for input.
 */
export declare function formatAskUserQuestion(payload: NotificationPayload): string;
/**
 * Wraps arbitrary text in a code block. Plain text such as script output or a
 * human question is not Markdown: a single `_` or `*` makes Telegram's Markdown
 * mode reject the whole message; a run of three backticks inside the text would
 * close the block, so it is neutralised.
 */
export declare function fenceText(text: string): string;
/**
 * Format the output of a scheduled cron script.
 * The job name is the session id without its `cron:` prefix. The output, which
 * also carries a failure alert, is fenced as code.
 */
export declare function formatCronOutput(payload: NotificationPayload): string;
/**
 * Format notification message based on event type.
 * Returns a markdown-formatted string suitable for Discord/Telegram.
 */
export declare function formatNotification(payload: NotificationPayload): string;
