/**
 * Notification System Types
 *
 * Defines types for the multi-platform lifecycle notification system.
 * Supports Discord, Telegram, Slack, and generic webhooks across
 * session lifecycle events (start, stop, end, ask-user-question).
 */

import type { RefusalScope, RetryHint } from "./send-failure.js";

/** Verbosity levels for notification filtering (ordered most to least verbose) */
export type VerbosityLevel = "verbose" | "agent" | "session" | "minimal";

/** Events that can trigger notifications */
export type NotificationEvent =
  | "session-start"
  | "session-end"
  | "session-idle"
  | "session-stop"
  | "turn-failed"
  | "ask-user-question"
  | "agent-call"
  | "approval-request"
  | "escalation"
  | "compact-start"
  | "human-ask"
  | "cron-output"
  | "agent-stuck"
  | "script-message"
  | "git-commit"
  | "git-branch"
  | "tmux-stale"
  | "tmux-keyword"
  | "github-pr"
  | "github-run"
  | "github-status"
  | "ws-event"
  | "deploy-drift";

/** Notification platform id: a built-in platform or an adapter registered under platforms/ */
export type NotificationPlatform = string;

/** Discord webhook configuration */
export interface DiscordNotificationConfig {
  enabled: boolean;
  /** Discord webhook URL */
  webhookUrl: string;
  /** Optional username override for the webhook bot */
  username?: string;
  /** Optional mention to prepend to messages (e.g. "<@123456>" for user, "<@&789>" for role) */
  mention?: string;
  /** Tags put above the session-end message, e.g. "@here", "role:123" (migrated from the legacy stopHookCallbacks tagList) */
  tagList?: string[];
}

/** Discord Bot API configuration (bot token + channel ID) */
export interface DiscordBotNotificationConfig {
  enabled: boolean;
  /** Discord bot token (or env var: OMC_DISCORD_NOTIFIER_BOT_TOKEN) */
  botToken?: string;
  /** Channel ID to send messages to (or env var: OMC_DISCORD_NOTIFIER_CHANNEL) */
  channelId?: string;
  /** Optional mention to prepend to messages (e.g. "<@123456>" for user, "<@&789>" for role) */
  mention?: string;
}

/** Telegram platform configuration */
export interface TelegramNotificationConfig {
  enabled: boolean;
  /** Telegram bot token */
  botToken: string;
  /** Chat ID to send messages to */
  chatId: string;
  /** Parse mode: Markdown or HTML (default: Markdown) */
  parseMode?: "Markdown" | "HTML";
  /** Tags put above the session-end message, e.g. "@alice" (migrated from the legacy stopHookCallbacks tagList) */
  tagList?: string[];
}

/** Slack platform configuration */
export interface SlackNotificationConfig {
  enabled: boolean;
  /** Slack incoming webhook URL */
  webhookUrl: string;
  /** Optional channel override */
  channel?: string;
  /** Optional username override */
  username?: string;
  /** Optional mention to prepend to messages (e.g. "<@U12345678>" for user, "<!subteam^S12345>" for group, "<!channel>" / "<!here>" / "<!everyone>") */
  mention?: string;
  /** Slack signing secret for verifying incoming WebSocket/Events API messages */
  signingSecret?: string;
}

/** Slack Bot API configuration (Socket Mode for inbound, Web API for outbound) */
export interface SlackBotNotificationConfig {
  enabled: boolean;
  /** Slack app-level token for Socket Mode (xapp-...) */
  appToken?: string;
  /** Slack bot token for Web API (xoxb-...) */
  botToken?: string;
  /** Channel ID for sending messages and listening */
  channelId?: string;
  /** Optional mention to prepend to messages */
  mention?: string;
  /** Longest text in one Slack message, read only when OMC_CHANNEL_MEDIA=1; at least 1000 (default 8000) */
  textChunkLimit?: number;
}

/** Feishu / Lark bot configuration (app credentials, one group chat; enabled only with OMC_FEISHU=1) */
export interface FeishuNotificationConfig {
  enabled: boolean;
  /** App ID (or env var: OMC_FEISHU_APP_ID) */
  appId?: string;
  /** App secret (or env var: OMC_FEISHU_APP_SECRET) */
  appSecret?: string;
  /** Group chat ID, oc_... (or env var: OMC_FEISHU_CHAT_ID) */
  chatId?: string;
  /** "feishu" (open.feishu.cn) or "lark" (open.larksuite.com); default "feishu" */
  domain?: "feishu" | "lark";
  /** Open IDs (ou_...) allowed to inject replies; empty rejects all (or env var: OMC_FEISHU_AUTHORIZED_OPEN_IDS) */
  authorizedOpenIds?: string[];
  /** Optional text prepended to messages */
  mention?: string;
}

/** Generic webhook configuration */
export interface AskUserQuestionOption {
  label: string;
  value?: string;
  description?: string;
}

export interface AskUserQuestionPrompt {
  question: string;
  header?: string;
  options: AskUserQuestionOption[];
  allowOther?: boolean;
  otherLabel?: string;
  multiSelect?: boolean;
}

export interface WebhookNotificationConfig {
  enabled: boolean;
  /** Webhook URL (POST with JSON body) */
  url: string;
  /** Optional custom headers */
  headers?: Record<string, string>;
  /** Optional HTTP method override (default: POST) */
  method?: "POST" | "PUT";
  /**
   * Request body as a JSON object. Its strings take the event's variables, for example {{projectName}} or
   * {{#if reason}}...{{/if}}; numbers and booleans stay as written. Without it the body is the fixed field set.
   */
  bodyTemplate?: Record<string, unknown>;
  /**
   * Name of the environment variable that holds the HMAC secret for the
   * X-Hub-Signature-256 header (OMC_NOTIFY_OUTBOX=1 only). The secret itself is never stored in the config.
   */
  secretEnv?: string;
  /** Queue failed deliveries for a later retry (OMC_NOTIFY_OUTBOX=1 only). Default true; false disables the queue for this webhook. */
  retry?: boolean;
}

/** Platform config union */
export type PlatformConfig =
  | DiscordNotificationConfig
  | DiscordBotNotificationConfig
  | TelegramNotificationConfig
  | SlackNotificationConfig
  | SlackBotNotificationConfig
  | FeishuNotificationConfig
  | WebhookNotificationConfig;

/** Per-event notification configuration */
export interface EventNotificationConfig {
  /** Whether this event triggers notifications */
  enabled: boolean;
  /** Platform overrides for this event (inherits from top-level if not set) */
  discord?: DiscordNotificationConfig;
  "discord-bot"?: DiscordBotNotificationConfig;
  telegram?: TelegramNotificationConfig;
  slack?: SlackNotificationConfig;
  "slack-bot"?: SlackBotNotificationConfig;
  feishu?: FeishuNotificationConfig;
  webhook?: WebhookNotificationConfig;
}

/** Relay connector the agent sends through (OMC_RELAY=1). The secret is not here: enrollment stores it in a 0600 file. */
export interface RelayAdapterConfig {
  /** Connector base URL: https, or plain http to a loopback literal */
  url: string;
  /** Platform the connector sends to: telegram (default), discord or slack */
  platform?: string;
  /** Chat, channel or user id on that platform; empty means the connector's own default */
  target?: string;
}

/** Top-level notification configuration (stored in .omc-config.json) */
export interface NotificationConfig {
  /** Global enable/disable for all notifications */
  enabled: boolean;

  /** Settings of adapters under platforms/ that need more than their environment switch */
  adapters?: {
    relay?: RelayAdapterConfig;
  };

  /** Verbosity level controlling which events fire and tmux tail inclusion */
  verbosity?: VerbosityLevel;

  /** Number of tmux pane lines to capture for notification tail content */
  tmuxTailLines?: number;

  /** Default platform configs (used when event-specific config is not set) */
  discord?: DiscordNotificationConfig;
  "discord-bot"?: DiscordBotNotificationConfig;
  telegram?: TelegramNotificationConfig;
  slack?: SlackNotificationConfig;
  "slack-bot"?: SlackBotNotificationConfig;
  feishu?: FeishuNotificationConfig;
  webhook?: WebhookNotificationConfig;

  /** Per-event configuration */
  events?: {
    "session-start"?: EventNotificationConfig;
    /** Sent only when explicitly enabled: the session continues after a Stop hook. */
    "session-stop"?: EventNotificationConfig;
    /** Sent only when explicitly enabled: the turn ends in a failure (StopFailure hook). */
    "turn-failed"?: EventNotificationConfig;
    "session-end"?: EventNotificationConfig;
    "session-idle"?: EventNotificationConfig;
    "ask-user-question"?: EventNotificationConfig;
    "agent-call"?: EventNotificationConfig;
    "approval-request"?: EventNotificationConfig;
    escalation?: EventNotificationConfig;
    "compact-start"?: EventNotificationConfig;
    "human-ask"?: EventNotificationConfig;
    "cron-output"?: EventNotificationConfig;
    /** Sent only when explicitly enabled: a report_stuck call (OMC_REPORT_STUCK=1). */
    "agent-stuck"?: EventNotificationConfig;
    "script-message"?: EventNotificationConfig;
    "git-commit"?: EventNotificationConfig;
    "git-branch"?: EventNotificationConfig;
    "tmux-stale"?: EventNotificationConfig;
    "tmux-keyword"?: EventNotificationConfig;
    "github-pr"?: EventNotificationConfig;
    "github-run"?: EventNotificationConfig;
    "github-status"?: EventNotificationConfig;
    "ws-event"?: EventNotificationConfig;
    "deploy-drift"?: EventNotificationConfig;
  };
}

/** Payload sent with each notification */
export interface NotificationPayload {
  /** The event that triggered this notification */
  event: NotificationEvent;
  /** Session identifier */
  sessionId: string;
  /** Caller-supplied event identifier; the event ledger dedupes on it when set. No production caller sets it yet. */
  eventId?: string;
  /** Pre-formatted message text */
  message: string;
  /** ISO timestamp */
  timestamp: string;
  /** Current tmux session name (if in tmux) */
  tmuxSession?: string;
  /** Project directory path */
  projectPath?: string;
  /** Basename of the project directory */
  projectName?: string;
  /** Active OMC modes during this session */
  modesUsed?: string[];
  /** Context summary of what was done */
  contextSummary?: string;
  /** Text of the last assistant reply (session-idle, shown only at a verbosity that includes the pane tail) */
  lastAssistantMessage?: string;
  /** Session duration in milliseconds */
  durationMs?: number;
  /** Number of agents spawned */
  agentsSpawned?: number;
  /** Number of agents completed */
  agentsCompleted?: number;
  /** Stop/end reason */
  reason?: string;
  /** Active mode name (for stop events) */
  activeMode?: string;
  /** Current iteration (for stop events) */
  iteration?: number;
  /** Max iterations (for stop events) */
  maxIterations?: number;
  /** Trigger of a compaction (compact-start), as the host reports it */
  compactTrigger?: "manual" | "auto";
  /** Approval-gate correlation for approval-request events */
  approval?: {
    /** Absolute runs root holding the run directory */
    runsRoot: string;
    /** Graph run id */
    runId: string;
    /** Activation id of the pending approval */
    activationId: string;
  };
  /**
   * Subject of an open question, with the chat queue on: the chat messages sent for it are recorded under it, and an answer
   * edits them. Set by the caller; notify() takes ask:<sessionId> for ask-user-question and approval:<runId>:<activationId>
   * for an approval when the caller names none.
   */
  subject?: string;
  /** Question text (for ask-user-question events) */
  question?: string;
  /** Structured AskUserQuestion prompts/options preserved from tool input */
  askUserQuestionPrompts?: AskUserQuestionPrompt[];
  /** Incomplete task count */
  incompleteTasks?: number;
  /** tmux pane ID for reply injection target */
  tmuxPaneId?: string;
  /** Agent name for agent-call events (e.g., "executor", "architect") */
  agentName?: string;
  /** Agent type for agent-call events (e.g., "oh-my-claudecode:executor") */
  agentType?: string;
  /** Output of a scheduled cron script (for cron-output events) */
  cronOutput?: string;
  /** Category and detail of an agent-stuck event (report_stuck) */
  stuckReport?: { category: string; detail: string };
  /** Captured tmux pane content (last N lines) */
  tmuxTail?: string;
  /** Max meaningful lines to display from tmux tail */
  maxTailLines?: number;
  /** Reply channel name (from OPENCLAW_REPLY_CHANNEL env var) */
  replyChannel?: string;
  /** Reply target (from OPENCLAW_REPLY_TARGET env var) */
  replyTarget?: string;
  /** Reply thread ID (from OPENCLAW_REPLY_THREAD env var) */
  replyThread?: string;
}

/** Named notification profiles (keyed by profile name) */
export type NotificationProfilesConfig = Record<string, NotificationConfig>;

/** Result of a notification send attempt */
export interface NotificationResult {
  platform: NotificationPlatform;
  success: boolean;
  error?: string;
  /** Every message id of a split message that went out, set by the chunked senders; a partial result keeps the sent parts. */
  messageIds?: string[];
  messageId?: string; // NEW: platform message ID for reply correlation
  /** Chat thread the message started, where the platform has one: a reply in that thread replies to the message. */
  threadId?: string;
  /** Set on a failed send that may be repeated: whether the message went out, and the unsent parts of a split message. A part refusal that leaves parts after it unsent carries this too, next to `refusal`. */
  retry?: RetryHint;
  /** Set on a failed send the chat refused for good: whether the refusal covers this part only or the whole chat. A part refusal of a split message may come with `retry` for the parts after it. */
  refusal?: RefusalScope;
  /** Set when the chat queue took the message, or the parts of it after a refused part, for a later try: accepted for delivery, not yet delivered. */
  queued?: boolean;
  /** Text the last sent part went out with, without the parse-mode escapes of the task label: the whole text, or the last part of a split message. Set on success only. */
  lastText?: string;
}

/** Result of dispatching notifications for an event */
export interface DispatchResult {
  event: NotificationEvent;
  results: NotificationResult[];
  /** Whether at least one notification was sent successfully */
  anySuccess: boolean;
}

/** Reply injection configuration */
export interface ReplyConfig {
  enabled: boolean;
  /** Set on the daemon config when reply listening is off and only the relay inbound runs (getReplyListenerConfig). */
  relayOnly?: boolean;
  /** Polling interval in milliseconds (default: 3000) */
  pollIntervalMs: number;
  /** Maximum message length (default: 500) */
  maxMessageLength: number;
  /** Rate limit: max messages per minute (default: 10) */
  rateLimitPerMinute: number;
  /** Include visual prefix like [reply:discord] (default: true) */
  includePrefix: boolean;
  /** Authorized Discord user IDs (REQUIRED for Discord, empty = Discord disabled) */
  authorizedDiscordUserIds: string[];
  /** Authorized Telegram user IDs; a sender outside this list is rejected (fail-closed when empty) */
  authorizedTelegramUserIds?: string[];
  /** Authorized Slack user IDs (empty = all channel users allowed) */
  authorizedSlackUserIds: string[];
  /** Largest inbound file in megabytes, read only when OMC_CHANNEL_MEDIA=1 (default 20) */
  mediaMaxMb?: number;
  /** Chat routes for messages that are not replies (read only when OMC_REPLY_ROUTES=1) */
  routes?: ReplyRoute[];
  /** Rooms (platform:chat): recorded for room_events, never injected; read only when OMC_ROOM_EVENTS=1 and OMC_REPLY_ROUTES=1 */
  rooms?: string[];
  /** X mention adapter; undefined unless notifications.reply.x.enabled is true */
  x?: XReplyConfig;
}

/** Renewal of the X access token with its refresh token (OAuth 2.0 user tokens live about 2 hours). */
export interface XRefresh {
  /** Refresh token from the authorization that granted offline.access; X replaces it at each renewal */
  refreshToken: string;
  /** OAuth2 client id of the X app, sent with each renewal */
  clientId: string;
  /** Client secret of a confidential app, sent as HTTP Basic with each renewal */
  clientSecret?: string;
}

/** X (Twitter) mention adapter: answers mentions of the bot account from its allowFrom authors. */
export interface XReplyConfig {
  enabled: true;
  /** Numeric id of the bot account whose mentions are read */
  botUserId: string;
  /** OAuth2 user access token (tweet.read, tweet.write, users.read, offline.access) */
  accessToken: string;
  /** Renews the access token after a 401; undefined when notifications.reply.x.refreshToken is not set */
  refresh?: XRefresh;
  /** Numeric author ids answered with the agent in the owner working directory */
  allowFrom: string[];
  /** Maximum reads of the mentions endpoint per day */
  dailyReadLimit: number;
  /** Guest mode: a read-only agent answers other authors, a few times a day per author */
  guests: { enabled: boolean; perAuthorPerDay: number };
  /** Time between two polls of the mentions */
  pollIntervalMs: number;
}

/** A chat route: messages in a listed chat that are not replies go to its pane or session. */
export interface ReplyRoute {
  platform: string;
  /** Feishu/Lark only: the app whose chat this route reads; one enabled route per app and chat */
  appId?: string;
  /** Telegram chat id, Discord channel id, Slack channel id or Feishu chat id */
  chat: string;
  /** Telegram forum topic, Discord thread or Slack thread id */
  thread?: string;
  /** Exactly one of: a pane id, or a session id resolved to the pane of its latest registry entry */
  target: { pane?: string; session?: string };
  /** chat: one conversation per chat; thread: one per thread; sender: one per thread and sender */
  scope: "chat" | "thread" | "sender";
  /** Sender ids allowed to write into the route. The first id is the owner who may change activation. */
  allowFrom: string[];
  activation: "mention" | "always";
  /** Regular expressions (source strings) that count as a mention in a conversation */
  mentionPatterns: string[];
  /** Messages kept for context while waiting for a mention */
  historyLimit: number;
  /** Maximum length of one injected text */
  maxInjectChars: number;
  /** auto: injected as the route says; message_tool: a room, recorded for room_events and never injected */
  visibleReplies: "auto" | "message_tool";
}
