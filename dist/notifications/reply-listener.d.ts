/**
 * Reply Listener Daemon
 *
 * Background daemon that polls Discord, Telegram and Feishu/Lark for replies to notification messages,
 * listens for Slack messages via Socket Mode, sanitizes input, verifies the target pane,
 * and injects reply text via sendToPane().
 *
 * Security considerations:
 * - State/PID/log files use restrictive permissions (0600)
 * - Bot tokens stored in state file, NOT in environment variables
 * - Two-layer input sanitization (sanitizeReplyInput + sanitizeForTmux)
 * - Pane verification via empty-content check before every injection
 * - Authorization: only configured user IDs (Discord) / chat ID (Telegram) can inject
 * - Rate limiting to prevent spam/abuse
 *
 * Follows the daemon pattern from src/features/rate-limit-wait/daemon.ts
 */
import { type SessionMapping } from "./session-registry.js";
import { type InboundMessage, type RouteMatch } from "./inbound-router.js";
import { type InboundDisposition } from "./platforms/registry.js";
import { type StartupFailure, type StartupPlatform } from "./startup-failures.js";
import type { ReplyConfig } from "./types.js";
import type { DiscordVoiceSession } from "../meetings/discord-voice.js";
import { type FeishuDomain } from "./feishu.js";
import { SlackConnectionStateTracker, type SlackValidationResult } from "./slack-socket.js";
/**
 * Takes the provider credentials out of the daemon's environment and returns them. No child of the daemon inherits them
 * from its environment; they are never logged or saved.
 * @internal Exported for testing only.
 */
export declare function takeAgentCredentials(): Record<string, string>;
/** Reply listener daemon state */
export interface ReplyListenerState {
    isRunning: boolean;
    pid: number | null;
    startedAt: string | null;
    lastPollAt: string | null;
    telegramLastUpdateId: number | null;
    discordLastMessageId: string | null;
    /** Discord: messages sent before this time are not routed. Set by the first poll that finds the cursor empty. */
    discordCutoffAt?: string | null;
    /** Telegram: messages sent before this time are not routed. Set by the first poll that finds the cursor empty. */
    telegramCutoffAt?: string | null;
    /** Feishu cursor: create_time (ms) of the newest message handled; null until the first run sets it */
    feishuLastCreateTimeMs?: number | null;
    /** Feishu message IDs handled at feishuLastCreateTimeMs (messages in the same millisecond) */
    feishuLastMessageIds?: string[];
    messagesInjected: number;
    errors: number;
    lastError?: string;
    /** Unique per-launch generation used to reject stale PID/state pairs. */
    generation?: string;
    /** Platform-provided start identity that prevents PID-reuse signalling. */
    processStartIdentity?: string;
    /** The last Telegram voice message delivered to a session; enables voice replies to that session for 10 minutes. */
    voiceOrigin?: VoiceOrigin;
    /** Platforms that refused their credentials at startup (OMC_CHANNELS_OPS=1). */
    startupFailures?: StartupFailure[];
}
/** When a Telegram voice message reached a session (ISO time), and which session it was. */
export interface VoiceOrigin {
    at: string;
    sessionId: string;
}
/** Daemon configuration (written to state file) */
export interface ReplyListenerDaemonConfig extends ReplyConfig {
    telegramBotToken?: string;
    telegramChatId?: string;
    discordBotToken?: string;
    discordChannelId?: string;
    /** Discord mention tag to include in injection feedback (e.g. "<@123456>") */
    discordMention?: string;
    /** Slack app-level token for Socket Mode (xapp-...) */
    slackAppToken?: string;
    /** Slack bot token for Web API (xoxb-...) */
    slackBotToken?: string;
    /** Slack channel ID to listen in */
    slackChannelId?: string;
    /** Slack signing secret for verifying incoming WebSocket messages */
    slackSigningSecret?: string;
    /** Authorized Slack user IDs for reply injection (empty = all channel users allowed) */
    authorizedSlackUserIds: string[];
    /** Feishu / Lark app credentials and group chat (OMC_FEISHU=1 only) */
    feishuAppId?: string;
    feishuAppSecret?: string;
    feishuChatId?: string;
    feishuDomain?: FeishuDomain;
    /** Open IDs (ou_...) allowed to inject replies from Feishu/Lark; empty rejects all */
    authorizedFeishuOpenIds?: string[];
}
/** Response from daemon operations */
export interface DaemonResponse {
    success: boolean;
    message: string;
    state?: ReplyListenerState;
    error?: string;
}
/**
 * Create a minimal environment for daemon child processes.
 * Only includes allowlisted variables to prevent credential leakage.
 * @internal Exported for testing only.
 */
export declare function createMinimalDaemonEnv(xEnabled?: boolean): NodeJS.ProcessEnv;
/** The last Telegram voice message delivered to a session, or null. */
export declare function getVoiceOrigin(): VoiceOrigin | null;
/** Writes one line to the reply-listener log. The voice-reply path uses it because its Stop-hook child discards stderr. */
export declare function logReplyListener(message: string): void;
/**
 * Build daemon config from notification config.
 * Derives bot tokens, channel IDs, and reply settings from getNotificationConfig().
 */
export declare function buildDaemonConfig(): Promise<ReplyListenerDaemonConfig | null>;
/**
 * Check if daemon is currently running
 */
export declare function isDaemonRunning(): boolean;
/**
 * Sanitize reply input from Discord/Telegram before tmux injection.
 * Applied BEFORE sendToPane()'s own sanitizeForTmux().
 *
 * Defenses:
 * - Newlines replaced with spaces (prevents multi-command injection)
 * - Backticks escaped (prevents command substitution in some shells)
 * - $() and ${} patterns escaped (prevents command substitution)
 * - Backslashes escaped (prevents escape sequence injection)
 * - Control characters stripped
 */
export declare function sanitizeReplyInput(text: string): string;
/**
 * Parse a reply as an approval decision. Returns null when the reply does
 * not look like a decision (the message is then left for normal handling).
 * Question marks indicate uncertainty and always return null.
 */
export declare function parseApprovalReply(text: string): "approved" | "denied" | null;
/**
 * Resolve an approval gate from a platform reply.
 *
 * Returns the recorded decision, or null when the text is not a decision
 * (callers should fall back to normal reply handling or ignore).
 */
export declare function handleApprovalReply(approvalRef: NonNullable<SessionMapping["approvalRef"]>, text: string, platform: string): "approved" | "denied" | null;
declare class RateLimiter {
    private readonly maxPerMinute;
    private timestamps;
    private readonly windowMs;
    constructor(maxPerMinute: number);
    /** True when a slot is free. Takes no slot: call record() once the message is accepted. */
    hasCapacity(): boolean;
    /** Takes a slot. */
    record(): void;
    canProceed(): boolean;
    reset(): void;
}
/**
 * Hand a message that is not a reply to a registered notification to the route that covers it. Returns false when
 * the switch is off or no route covers the message: the reply path then handles the message as before. A covering route
 * whose session has no pane drops the message with a warning (without its text) and returns true.
 */
export declare function routeInbound(message: InboundMessage, config: ReplyListenerDaemonConfig, cutoff: number | null): boolean;
/** A match whose route's session has a pane: the only kind of match a message is accepted into. */
type PanedMatch = RouteMatch & {
    paneId: string;
};
/**
 * The disposition of a message accepted into a route with a pane. Only a session route names its session: the latest
 * registry entry of a pane may belong to an earlier session in that pane, so a pane route leaves its waiting entry
 * to match by pane.
 */
export declare function routeDisposition(match: PanedMatch): InboundDisposition;
/**
 * Start the inbound loop of every active chat adapter that takes input. Each message is bound to its adapter and passed
 * to `handle` (handleAdapterMessage in the daemon). The loops run until `signal` aborts.
 */
export declare function startAdapterInbound(config: ReplyListenerDaemonConfig, state: ReplyListenerState, rateLimiter: RateLimiter, signal: AbortSignal, log: (message: string) => void, handle?: (message: InboundMessage, config: ReplyListenerDaemonConfig, state: ReplyListenerState, rateLimiter: RateLimiter) => Promise<InboundDisposition>): void;
/** @internal Exported for testing only. Forgets the cached bot identities and the outage records. */
export declare function resetBotIdentitiesForTests(): void;
/**
 * Inject the routed texts that are due. The activation of each conversation decides which texts go into its pane;
 * the rate limiter applies to every injection, as it does to replies.
 */
export declare function deliverRoutedMessages(config: ReplyListenerDaemonConfig, state: ReplyListenerState, rateLimiter: {
    canProceed(): boolean;
}): Promise<void>;
/**
 * Inject reply text into a tmux pane after verification and sanitization.
 *
 * Returns true if injection succeeded, false otherwise.
 */
export type ReplyInjectionStep = {
    kind: "literal";
    value: string;
} | {
    kind: "key";
    value: string;
};
/**
 * The first 50 characters of the injected reply for the daemon log. The reply is redacted before it is cut
 * (see redactedPreview), not after: a key that starts shortly before the cut would otherwise be logged as
 * a fragment that is too short to be recognized. It is also redacted before the escapes of sanitizeReplyInput
 * are added (see escapeReplyInput): they double every backslash, which turns `"a\"b"` into a quoted value
 * that ends after `a\\` and leaves `b` visible. What is typed into the pane is not changed.
 */
export declare function replyLogPreview(text: string, platform: string, config: Pick<ReplyListenerDaemonConfig, "includePrefix" | "maxMessageLength">): string;
export declare function buildReplyInjectionSteps(text: string, platform: string, config: Pick<ReplyListenerDaemonConfig, "includePrefix" | "maxMessageLength">, mapping?: Pick<SessionMapping, "event" | "askUserQuestionOptionCount" | "askUserQuestionAllowOther">): ReplyInjectionStep[];
export declare function sendReplyInjectionSteps(paneId: string, steps: ReplyInjectionStep[]): boolean;
/**
 * Inject a reply into a Herdr agent pane through the semantic agent surface.
 *
 * herdrSendPrompt types the sanitized text and submits it in one
 * submission-verified step (the literal + Enter pair the tmux path sends).
 * The ask-user-question Down/Enter menu walk is a tmux-keyboard artifact;
 * Herdr delivers the typed reply itself, which Claude's question UI accepts.
 */
export declare function injectReplyIntoHerdrPane(paneId: string, text: string, platform: string, config: ReplyListenerDaemonConfig, mapping?: SessionMapping): Promise<boolean>;
/**
 * True when a reply is exactly the /stop command, ignoring surrounding whitespace and letter case.
 * @internal Exported for testing only.
 */
export declare function isStopCommand(text: string): boolean;
/**
 * The confirmation sent back to the chat once a reply was delivered. A /stop that
 * interrupted the session is confirmed as such; every other reply keeps the injection text.
 * @internal Exported for testing only.
 */
export declare function replyConfirmationText(text: string): string;
/**
 * Send Escape to the session in a pane, which interrupts the current response or tool call.
 * Herdr panes go through the agent surface; tmux panes through send-keys.
 */
export declare function sendInterruptToPane(paneId: string): Promise<boolean>;
/**
 * Deliver one reply to the pane of its session; true when it reached the pane.
 * @internal Exported for testing only.
 */
export declare function injectReply(paneId: string, text: string, platform: string, config: ReplyListenerDaemonConfig, mapping?: SessionMapping): Promise<boolean>;
/**
 * The platforms the poll cycle and the Slack listener act on, under the same conditions. Feishu and X are
 * included so that the daemon exits 1 only when every poller failed, not when the platforms above did.
 * @internal Exported for testing only.
 */
export declare function configuredPlatforms(config: ReplyListenerDaemonConfig): StartupPlatform[];
/**
 * Poll Discord for new replies and inject them.
 */
export declare function pollDiscord(config: ReplyListenerDaemonConfig, state: ReplyListenerState, rateLimiter: RateLimiter): Promise<void>;
/**
 * Poll Telegram for new replies and inject them.
 * Uses httpsRequest with family:4 to match sendTelegram() pattern.
 */
export declare function pollTelegram(config: ReplyListenerDaemonConfig, state: ReplyListenerState, rateLimiter: RateLimiter): Promise<void>;
/**
 * Poll the Feishu or Lark group for replies and inject them.
 *
 * A reply is taken only from an authorized open_id, only when it mentions the bot, and only when it replies
 * to a message the session registry maps to a pane (platform "feishu"). The first run sets the cursor to now
 * and injects nothing from history.
 *
 * @internal Exported for testing only.
 */
export declare function pollFeishu(config: ReplyListenerDaemonConfig, state: ReplyListenerState, rateLimiter: RateLimiter): Promise<void>;
/**
 * The state a daemon starts from: the saved state, or a fresh one, with this process as the pid. Failures saved by
 * an earlier run describe credentials that may since have been fixed, so they are cleared here.
 * @internal Exported for testing only.
 */
export declare function resumeDaemonState(saved: ReplyListenerState | null): ReplyListenerState;
/**
 * Record this daemon's own start identity in its state and PID record. The parent
 * records it asynchronously and may exit first, and the poll loop rewrites the state
 * from its own copy on every tick, which would drop an identity written later.
 * @internal Exported for testing only.
 */
export declare function recordDaemonStartIdentity(state: ReplyListenerState): Promise<void>;
/**
 * Main daemon polling loop
 */
/**
 * Starts the Discord voice channel when both switches are on and a bot token is set. Resolves with the session, or with
 * null when the channel stays off or fails to start. A start failure is logged and never ends the poll loop. The
 * channel's own log lines (speech recognition, /vc) go to the same log, not to the stderr of the detached daemon.
 */
export declare function startDiscordVoiceChannel(discordBotToken: string | undefined, authorizedDiscordUserIds: string[], env: NodeJS.ProcessEnv, logMessage: (message: string) => void): Promise<DiscordVoiceSession | null>;
declare function pollLoop(): Promise<void>;
/**
 * Start the reply listener daemon.
 *
 * Forks a daemon process that derives its config from getNotificationConfig().
 * OMC_* env vars are forwarded so the daemon can read both file and env config.
 *
 * Idempotent: if daemon is already running, returns success.
 *
 * @param config - Daemon config (used only for validation, daemon reads config independently)
 */
export declare function startReplyListener(_config: ReplyListenerDaemonConfig): DaemonResponse;
/** Stop only the exact live listener generation; never signal a reused PID. */
export declare function stopReplyListener(): Promise<DaemonResponse>;
/**
 * Get daemon status
 */
export declare function getReplyListenerStatus(): DaemonResponse;
/**
 * Validate and process an incoming Slack WebSocket message before session injection.
 *
 * This function is the security gate for Slack Socket Mode messages.
 * All Slack messages MUST pass through this function before reaching injectReply().
 *
 * Validation steps:
 * 1. Slack message validation (envelope, signing secret, connection state)
 * 2. Rate limiting
 * 3. Session registry lookup
 * 4. Pane verification and injection
 *
 * @param rawMessage - Raw WebSocket message string
 * @param connectionState - Slack connection state tracker
 * @param paneId - Target tmux pane ID (from session registry lookup by caller)
 * @param config - Daemon configuration
 * @param state - Daemon state (mutated: errors/messagesInjected counters)
 * @param rateLimiter - Rate limiter instance
 * @param signature - Slack request signature header (x-slack-signature)
 * @param timestamp - Slack request timestamp header (x-slack-request-timestamp)
 * @returns Object with injection result and validation details
 */
export declare function processSlackSocketMessage(rawMessage: string, connectionState: SlackConnectionStateTracker, paneId: string | null, config: ReplyListenerDaemonConfig, state: ReplyListenerState, rateLimiter: RateLimiter, signature?: string, timestamp?: string): Promise<{
    injected: boolean;
    validation: SlackValidationResult;
}>;
export { SlackConnectionStateTracker } from "./slack-socket.js";
export type { SlackValidationResult } from "./slack-socket.js";
export { RateLimiter };
export { pollLoop };
