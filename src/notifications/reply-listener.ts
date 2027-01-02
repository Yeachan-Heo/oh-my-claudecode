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

import { childEnv } from "../utils/windows-search.js";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  unlinkSync,
  chmodSync,
  statSync,
  appendFileSync,
  renameSync,
} from "fs";
import { tmpdir } from "os";
import { dirname, join } from "path";
import { homedir, hostname } from "os";
import { fileURLToPath, pathToFileURL } from "url";
import { spawn, type ChildProcess } from "child_process";
import { randomUUID } from "crypto";
import { quoteForCmd, tmuxExec } from "../cli/tmux-utils.js";
import { request as httpsRequest } from "https";
import { resolveDaemonModulePath } from "../utils/daemon-module-path.js";
import { getGlobalOmcStatePath, getGlobalOmcStateRoot } from "../utils/paths.js";
import { projectOmcRoot } from "../lib/worktree-paths.js";
import {
  loadsInChild,
  nextDaemonCode,
  RUNNING_VERSION,
  rejectDaemonCode,
  SERVICE_BUSY_EXIT,
  SERVICE_RESTART_EXIT,
  serviceUpdate,
  watchSuccessor,
} from "../lib/daemon-code.js";
import { acquireFileLockSync, releaseFileLockSync, type FileLockHandle } from "../lib/file-lock.js";
import {
  capturePaneContent,
  sendToPane,
  sendToPaneOutcome,
  isTmuxAvailable,
  listTmuxPanesStrict,
  providerRunningInPaneAsync,
  type PaneSendOutcome,
} from "../features/rate-limit-wait/tmux-detector.js";
import {
  captureHerdrWorkerPane,
  HerdrError,
  herdrSendKey,
  herdrSendPrompt,
  isHerdrWorkerAlive,
} from "../team/herdr-session.js";
import { isHerdrPaneId, resolveTeamMultiplexer, tmuxFormatEscape } from "../team/tmux-session.js";
import { getCurrentHerdrPaneId } from "./tmux.js";
import { CHANNEL_TICK_MS, createDaemonChannelStream, parseChannelStreamFlags } from "./channel-stream.js";
import { ensureChatWorker } from "./chat-outbox.js";
import { busyChatCount } from "./chat-state.js";
import {
  loadAllMappings,
  lookupByMessageId,
  lookupBySessionId,
  lockRegistryIfEmpty,
  removeMessagesByPane,
  pruneStale,
  type SessionMapping,
} from "./session-registry.js";
import {
  addressee,
  batchKey,
  ChatActivation,
  debounceMsFromEnv,
  InboundBatcher,
  parseRouteRecipient,
  rememberedRecipient,
  resolveRoute,
  toBatch,
  type Consideration,
  type InboundBatch,
  type InboundMessage,
  type Injection,
  type InterruptingStop,
  type RouteMatch,
  type RouteRecipient,
  type TaskRecipient,
} from "./inbound-router.js";
import { appendRoomEvent, roomsDir } from "./room-events.js";
import { pollXMentions } from "./x-poll.js";
import {
  type AdapterMessageOutcome,
  adapterMessageKey,
  bindMessageToAdapter,
  decideAdapterMessage,
  MessageDeduper,
  recordAdapterMessage,
  senderAllowed,
} from "./platforms/inbound.js";
import {
  chatAdapter,
  isAdapterActivated,
  platformAdapter,
  platformAdapters,
  type InboundDisposition,
  type InboundHandler,
  type PromptOutcome,
} from "./platforms/registry.js";
import { groupPersonaEnabled, handleChatMessage, personaOptionsFor } from "./group-persona.js";
import { runDueChannelJobs } from "./channel-cron.js";
import { PROVIDER_AUTH_ENV, takeProviderAuthEnv } from "./headless-runner.js";
import { durableInbound, isAdapterInboundPayload } from "./platforms/durable-inbound.js";
import { recordSenderUse, requestPairing } from "./platforms/pairing.js";
import { channelOpsEnabled, ingressQueuePath } from "./channel-state.js";
import {
  drainIngress,
  openIngressQueue,
  type DeliveryOutcome,
  type IngressQueue,
} from "./ingress-queue.js";
import { noteFollowThroughMessage, noteFollowThroughText } from "../features/commitments/inbox.js";
import { followThroughEnabled, type FollowThroughPolicy } from "../features/commitments/store.js";
import {
  recordStartupFailure,
  startupVerdict,
  type StartupFailure,
  type StartupPlatform,
} from "./startup-failures.js";
import {
  lookupSlackUserName,
  observeContact,
  scheduleLabelLookup,
  type ContactSighting,
} from "./observed-contacts.js";
import { writeApprovalDecision } from "../graph/runtime/remote-approval.js";
import { larkRouteName, captureItem, markProcessing, readItem, reactProcessing } from "./lark-inbox.js";
import { larkProviderEnabled } from "./lark-profiles.js";
import {
  feishuMessageFromEvent,
  startLarkEventConsumer,
  type LarkConsumerHandle,
} from "./lark-consume.js";
import { GATE_CLOSED_TEXT, handleCardAction, patchDecidedElsewhereCard, patchGateClosedCard, patchResultCard, type ApprovalDecision } from "./lark-cards.js";
import { listPendingApprovals } from "../graph/runtime/remote-approval.js";
import { assertSafeContainedFileName } from "../graph/runtime/safe-fs.js";
import { transcribe } from "../voice/stt.js";
import { getSecurityConfig } from "../lib/security-config.js";
import { isLoopbackJevEndpoint } from "../../scripts/lib/jev-endpoint.mjs";
import { offRecordMarkerExists } from "../../scripts/lib/off-record-gate.mjs";
import {
  locationFromTelegram,
  locationPart,
  type TelegramLocationParts,
} from "./inbound-location.js";
import {
  ATTACHMENT_DOWNLOAD_TIMEOUT_MS,
  attachmentPlaceholder,
  channelMediaEnabled,
  discordInboundFiles,
  mediaLimitBytes,
  messageLead,
  renderInboundParts,
  slackInboundFiles,
  type DiscordAttachment,
  type InboundFile,
  type SlackFile,
} from "./inbound-media.js";
import {
  downloadTelegramFile,
  runFfmpeg,
  VOICE_MAX_BYTES,
  VOICE_MAX_SECONDS,
} from "./telegram-voice.js";

import type { NotificationConfig, ReplyConfig, ReplyRoute, XReplyConfig } from "./types.js";
import type { DiscordVoiceSession } from "../meetings/discord-voice.js";
import {
  defaultChannelHttp,
  discordDestination,
  slackDestination,
  telegramDestination,
  type ChannelDestination,
} from "./channel-transports.js";
import { runChannelAction } from "./channel-actions.js";
import {
  INJECTION_REACTIONS,
  POINTER_WAIT_MS,
  PhaseReactor,
  followTurnPhases,
  reactionEmoji,
  waitForPointerProgressPath,
  type ReactionPlatform,
} from "./phase-reactions.js";
import { getReplyConfig, getReplyListenerConfig, parseMentionAllowedMentions } from "./config.js";
import {
  replyFilePart,
  replyTextFileEnabled,
  saveReplyText,
  stripControlChars,
} from "./reply-text-file.js";
import { loadSecretsHelper } from "./secrets-helper.js";
import { keyShapesEnabled, redactedPrefix, redactedPreview, redactTokens } from "./redact.js";
import { paneAcceptsReply } from "../team/pane-readiness.js";
import { PANE_INPUT_BUSY, withPaneInputLock } from "../team/pane-input-lock.js";
import { INGRESS_MAX_ATTEMPTS } from "./ingress-queue.js";
import { fileRefusalText, NO_PROJECT_REFUSAL } from "./media-classify.js";
import {
  getProcessStartIdentity,
  getProcessStartIdentitySync,
  isProcessAlive,
  isProcessIdentityLive,
  terminateOwnedProcessTree,
} from "../platform/index.js";
import {
  FeishuApiError,
  readMessage as readFeishuMessage,
  getTenantToken,
  invalidateTenantToken,
  listMessages,
  sendText as sendFeishuText,
  replyText as replyFeishuText,
  type FeishuDomain,
  type FeishuMessage,
} from "./feishu.js";
import {
  validateSlackMessage,
  replySlackThread,
  SlackConnectionStateTracker,
  type SlackValidationResult,
} from "./slack-socket.js";
import {
  activeTasks,
  chatSessionsEnabled,
  chatTasksPath,
  findChatTaskRecord,
  readChatTasks,
  selectedChatTask,
  type ChatTask,
  type ChatTaskKey,
  type TaskPaneState,
} from "./chat-tasks.js";
import {
  launchChatTask,
  parseSessionCommand,
  refuseDeadTask,
  runSessionCommand,
  type SessionCommand,
  type SessionCommandDeps,
} from "./chat-session-commands.js";

// ESM compatibility: __filename is not available in ES modules
const __filename = fileURLToPath(import.meta.url);

// ============================================================================
// Constants and Types
// ============================================================================

/** Restrictive file permissions (owner read/write only) */
const SECURE_FILE_MODE = 0o600;

/** Maximum log file size before rotation (1MB) */
const MAX_LOG_SIZE_BYTES = 1 * 1024 * 1024;

/**
 * Allowlist of environment variables safe to pass to daemon child process.
 * This prevents leaking sensitive variables like ANTHROPIC_API_KEY, GITHUB_TOKEN, etc.
 * OMC_* notification env vars are forwarded so the daemon can call getNotificationConfig().
 */
const DAEMON_ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "USERPROFILE",
  "USER",
  "USERNAME",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TMUX",
  "TMUX_PANE",
  "HERDR_PANE_ID",
  "HERDR_BIN_PATH",
  "OMC_CHANNEL_STREAM",
  "OMC_CHANNEL_TYPING_INTERVAL_S",
  "TMPDIR",
  "TMP",
  "TEMP",
  "XDG_RUNTIME_DIR",
  "XDG_DATA_HOME",
  "XDG_CONFIG_HOME",
  // Same notify state root as `omc notify pair approve`, which resolves it from these variables.
  "XDG_STATE_HOME",
  "OMC_HOME",
  "CLAUDE_CONFIG_DIR",
  "SHELL",
  "NODE_ENV",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "http_proxy",
  "https_proxy",
  "NO_PROXY",
  "no_proxy",
  "SystemRoot",
  "SYSTEMROOT",
  "windir",
  "COMSPEC",
] as const;

/**
 * Provider credentials the X agent needs to run `claude`, with the base URL they are sent to: a token for a gateway must
 * not go to the default address, so the URL travels with it. The daemon gets them only when reply.x is enabled, and they
 * reach only the X agent's runs (see takeAgentCredentials), never the other children of the daemon. The guest runs of
 * the X adapter drop the base URL (x-poll isolatedEnv).
 */
const AGENT_CREDENTIAL_KEYS = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
] as const;

/**
 * Takes the provider credentials out of the daemon's environment and returns them. No child of the daemon inherits them
 * from its environment; they are never logged or saved.
 * @internal Exported for testing only.
 */
export function takeAgentCredentials(): Record<string, string> {
  const credentials: Record<string, string> = {};
  for (const key of AGENT_CREDENTIAL_KEYS) {
    const value = process.env[key];
    if (value !== undefined) credentials[key] = value;
    delete process.env[key];
  }
  return credentials;
}

/** Default paths */
const DEFAULT_STATE_DIR = getGlobalOmcStateRoot();
const PID_FILE_PATH = join(DEFAULT_STATE_DIR, "reply-listener.pid");
const STATE_FILE_PATH = join(DEFAULT_STATE_DIR, "reply-listener-state.json");
const LOG_FILE_PATH = join(DEFAULT_STATE_DIR, "reply-listener.log");
/** Held while a listener starts or moves to newer code, so only one of them launches a listener at a time. */
const START_LOCK_PATH = join(DEFAULT_STATE_DIR, "reply-listener-start.lock");
/** The start lock is taken at once from an owner that is dead; a live owner keeps it whatever the age of the lock. */
const START_LOCK_OPTIONS = { staleLockMs: 0, incompleteGraceMs: 30_000 } as const;
/** The start lock a handoff holds, so a shutdown during the handoff can release it. */
let handoffLock: FileLockHandle | null = null;
/** How long a handoff waits for the listener to go idle, and how often it checks. */
const HANDOFF_QUIET_MS = 10_000;
const HANDOFF_QUIET_STEP_MS = 250;
/** How long a one-time replacement waits for the start lock, and for the old listener to exit. */
const REPLACE_LOCK_WAIT_MS = 10_000;
const REPLACE_EXIT_MS = 5_000;
/** How long a one-time replacement waits for the successor's start identity to be recorded. */
const REPLACE_IDENTITY_WAIT_MS = 5_000;
/** How often a replacement retries the start lock and checks whether the old listener has exited. */
const REPLACE_STEP_MS = 100;

/** Whether the listener may move to newer installed code; the same switch as in lib/daemon-code. */
function handoffEnabled(): boolean {
  return process.env.OMC_DAEMON_HANDOFF === "1";
}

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
  /** Feishu message IDs the realtime consumer or a history read handled, newest last and bounded: a restart does not handle them again */
  feishuHandledMessageIds?: string[];
  messagesInjected: number;
  errors: number;
  lastError?: string;
  /** Unique per-launch generation used to reject stale PID/state pairs. */
  generation?: string;
  /** Platform-provided start identity that prevents PID-reuse signalling. */
  processStartIdentity?: string;
  /** The OMC version the listener runs. Written only while OMC_DAEMON_HANDOFF=1; a listener without it runs older code. */
  version?: string;
  /** Set when a one-time replacement stopped the old listener and no successor started: the next start takes over the cursors on disk. */
  replacementFailed?: boolean;
  /** The last Telegram voice message delivered to a session; enables voice replies to that session for 10 minutes. */
  voiceOrigin?: VoiceOrigin;
  /** Platforms that refused their credentials at startup (OMC_CHANNELS_OPS=1). */
  startupFailures?: StartupFailure[];
  /** Chats the channel stream writes text blocks to, as `<platform>|<target>`; empty unless OMC_CHANNEL_STREAM has blocks. */
  streamBlockTargets?: string[];
}

/** When a Telegram voice message reached a session (ISO time), and which session it was. */
export interface VoiceOrigin {
  at: string;
  sessionId: string;
}

/** Daemon configuration (written to state file) */
export interface ReplyListenerDaemonConfig extends ReplyConfig {
  // Bot tokens stored here (0600 file), NOT in env vars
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
  /** Authorized Telegram user IDs for reply injection (fail-closed when empty) */
  authorizedTelegramUserIds?: string[];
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

// ============================================================================
// Utility Functions
// ============================================================================

/**
 * Create a minimal environment for daemon child processes.
 * Only includes allowlisted variables to prevent credential leakage.
 * @internal Exported for testing only.
 */
export function createMinimalDaemonEnv(xEnabled = false, relayOnly = false): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  // The group persona runs `claude`, which needs the provider login. The daemon takes these keys at start, so they
  // reach the persona runs only and no other child of the daemon. A relay-only daemon runs no persona, so it takes none.
  if (!relayOnly && groupPersonaEnabled()) {
    for (const key of PROVIDER_AUTH_ENV) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
  }
  for (const key of DAEMON_ENV_ALLOWLIST) {
    if (process.env[key] !== undefined) {
      env[key] = process.env[key];
    }
  }
  // The provider credentials reach the daemon only for its X agent, so only when reply.x is enabled.
  if (xEnabled) {
    for (const key of AGENT_CREDENTIAL_KEYS) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
  }
  // Forward OMC_* env vars so the daemon can call getNotificationConfig()
  for (const key of Object.keys(process.env)) {
    if (key.startsWith('OMC_')) {
      env[key] = process.env[key];
    }
  }
  // A listener started from here is not a service run: the service markers stay out of its environment.
  for (const key of ["OMC_SERVICE", "OMC_SERVICE_NAME", "OMC_SERVICE_LAUNCHER"]) delete env[key];
  return env;
}

/**
 * Ensure state directory exists with secure permissions
 */
function ensureStateDir(): void {
  if (!existsSync(DEFAULT_STATE_DIR)) {
    mkdirSync(DEFAULT_STATE_DIR, { recursive: true, mode: 0o700 });
  }
}

/**
 * Write file with secure permissions (0600 - owner read/write only)
 */
function writeSecureFile(filePath: string, content: string): void {
  ensureStateDir();
  writeFileSync(filePath, content, { mode: SECURE_FILE_MODE });
  try {
    chmodSync(filePath, SECURE_FILE_MODE);
  } catch {
    // Ignore permission errors (e.g., on Windows)
  }
}

/**
 * Rotate log file if it exceeds maximum size
 */
function rotateLogIfNeeded(logPath: string): void {
  try {
    if (!existsSync(logPath)) return;

    const stats = statSync(logPath);
    if (stats.size > MAX_LOG_SIZE_BYTES) {
      const backupPath = `${logPath}.old`;
      if (existsSync(backupPath)) {
        unlinkSync(backupPath);
      }
      renameSync(logPath, backupPath);
    }
  } catch {
    // Ignore rotation errors
  }
}

/**
 * Log message to daemon log file with rotation
 */
function log(message: string): void {
  try {
    ensureStateDir();
    rotateLogIfNeeded(LOG_FILE_PATH);

    const timestamp = new Date().toISOString();
    const logLine = `[${timestamp}] ${redactTokens(message)}\n`;

    appendFileSync(LOG_FILE_PATH, logLine, { mode: SECURE_FILE_MODE });
  } catch {
    // Ignore log write errors
  }
}

/**
 * Read daemon state from disk
 */
function readDaemonState(): ReplyListenerState | null {
  try {
    if (!existsSync(STATE_FILE_PATH)) {
      return null;
    }

    const content = readFileSync(STATE_FILE_PATH, "utf-8");
    const state = JSON.parse(content) as ReplyListenerState;
    return state;
  } catch {
    return null;
  }
}

/**
 * Write daemon state to disk with secure permissions
 */
function writeDaemonState(state: ReplyListenerState): void {
  writeSecureFile(STATE_FILE_PATH, JSON.stringify(state, null, 2));
}

/** The last Telegram voice message delivered to a session, or null. */
export function getVoiceOrigin(): VoiceOrigin | null {
  return readDaemonState()?.voiceOrigin ?? null;
}

/**
 * The chats the running daemon's channel stream writes text blocks to, as `<platform>|<target>`. Empty when no daemon runs.
 * The daemon records the list at start (streamBlockTargetsOf) and clears it when it stops.
 */
export function activeStreamBlockTargets(): string[] {
  if (!isDaemonRunning()) return [];
  return readDaemonState()?.streamBlockTargets ?? [];
}

/**
 * The chat targets the channel stream writes text blocks to: the same destinations createDaemonChannelStream builds, only
 * with the blocks flag set. Empty without that flag.
 * @internal Exported for testing only.
 */
export function streamBlockTargetsOf(config: ReplyListenerDaemonConfig, env: NodeJS.ProcessEnv): string[] {
  if (!parseChannelStreamFlags(env.OMC_CHANNEL_STREAM).has("blocks")) return [];
  const destinations: ChannelDestination[] = [];
  if (config.telegramBotToken && config.telegramChatId) {
    destinations.push(telegramDestination({ botToken: config.telegramBotToken, chatId: config.telegramChatId }, defaultChannelHttp));
  }
  if (config.discordBotToken && config.discordChannelId) {
    destinations.push(discordDestination({ botToken: config.discordBotToken, channelId: config.discordChannelId }, defaultChannelHttp));
  }
  if (config.slackBotToken && config.slackChannelId) {
    destinations.push(slackDestination({ botToken: config.slackBotToken, channelId: config.slackChannelId }, defaultChannelHttp));
  }
  return destinations.map((destination) => `${destination.platform}|${destination.target}`);
}

/** Writes one line to the reply-listener log. The voice-reply path uses it because its Stop-hook child discards stderr. */
export function logReplyListener(message: string): void {
  log(message);
}

/**
 * Sources of followThrough the listener does not read. The listener reads one chat per platform, the reply chat, and
 * only while that platform's reply listener is configured; a source outside that chat is never captured.
 */
export function unreadFollowThroughSources(
  policy: FollowThroughPolicy,
  config: ReplyListenerDaemonConfig,
): string[] {
  const readable = new Set<string>();
  if (config.telegramBotToken && config.telegramChatId) readable.add(`tg:${config.telegramChatId}`);
  // Discord and Slack messages are captured only from the authorized senders; Slack Socket Mode also needs WebSocket.
  if (config.discordBotToken && config.discordChannelId && config.authorizedDiscordUserIds.length > 0)
    readable.add(`dc:${config.discordChannelId}`);
  if (
    config.slackAppToken &&
    config.slackBotToken &&
    config.slackChannelId &&
    config.authorizedSlackUserIds.length !== 0 &&
    typeof WebSocket !== "undefined"
  )
    readable.add(`sl:${config.slackChannelId}`);
  if (
    config.feishuAppId &&
    config.feishuAppSecret &&
    config.feishuChatId &&
    (config.authorizedFeishuOpenIds ?? []).length > 0
  ) {
    readable.add(`lk:${config.feishuChatId}`);
  }
  return policy.sources.filter((source) => !readable.has(source));
}

/**
 * Build daemon config from notification config.
 * Derives bot tokens, channel IDs, and reply settings from getNotificationConfig().
 */
export async function buildDaemonConfig(): Promise<ReplyListenerDaemonConfig | null> {
  try {
    const { getReplyListenerConfig } = await import("./config.js");
    const config: ReplyListenerDaemonConfig | null = getReplyListenerConfig();
    if (!config) return null;
    return { ...config, routes: servedLarkRoutes(config) };
  } catch {
    return null;
  }
}

interface ReplyListenerPidRecord {
  pid: number;
  generation?: string;
  processStartIdentity?: string;
}

/** Read the PID record, accepting the legacy numeric format for cleanup only. */
function readPidRecord(): ReplyListenerPidRecord | null {
  try {
    if (!existsSync(PID_FILE_PATH)) return null;
    const content = readFileSync(PID_FILE_PATH, "utf-8").trim();
    const parsed = JSON.parse(content) as Partial<ReplyListenerPidRecord>;
    return typeof parsed.pid === "number" &&
      Number.isInteger(parsed.pid) &&
      parsed.pid > 0
      ? {
          pid: parsed.pid,
          generation: parsed.generation,
          processStartIdentity: parsed.processStartIdentity,
        }
      : null;
  } catch {
    try {
      const pid = Number.parseInt(
        readFileSync(PID_FILE_PATH, "utf-8").trim(),
        10,
      );
      return Number.isInteger(pid) && pid > 0 ? { pid } : null;
    } catch {
      return null;
    }
  }
}

/** Read PID only for existing liveness/status callers. */
function readPidFile(): number | null {
  return readPidRecord()?.pid ?? null;
}

/** Write a generation-bound PID record with secure permissions. */
function writePidFile(record: ReplyListenerPidRecord): void {
  writeSecureFile(PID_FILE_PATH, JSON.stringify(record));
}

/**
 * Remove PID file
 */
function removePidFile(): void {
  if (existsSync(PID_FILE_PATH)) {
    unlinkSync(PID_FILE_PATH);
  }
}

/**
 * Whether the state records a start identity that the process now on its PID does not have: the PID was reused after the
 * listener exited, so the record is stale. An identity that cannot be read is not a mismatch, and the listener counts as running.
 */
function recordedListenerReused(): boolean {
  const recorded = readDaemonState()?.processStartIdentity;
  const record = readPidRecord();
  if (!recorded || record === null) return false;
  const live = getProcessStartIdentitySync(record.pid);
  return live !== null && live !== recorded;
}

/**
 * Check if daemon is currently running
 */
export function isDaemonRunning(): boolean {
  const pid = readPidFile();
  if (pid === null) {
    return false;
  }

  if (!isProcessAlive(pid)) {
    removePidFile();
    return false;
  }

  return true;
}

// ============================================================================
// Input Sanitization
// ============================================================================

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
export function sanitizeReplyInput(text: string): string {
  return escapeReplyInput(stripReplyInput(text));
}

/** First half of sanitizeReplyInput: removes and replaces characters, adds none. */
function stripReplyInput(text: string): string {
  return stripControlChars(text).replace(/\r\n|[\r\n]/g, " "); // Newlines -> spaces
}

/**
 * Second half of sanitizeReplyInput: adds backslashes. That changes where a quoted value ends (`\"` becomes
 * `\\"`), so a text that is to be redacted must be redacted before this step, not after it.
 */
function escapeReplyInput(text: string): string {
  return text
    .replace(/\\/g, "\\\\") // Escape backslashes
    .replace(/`/g, "\\`") // Escape backticks
    .replace(/\$\(/g, "\\$(") // Escape $()
    .replace(/\$\{/g, "\\${") // Escape ${}
    .trim();
}

// ============================================================================
// Approval Gate Replies
// ============================================================================

/** Keywords that resolve an approval gate (first word of the reply, case-insensitive). */
const APPROVAL_APPROVE_WORDS = new Set([
  "approve",
  "approved",
  "yes",
  "y",
  "批准",
  "同意",
]);
const APPROVAL_DENY_WORDS = new Set([
  "deny",
  "denied",
  "no",
  "n",
  "reject",
  "rejected",
  "拒绝",
  "驳回",
]);

/**
 * Parse a reply as an approval decision. Returns null when the reply does
 * not look like a decision (the message is then left for normal handling).
 * Question marks indicate uncertainty and always return null.
 */
export function parseApprovalReply(text: string): "approved" | "denied" | null {
  const trimmed = text.trim().toLowerCase();
  if (!trimmed) return null;
  
  // Question marks indicate uncertainty, so reject immediately
  if (trimmed.includes("?") || trimmed.includes("？")) return null;
  
  // Extract the first word as a sequence of non-whitespace, non-punctuation characters.
  // This handles cases like "Yes, ship it" → "yes" and "拒绝，先修测试" → "拒绝".
  const match = trimmed.match(/^([^\s.!,、，。?？]+)/u);
  if (!match) return null;
  
  const cleanedWord = match[1];
  if (APPROVAL_APPROVE_WORDS.has(cleanedWord)) return "approved";
  if (APPROVAL_DENY_WORDS.has(cleanedWord)) return "denied";
  return null;
}

/**
 * Resolve an approval gate from a platform reply.
 *
 * Returns the recorded decision, or null when the text is not a decision
 * (callers should fall back to normal reply handling or ignore).
 */
export function handleApprovalReply(
  approvalRef: NonNullable<SessionMapping["approvalRef"]>,
  text: string,
  platform: string,
): "approved" | "denied" | null {
  const decision = parseApprovalReply(text);
  if (decision === null) return null;
  return recordApprovalDecision(approvalRef, decision, platform) === "recorded" ? decision : null;
}

/** Whether the gate still waits for its decision: its pending artifact is listed. A gate that timed out or ended has none. */
function approvalGateWaits(ref: NonNullable<SessionMapping["approvalRef"]>): boolean {
  return listPendingApprovals(ref.runsRoot).some((entry) => entry.run_id === ref.runId && entry.activation_id === ref.activationId);
}

/**
 * Whether the gate already holds its decision. remote-approval.ts keeps a decision as <run>/approvals/decisions/<activation>.json
 * after the pending artifact is retired. Ids that are not plain names do not name a file.
 */
function approvalDecisionStands(ref: NonNullable<SessionMapping["approvalRef"]>): boolean {
  // The ids are checked as writeApprovalDecision checks them: every id it accepts names its decision file
  try {
    assertSafeContainedFileName(ref.runId);
    assertSafeContainedFileName(ref.activationId);
  } catch {
    return false;
  }
  return existsSync(join(ref.runsRoot, ref.runId, "approvals", "decisions", `${ref.activationId}.json`));
}

/**
 * Records a decision on an approval gate. False when the gate did not take it: a stale or cross-session ref, or a decision
 * that already stands (the first decision stands, approved or denied). Only a recorded decision may be announced.
 */
/** recorded: the gate took the decision; already-decided: the gate holds one; not-recorded: any other refusal */
type ApprovalRecordResult = "recorded" | "already-decided" | "not-recorded";

function recordApprovalDecision(
  approvalRef: NonNullable<SessionMapping["approvalRef"]>,
  decision: ApprovalDecision,
  platform: string,
): ApprovalRecordResult {
  try {
    writeApprovalDecision(approvalRef.runsRoot, approvalRef.runId, approvalRef.activationId, decision, `reply:${platform}`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // writeApprovalDecision refuses a second decision with "is already decided": the first decision stands
    if (message.includes("is already decided")) {
      log(`Approval ${decision} not recorded: run ${approvalRef.runId} activation ${approvalRef.activationId} already has a decision`);
      return "already-decided";
    }
    // A stale or cross-session approvalRef must never throw out of the
    // poll loop: stale entries are pruned by their 24h TTL; log and skip.
    log(`Approval reply ignored for stale ref ${approvalRef.runId}/${approvalRef.activationId}: ${message}`);
    return "not-recorded";
  }
  log(
    `Approval ${decision} recorded for run ${approvalRef.runId} activation ${approvalRef.activationId} via ${platform} reply`,
  );
  return "recorded";
}

// ============================================================================
// Rate Limiting
// ============================================================================

class RateLimiter {
  private timestamps: number[] = [];
  private readonly windowMs = 60 * 1000; // 1 minute

  constructor(private readonly maxPerMinute: number) {}

  /** True when a slot is free. Takes no slot: call record() once the message is accepted. */
  hasCapacity(): boolean {
    const now = Date.now();
    // Remove timestamps outside the window
    this.timestamps = this.timestamps.filter((t) => now - t < this.windowMs);
    return this.timestamps.length < this.maxPerMinute;
  }

  /** Takes a slot. */
  record(): void {
    this.timestamps.push(Date.now());
  }

  canProceed(): boolean {
    if (!this.hasCapacity()) return false;
    this.record();
    return true;
  }

  /** Epoch milliseconds when a slot is free: now when one is free already. Takes no slot. */
  nextFreeAt(): number {
    if (this.hasCapacity()) return Date.now();
    // hasCapacity dropped the expired timestamps: a slot frees when the oldest of those that fill the limit leaves the window.
    const blocking = this.timestamps[this.timestamps.length - this.maxPerMinute];
    return (blocking ?? Date.now()) + this.windowMs;
  }

  reset(): void {
    this.timestamps = [];
  }
}

// ============================================================================
// Injection
// ============================================================================

// ============================================================================
// Chat Routes (OMC_REPLY_ROUTES=1)
// ============================================================================

/** Routed messages wait here for their debounce; the activation then decides which texts are injected. */
let routing: { batcher: InboundBatcher; activation: ChatActivation } | null = null;

function chatRouting(): { batcher: InboundBatcher; activation: ChatActivation } {
  if (!routing) {
    const activation = new ChatActivation();
    routing = {
      batcher: new InboundBatcher({
        debounceMs: debounceMsFromEnv(),
        now: () => Date.now(),
        slashKeepsOrder: () => chatSessionsEnabled(),
        stopInterrupts: (message, match) => stopInterruptsOf(message, match, activation),
      }),
      activation,
    };
  }
  return routing;
}

/**
 * What routeMessage did with a message. `unrouted`: no route covers it, so the reply path takes it. `consumed`: the route
 * settled it at once (cut-off, no pane, a repeat, a room message). `queued`: it waits in the chat batcher until its text is
 * injected or released.
 */
export type RouteResult = "unrouted" | "consumed" | "queued";

function routeMessage(message: InboundMessage, config: ReplyListenerDaemonConfig, cutoff: number | null): RouteResult {
  // A message sent before the cut is consumed without a route, so the caller advances its cursor past it.
  if (sentBeforeCut(message, cutoff)) return "consumed";
  if (!routesEnabled(config)) return "unrouted";
  if (message.text === "") return "unrouted";
  const match = resolveRoute(message, config.routes ?? [], (sessionId) => lookupBySessionId(sessionId)?.tmuxPaneId);
  if (!match) return "unrouted";
  if (match.paneId === null) {
    log(`WARN: ${match.route.platform} message dropped: the session of its route has no pane (${match.route.target.session ?? ""})`);
    return "consumed";
  }
  const routing = chatRouting();
  if (!routing.batcher.accept(message)) return "consumed";
  if (match.route.visibleReplies === "message_tool") {
    recordRoomMessage(match.route, message);
    return "consumed";
  }
  routing.batcher.enqueue(message, match);
  return "queued";
}

/**
 * Hand a message that is not a reply to a registered notification to the route that covers it. Returns false when
 * the switch is off or no route covers the message: the reply path then handles the message as before. A covering route
 * whose session has no pane drops the message with a warning (without its text) and returns true.
 */
export function routeInbound(message: InboundMessage, config: ReplyListenerDaemonConfig, cutoff: number | null): boolean {
  return routeMessage(message, config, cutoff) !== "unrouted";
}

/** A message sent before the cut is consumed without a route, so none of its files is saved. */
function sentBeforeCut(message: InboundMessage, cutoff: number | null): boolean {
  return cutoff !== null && message.sentAt !== undefined && message.sentAt < cutoff;
}

/**
 * Saves the files of a message that a chat route takes into a pane, in the inbox of the project the route works in, and
 * returns the message with its text and its file parts (`attachments`). A message the route does not take into a pane
 * (sent before the cut, no route, no pane, a room) keeps no file: its text names them as omitted. Never throws: a failure
 * to find the project or to save a file gives the omitted text and a refusal, and the message goes on.
 */
async function attachRouteFiles(
  message: InboundMessage,
  files: readonly InboundFile[],
  config: ReplyListenerDaemonConfig,
  cutoff: number | null,
): Promise<InboundMessage> {
  if (!channelMediaEnabled() || files.length === 0) return message;
  const omitted: InboundMessage = { ...message, text: routedText(message.text, true) };
  if (sentBeforeCut(message, cutoff) || !routesEnabled(config)) return omitted;
  const match = resolveRoute(message, config.routes ?? [], (sessionId) => lookupBySessionId(sessionId)?.tmuxPaneId);
  if (match === null || !hasPane(match) || match.route.visibleReplies === "message_tool") return omitted;
  try {
    const session = match.route.target.session;
    const registered = session === undefined ? undefined : lookupBySessionId(session)?.projectPath;
    // The selected task comes first: the message is typed into its pane, so its files go to that pane's project.
    const task = selectedTaskOf(message);
    const project = task !== undefined ? projectDirOfPane(task.paneId) : registered || projectDirOfPane(match.paneId);
    const parts = await renderInboundParts(files, {
      inboxDir: join(projectOmcRoot(project), "inbox", message.messageId),
      maxBytes: mediaLimitBytes(config.mediaMaxMb),
      maxVoiceChars: config.maxMessageLength,
      skipAudio: true,
      // Audio is left out on a route, so nothing is transcribed here.
      transcribe: () => Promise.reject(new Error("audio is left out on a route")),
    });
    const refusal = fileRefusalText(parts);
    if (parts.includes("[attachment: unavailable]")) log("WARN: Route files not saved: download failed");
    const attachments = parts.map((part) => (part === "[attachment: unavailable]" ? "[attachment: omitted]" : part));
    if (refusal !== null && chatRouting().activation.injects(match, message)) {
      await sendFileRefusal(config, message, refusal);
    }
    return { ...message, text: messageLead(message.text, files.length, attachments), attachments };
  } catch (error) {
    log(`WARN: Route files not saved: ${redactTokens(errorText(error))}`);
    if (chatRouting().activation.injects(match, message)) await sendFileRefusal(config, message, NO_PROJECT_REFUSAL);
    return omitted;
  }
}

/**
 * Keep a message of a room for room_events. It is never injected and never answered. A write failure is logged without
 * the message text, and the message is not retried.
 */
function recordRoomMessage(route: ReplyRoute, message: InboundMessage): void {
  try {
    appendRoomEvent(roomsDir(), `${route.platform}:${route.chat}`, route.historyLimit, {
      platform: message.platform,
      chat: message.chat,
      senderId: message.senderId,
      sender: message.sender,
      messageId: message.messageId,
      text: message.text,
    });
  } catch (error) {
    log(`WARN: room ${route.platform}:${route.chat} message ${message.messageId} was not recorded: ${redactTokens(String(error))}`);
  }
}

/** A match whose route's session has a pane: the only kind of match a message is accepted into. */
type PanedMatch = RouteMatch & { paneId: string };

function hasPane(match: RouteMatch): match is PanedMatch {
  return match.paneId !== null;
}

/**
 * The disposition of a message accepted into a route with a pane. Only a session route names its session: the latest
 * registry entry of a pane may belong to an earlier session in that pane, so a pane route leaves its waiting entry
 * to match by pane.
 */
export function routeDisposition(match: PanedMatch): InboundDisposition {
  return { accepted: true, sessionId: match.route.target.session, paneId: match.paneId };
}

/** Messages of the chat adapters that are already handled: a redelivered message is injected once. */
const adapterDeduper = new MessageDeduper();

/** Provider credentials taken from the daemon environment at start, for the persona runs only. */
let personaProviderEnv: Record<string, string> = {};

/** How often the scheduled chat turns are checked. */
const SCHEDULE_TICK_MS = 60_000;

/** Runs the due jobs of every active adapter that can cold-send. The adapters run side by side: one does not hold another. */
export async function runScheduledTurns(log: (message: string) => void): Promise<void> {
  await Promise.all(
    platformAdapters().map(async (adapter) => {
      const chat = chatAdapter(adapter.id);
      if (!chat || !isAdapterActivated(chat.id)) return;
      await runDueChannelJobs(personaOptionsFor(chat, DEFAULT_STATE_DIR, { env: process.env, providerEnv: personaProviderEnv, log }), log);
    }),
  );
}

/**
 * Starts the scheduled chat turns while the group persona is on: one tick every `intervalMs`. A tick does not wait for the
 * tick before it: a chat whose jobs are still in flight is skipped by runDueChannelJobs, so a slow chat delays neither the
 * other chats and adapters nor the next tick. Starts nothing and returns false while the persona is off. The timer stops
 * when `signal` aborts.
 */
export function startScheduledChatTurns(
  log: (message: string) => void,
  signal: AbortSignal,
  intervalMs = SCHEDULE_TICK_MS,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!groupPersonaEnabled(env)) return false;
  const scheduler = setInterval(() => {
    runScheduledTurns(log).catch((error) => log(`ERROR: scheduled chat turns failed: ${String(error)}`));
  }, intervalMs);
  signal.addEventListener("abort", () => clearInterval(scheduler), { once: true });
  return true;
}

/**
 * Start the inbound loop of every active chat adapter that takes input. Each message is bound to its adapter and passed
 * to `handle` (handleAdapterMessage in the daemon); a durable adapter's message goes to `store` instead, which writes it
 * to the ingress queue. The loops run until `signal` aborts.
 */
export function startAdapterInbound(
  config: ReplyListenerDaemonConfig,
  state: ReplyListenerState,
  rateLimiter: RateLimiter,
  signal: AbortSignal,
  log: (message: string) => void,
  handle: (
    message: InboundMessage,
    config: ReplyListenerDaemonConfig,
    state: ReplyListenerState,
    rateLimiter: RateLimiter,
  ) => Promise<InboundDisposition> = async (message, config, state, rateLimiter) =>
    (await handleAdapterMessage(message, config, state, rateLimiter)).disposition,
  store: InboundHandler = durableInbound(ingress),
): void {
  for (const adapter of platformAdapters()) {
    if (!adapter.startInbound || !isAdapterActivated(adapter.id)) continue;
    // A relay-only daemon runs the relay inbound and no other adapter.
    if (config.relayOnly && adapter.id !== "relay") continue;
    const onMessage: InboundHandler = adapter.durableInbound
      ? (message) => {
          // The store writes the row before it returns. A failed write throws to the adapter's caller, so the webhook
          // answers with an error and the platform retries. Wrapping it in trackInbound would turn the throw into a rejection
          // nobody awaits.
          store(bindMessageToAdapter(message, adapter.id));
        }
      : (message) =>
          // The adapter gets the disposition back: it keeps a waiting entry only for a message a route accepted.
          trackInbound(() => handle(bindMessageToAdapter(message, adapter.id), config, state, rateLimiter)).catch((error) => {
            log(`ERROR: ${adapter.id} message failed: ${String(error)}`);
            return { accepted: false };
          });
    adapter
      .startInbound(onMessage, signal, log)
      .catch((error) => log(`ERROR: ${adapter.id} inbound stopped: ${String(error)}`));
    log(`${adapter.id} adapter inbound starting`);
  }
}

/**
 * Handle one message of a chat adapter: the sender gate, deduplication, then a reply to a registered notification
 * (approval or injection) or the chat route. A message with no route is logged and injects nothing.
 */
export async function handleAdapterMessage(
  message: InboundMessage,
  config: ReplyListenerDaemonConfig,
  state: ReplyListenerState,
  rateLimiter: RateLimiter,
): Promise<AdapterActionResult> {
  const decision = decideAdapterMessage(message, {
    routes: config.routes ?? [],
    allowed: (platform, senderId) => senderAllowed(platform, senderId),
    firstSeen: (platform, messageId) => !adapterDeduper.pending(adapterMessageKey(platform, messageId)),
    lookupReply: (platform, messageId) => lookupByMessageId(platform, messageId),
    paneOfSession: (sessionId) => lookupBySessionId(sessionId)?.tmuxPaneId,
  });
  if (decision.action === "drop" && decision.reason === "duplicate") {
    return { outcome: "handled", disposition: { accepted: false }, held: false };
  }
  // An action holds its message in flight: a copy that arrives before the action ends is a duplicate. A drop holds nothing.
  if (decision.action !== "drop") {
    adapterDeduper.reserve(adapterMessageKey(message.platform, message.messageId));
    try {
      recordSenderUse(message.platform, message.senderId);
    } catch (error) {
      log(`WARN: ${message.platform} last-used mark not written: ${String(error)}`);
    }
  }
  // The group persona answers a message that no reply and no route covers, for adapters that can send to a chat.
  // Routes keep their own handling, message_tool routes included, so the persona never takes their messages.
  const persona = chatAdapter(message.platform);
  if (decision.action === "none" && persona && groupPersonaEnabled()) {
    try {
      const delivered = (await handleChatMessage(
        message,
        personaOptionsFor(persona, DEFAULT_STATE_DIR, { env: process.env, providerEnv: personaProviderEnv, log }),
      )) === "delivered";
      recordAdapterMessage(adapterDeduper, message, "handled");
      return { outcome: "handled", disposition: { accepted: delivered }, held: false };
    } catch (error) {
      recordAdapterMessage(adapterDeduper, message, "failed");
      throw error;
    }
  }
  let result: AdapterActionResult;
  try {
    result = await actOnAdapterDecision(message, decision, config, state, rateLimiter);
  } catch (error) {
    recordAdapterMessage(adapterDeduper, message, "failed");
    throw error;
  }
  recordAdapterMessage(adapterDeduper, message, result.outcome);
  return result;
}

/** What the action of a decided adapter message ended with: the outcome that settles the message, and its disposition. */
interface AdapterActionResult {
  outcome: AdapterMessageOutcome;
  disposition: InboundDisposition;
  /** The message waits in the chat batcher: its queue row settles when the batcher injects or releases it. */
  held: boolean;
  /** Set when the rate limit refused the message: the epoch time its window frees. A failed action with this set is not failed for good. */
  deferUntil?: number;
}

/** Perform the action of a decided adapter message. A failed action reports the outcome that releases the message. */
async function actOnAdapterDecision(
  message: InboundMessage,
  decision: ReturnType<typeof decideAdapterMessage>,
  config: ReplyListenerDaemonConfig,
  state: ReplyListenerState,
  rateLimiter: RateLimiter,
): Promise<AdapterActionResult> {
  let outcome: AdapterMessageOutcome = "handled";
  let disposition: InboundDisposition = { accepted: false };
  let held = false;
  let deferUntil: number | undefined;
  switch (decision.action) {
    case "drop":
      log(`REJECTED ${message.platform} message ${message.messageId}: ${decision.reason}`);
      if (decision.reason === "sender-not-allowed") {
        const adapter = platformAdapter(message.platform);
        if (adapter) {
          requestPairing(adapter, message.senderId).catch((error) => {
            log(`WARN: ${message.platform} pairing request failed: ${String(error)}`);
          });
        }
      }
      break;
    case "none":
      log(`${message.platform} message ${message.messageId} is not a reply and has no route; not injected`);
      break;
    case "route": {
      const { match } = decision;
      const routed = routeMessage(message, config, null);
      if (routed === "unrouted") {
        log(`WARN: ${message.platform} route ${match.key} was not queued`);
        outcome = "failed";
        break;
      }
      held = routed === "queued";
      // routeMessage logs a route without a pane and queues nothing: that message is dropped, so it is not accepted.
      if (!hasPane(match)) break;
      // A room message is only recorded for room_events, never injected, so no waiting entry is made for it.
      if (match.route.visibleReplies === "message_tool") break;
      // A message the activation keeps as context is queued but not accepted: no waiting entry is made for it.
      if (chatRouting().activation.injects(match, message)) disposition = routeDisposition(match);
      break;
    }
    case "reply": {
      const { mapping } = decision;
      if (mapping.approvalRef) {
        disposition = { accepted: true, sessionId: mapping.sessionId };
        if (handleApprovalReply(mapping.approvalRef, message.text, message.platform) === null) {
          log(`${message.platform} reply on approval message ${message.replyTo} was not a decision; ignored`);
        }
        break;
      }
      if (!rateLimiter.canProceed()) {
        log(`WARN: Rate limit exceeded, ${message.platform} message ${message.messageId} ${refusedFate(message)}`);
        state.errors++;
        outcome = "failed";
        deferUntil = rateLimiter.nextFreeAt();
        break;
      }
      const success = await injectReply(mapping.tmuxPaneId, composeInboundText(message.text, []), message.platform, config, mapping);
      if (success) {
        state.messagesInjected++;
        disposition = { accepted: true, sessionId: mapping.sessionId };
      } else {
        state.errors++;
        outcome = "failed";
      }
      writeDaemonState(state);
      break;
    }
  }
  return { outcome, disposition, held, deferUntil };
}

/** True when chat routes can route a message: the switch is on and at least one route is configured. */
function routesEnabled(config: ReplyListenerDaemonConfig): boolean {
  return process.env.OMC_REPLY_ROUTES === "1" && (config.routes?.length ?? 0) > 0;
}

/** The wait before the first retry of a failed identity read; each further failure doubles it, up to the maximum. */
const IDENTITY_RETRY_MIN_MS = 30_000;
const IDENTITY_RETRY_MAX_MS = 600_000;

/** Platforms whose bot identity read is failing: the current wait and the time of the next read. A successful read removes the platform. */
const identityOutage = new Map<string, { waitMs: number; retryAt: number }>();

/**
 * Read the bot identity that chat routes and the mention check need. A failed read returns null, so the poll goes on
 * without the routes and replies to sessions are not affected. After a failure the identity is not read again until the
 * wait has passed; the wait doubles with each failure up to IDENTITY_RETRY_MAX_MS, so a hanging request costs one wait
 * instead of a delay on every poll. The failure is logged once per outage.
 */
async function routeIdentity<T>(platform: string, read: () => Promise<T>): Promise<T | null> {
  const outage = identityOutage.get(platform);
  if (outage !== undefined && Date.now() < outage.retryAt) return null;
  try {
    const identity = await read();
    identityOutage.delete(platform);
    return identity;
  } catch (error) {
    const waitMs = outage === undefined ? IDENTITY_RETRY_MIN_MS : Math.min(outage.waitMs * 2, IDENTITY_RETRY_MAX_MS);
    identityOutage.set(platform, { waitMs, retryAt: Date.now() + waitMs });
    if (outage === undefined) {
      log(
        `WARN: ${platform} identity unavailable, chat routes skipped until it is read: ${redactTokens(error instanceof Error ? error.message : String(error))}`,
      );
    }
    return null;
  }
}

/** @internal Exported for testing only. Forgets the cached bot identities and the outage records. */
export function resetBotIdentitiesForTests(): void {
  telegramBotIdentity = null;
  discordBotUserId = null;
  slackBotUserId = null;
  identityOutage.clear();
}

/** @internal Exported for testing only. Forgets the chat routing state (waiting, held and dropped batches, modes) and closes the queue handle. */
export function resetRoutingForTests(): void {
  routing = null;
  ingressQueue?.close();
  ingressQueue = null;
}

const DISCORD_EPOCH_MS = 1420070400000;

/** Time a Discord snowflake was created, in epoch milliseconds: its top bits count ms since the Discord epoch. */
function discordSentAt(id: string): number {
  return Math.floor(Number(id) / 2 ** 22) + DISCORD_EPOCH_MS;
}

/**
 * The time before which messages are not routed, or null when they all may be. With an empty cursor the first poll
 * after a start reads the backlog the platform still holds, and the dedup record lives in memory only: a restart would
 * inject those messages again. A carried cursor already starts after the backlog, so it needs no cut.
 */
function routeCutoff(cutoffAt: string | null | undefined): number | null {
  if (!cutoffAt) return null;
  return Date.parse(cutoffAt);
}

const ROUTE_PLATFORM_LABEL: Record<string, string> = {
  telegram: "telegram",
  "discord-bot": "discord",
  "slack-bot": "slack",
  feishu: "feishu",
};

/**
 * Inject the routed texts that are due. The activation of each conversation decides which texts go into its pane;
 * the rate limiter applies to every injection, as it does to replies.
 */
export async function deliverRoutedMessages(
  config: ReplyListenerDaemonConfig,
  state: ReplyListenerState,
  rateLimiter: Pick<RateLimiter, "canProceed" | "nextFreeAt">,
): Promise<void> {
  if (!routing) return;
  const { batcher, activation } = routing;
  // What /stop took: its dropped texts end here, and their sender is told they were not delivered. The context of other
  // senders that a dropped put-back injection carried is context again: its rows wait for the next mention.
  const { dropped, context } = batcher.takeDropped();
  for (const batch of context) await settleRouted(activation.restore(batch.match, batch.messages), "dropped");
  for (const batch of dropped) {
    await settleRouted(batch.messages, "dropped");
    await sendChatCommandReply(config, batch.messages[0], STOPPED_TEXT_REFUSAL);
  }
  // A batch that goes back to the batcher, or whose rows the rate limit defers, holds the later batches of its conversation
  // in this pass: they wait until the deferral is due, in order, so a newer message does not overtake the older one.
  // An urgent command (/approve, /deny, and a /stop that interrupts) is not held.
  const deferred = new Map<string, number>();
  for (const batch of batcher.flush()) {
    const { route } = batch.match;
    // The batch belongs to the sender of its addressee: for a put-back injection that is its mention, not its context.
    const first = addressee(batch);
    const conversation = batchKey(batch.match, first.senderId);
    const waitUntil = deferred.get(conversation);
    if (waitUntil !== undefined && !batch.urgent) {
      // A batch with queue rows waits in the queue, due when the deferred rows of its conversation are due: the queue
      // delivers due rows in id order. Only a batch without rows goes back to the batcher.
      if (batch.messages.some((message) => message.row !== undefined)) {
        await retryRouted(config, batch, "waits behind deferred", waitUntil);
      } else {
        batcher.requeue(batch, waitUntil);
      }
      continue;
    }

    const command = chatSessionsEnabled() ? parseSessionCommand(batch.text) : null;
    if (command) {
      if (!rateLimiter.canProceed()) {
        log(`WARN: Rate limit exceeded, chat command ${first.messageId} waits for a later attempt`);
        state.errors++;
        await retryRouted(config, batch, "rate limit", rateLimiter.nextFreeAt());
        deferred.set(conversation, rateLimiter.nextFreeAt());
        continue;
      }
      await runChatCommand(config, first, command, batch.match.paneId);
      await settleRouted(batch.messages, "delivered");
      continue;
    }

    // With named tasks, a message without a reply goes to the selected task while that task's pane is still there.
    // Without a selection it goes to the pane the route names. An unreadable task file stops the delivery rather than
    // sending to the wrong pane.
    let recipient: RouteRecipient | null;
    let target: { paneId: string | null; refusal: string | null };
    // The messages the activation takes as injections. A batch with none is context only.
    const injected = batch.messages.filter(
      (message) => batch.decided !== undefined || activation.injects(batch.match, message),
    );
    try {
      recipient = recipientOf(batch);
      target = recipient === null ? { paneId: null, refusal: null } : paneOfRecipient(recipient, batch, first, injected.length > 0);
    } catch (error) {
      state.errors++;
      log(`WARN: Chat tasks unreadable, routed message not delivered: ${errorText(error)}`);
      const requeued = await retryRouted(config, batch, "chat tasks unreadable");
      if (requeued) deferred.set(conversation, Date.now());
      continue;
    }
    const { paneId, refusal } = target;
    // routeMessage queues only matches that have a pane; a pane that is gone since then ends the messages here.
    if (paneId === null) {
      if (refusal !== null) await sendChatCommandReply(config, first, refusal);
      await settleRouted(batch.messages, "dropped");
      continue;
    }
    const label = ROUTE_PLATFORM_LABEL[route.platform] ?? route.platform;
    const injectionConfig = { ...config, maxMessageLength: route.maxInjectChars };
    // A put-back injection is typed as it was decided and is not considered again. Any other batch is considered now:
    // consider() decides first, so a batch that injects nothing takes no token; each injection takes one token below.
    // The budget counts the text without the separator a sender may type, as the pane receives it.
    const encode = (text: string): string => sanitizeReplyText(composeInboundText(text, []), label, injectionConfig);
    // A refused batch keeps its context: only its injecting messages end with the refusal. The rest is considered as
    // context, so the next mention still carries it.
    const toConsider = refusal === null ? batch.messages : batch.messages.filter((message) => !injected.includes(message));
    const { injections, released }: Consideration = batch.decided
      ? { injections: [batch.decided], released: [] }
      : considerBatch(batch, toConsider, encode, activation);
    await settleRouted(released, "dropped");
    if (refusal !== null) {
      await sendChatCommandReply(config, first, refusal);
      // A put-back batch injects its own messages, which are `injected` already: each message ends once.
      const ended = new Set([...injected, ...injections.flatMap((injection) => injection.messages)]);
      await settleRouted([...ended], "dropped");
      continue;
    }
    // Each injection remembers the recipient on the messages of its sender, before it is typed or deferred: a retry of
    // those messages goes there. The context of other senders keeps its own recipient.
    if (recipient !== null) {
      for (const injection of injections) {
        rememberRecipient(
          injection.messages.filter((message) => message.senderId === first.senderId),
          recipient,
        );
      }
    }
    // The injections from one on go back together, in order, each as it was decided.
    const putBack = async (from: number, error: string, deferUntil?: number): Promise<boolean> => {
      let held = false;
      for (const injection of injections.slice(from)) {
        if (await retryRouted(config, decidedBatch(batch, injection), error, deferUntil)) held = true;
      }
      return held;
    };
    for (const [index, injection] of injections.entries()) {
      if (!rateLimiter.canProceed()) {
        const trigger = addressee(decidedBatch(batch, injection));
        log(`WARN: Rate limit exceeded, routed message ${trigger.messageId} waits for a later injection`);
        state.errors++;
        await putBack(index, "rate limit", rateLimiter.nextFreeAt());
        deferred.set(conversation, rateLimiter.nextFreeAt());
        break;
      }
      const outcome = await injectReplyOutcome(
        paneId,
        composeInboundText(
          injection.text,
          injection.messages.flatMap((message) => message.attachments ?? []),
        ),
        label,
        injectionConfig,
        undefined,
        (pane, value) => sendToPaneOutcome(pane, value, true),
      );
      if (outcome === "delivered") {
        state.messagesInjected++;
        if (route.platform === "feishu" && route.appId !== undefined) {
          // Only the messages this batch owns, decided with the injection: a mention injection also carries context from
          // earlier messages, which this batch does not own.
          // Not awaited: the reaction request must not hold up the other routes of this poll tick
          void markLarkProcessing(config, route.appId, route.chat, injection.own);
        }
        if (paneId === batch.match.paneId) setImmediate(() => nameSessionPane(paneId, batch.text));
        await settleRouted(injection.messages, "delivered");
      } else if (outcome === "unconfirmed") {
        // The text is typed and only its Enter failed: a retry would type the text again and could submit it twice.
        state.errors++;
        log(`WARN: Routed reply for pane ${paneId} may have reached the pane, not retried`);
        markDeadRouted(injection.messages, "typed, Enter unconfirmed, not retried");
        // The text may be in the pane: the sender is told so, not that it was not delivered. The mention ends the injection.
        await sendChatCommandReply(config, injection.messages[injection.messages.length - 1], replyRefusalText("unconfirmed"));
      } else {
        state.errors++;
        // A message without a queue row cannot wait for the queue, and no later injection may overtake it:
        // the rest of the batch goes back too.
        if (injection.messages.some((message) => message.row === undefined)) {
          if (await putBack(index, "pane injection failed")) deferred.set(conversation, Date.now());
          break;
        }
        await retryRouted(config, decidedBatch(batch, injection), "pane injection failed");
      }
    }
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function taskKey(message: InboundMessage): ChatTaskKey {
  return { channel: message.platform, chatId: message.chat, senderId: message.senderId };
}

/** The selected task of the sender in this chat, when named chat tasks are on. */
function selectedTaskOf(message: InboundMessage): ChatTask | undefined {
  if (!chatSessionsEnabled()) return undefined;
  return selectedChatTask(findChatTaskRecord(readChatTasks(), taskKey(message)));
}

/**
 * Whether a message is a /stop that really interrupts the session it is injected into: OMC_REPLY_STOP is on, the text is
 * /stop, and its conversation injects it.
 */
function interruptsSession(message: InboundMessage, match: RouteMatch, activation: ChatActivation): boolean {
  return replyStopEnabled() && isStopCommand(message.text) && activation.injects(match, message);
}

/**
 * The /stop that interrupts its session, with the recipient it is typed to; null when it does not interrupt. A /stop whose
 * tasks cannot be read is not taken as an interrupt here: its delivery reports the error and retries it.
 */
function stopInterruptsOf(message: InboundMessage, match: RouteMatch, activation: ChatActivation): InterruptingStop | null {
  if (!interruptsSession(message, match, activation)) return null;
  try {
    const recipient = recipientOf(toBatch(match, [message], 0));
    return recipient === null ? null : { recipient };
  } catch {
    return null;
  }
}

/**
 * The injections of a batch the activation considers. A /stop that interrupts is typed alone, as it is: it carries no
 * context and clears none, so the session stops. The other messages go to the activation.
 */
function considerBatch(
  batch: InboundBatch,
  messages: readonly InboundMessage[],
  encode: (text: string) => string,
  activation: ChatActivation,
): Consideration {
  const interrupts = messages.filter((message) => interruptsSession(message, batch.match, activation));
  const considered = activation.consider(
    batch.match,
    messages.filter((message) => !interrupts.includes(message)),
    encode,
  );
  return {
    injections: [
      ...interrupts.map((message): Injection => ({ text: message.text, messages: [message], own: [message] })),
      ...considered.injections,
    ],
    released: considered.released,
  };
}

/** The reply to a sender whose text /stop dropped before the text was typed. */
const STOPPED_TEXT_REFUSAL = "Your text was not delivered to the agent: it came before /stop, so it was dropped.";

/**
 * The recipient of a batch. A put-back injection is addressed by its mention, which keeps the recipient of its first attempt;
 * its context may come from other attempts. Otherwise a message that was attempted before keeps its recipient, so a retry
 * goes where the first attempt went. Failing both, it is the selected task of the sender, or the pane of the route when no
 * task is selected.
 */
function recipientOf(batch: InboundBatch): RouteRecipient | null {
  const remembered = rememberedRecipient(batch.messages, batch.decided);
  if (remembered !== undefined) return remembered;
  const task = selectedTaskOf(addressee(batch));
  if (task !== undefined) return { kind: "task", name: task.name, paneId: task.paneId, server: task.server };
  return batch.match.paneId === null ? null : { kind: "pane", paneId: batch.match.paneId };
}

/** The active task a remembered recipient names: the same name on the same pane of the same tmux server. */
function activeTaskOf(sender: InboundMessage, recipient: TaskRecipient): ChatTask | undefined {
  const record = findChatTaskRecord(readChatTasks(), taskKey(sender));
  if (record === undefined) return undefined;
  return activeTasks(record).find(
    (task) => task.name === recipient.name && task.paneId === recipient.paneId && task.server === recipient.server,
  );
}

/**
 * The pane a batch is typed into for its recipient, with the refusal the sender gets when the recipient is gone. Nothing is
 * typed into a pane other than the recipient's: a task that has ended, or a route whose pane moved since the first attempt,
 * ends the batch. A refusal is asked only for a batch that injects into the recipient, as before.
 */
function paneOfRecipient(
  recipient: RouteRecipient,
  batch: InboundBatch,
  sender: InboundMessage,
  injecting: boolean,
): { paneId: string | null; refusal: string | null } {
  if (recipient.kind === "pane") {
    if (batch.match.paneId === recipient.paneId) return { paneId: recipient.paneId, refusal: null };
    return { paneId: null, refusal: injecting ? replyRefusalText("not_attempted") : null };
  }
  const task = activeTaskOf(sender, recipient);
  if (task === undefined) {
    const refusal = `Task ${recipient.name} is no longer active. Nothing was sent. Start it again with /session new ${recipient.name}.`;
    return { paneId: null, refusal: injecting ? refusal : null };
  }
  // A refusal closes a dead task, so it is asked only for a batch that injects into that task.
  return {
    paneId: task.paneId,
    refusal: injecting ? refuseDeadTask(task, taskKey(sender), sessionCommandDeps()) : null,
  };
}

/**
 * Remembers the recipient on the messages of an injection that have none, and on their queue rows, so that a retry after a
 * restart goes to the same recipient. It is called before the text is typed, or before the rate limit defers it.
 */
function rememberRecipient(messages: readonly InboundMessage[], recipient: RouteRecipient): void {
  for (const message of messages) {
    if (message.recipient !== undefined) continue;
    message.recipient = recipient;
    if (message.row !== undefined) ingress().setRecipient(message.row, recipient);
  }
}

/** The directory of a tmux pane: where a task started from that pane begins. */
function projectDirOfPane(paneId: string): string {
  const dir = tmuxExec(
    ["display-message", "-p", "-t", paneId, "#{pane_current_path}"],
    { stripTmux: true, timeout: 5000 },
  ).trim();
  if (dir === "") throw new Error(`pane ${paneId} has no directory`);
  return dir;
}

/** Whether a task's pane is still listed under the tmux server it was started on: a pane id repeats after a restart. */
function taskPaneState(task: ChatTask): TaskPaneState {
  const panes = listTmuxPanesStrict(true);
  if (panes === null) return "unknown";
  return panes.some((pane) => pane.id === task.paneId && pane.server === task.server) ? "live" : "gone";
}

/** The deps that run a chat command against the registry, the tmux panes and the approval gates. */
function sessionCommandDeps(): SessionCommandDeps {
  return {
    storePath: chatTasksPath(),
    projectDir: projectDirOfPane,
    launch: launchChatTask,
    taskPane: taskPaneState,
    interrupt: sendInterruptToPane,
    pendingApproval: (paneId) =>
      loadAllMappings().findLast((mapping) => mapping.tmuxPaneId === paneId && mapping.approvalRef !== undefined)
        ?.approvalRef ?? null,
    decide: (ref, decision, channel) => handleApprovalReply(ref, decision, channel),
    discardPane: (paneId) => {
      try {
        tmuxExec(["kill-window", "-t", paneId], { stripTmux: true, timeout: 5000 });
      } catch {
        // the window may already be gone; the command reports the store error either way
      }
    },
  };
}

/** Runs a /session, /sessions, /approve or /deny command and sends its reply to the chat it came from. */
export async function runChatCommand(
  config: ReplyListenerDaemonConfig,
  message: InboundMessage,
  command: SessionCommand,
  routePaneId: string | null,
): Promise<void> {
  const reply = await runSessionCommand(command, taskKey(message), routePaneId, sessionCommandDeps());
  log(`Chat command ${command.kind} handled for ${message.platform} sender ${message.senderId}`);
  await sendChatCommandReply(config, message, reply);
}

/** Sends a command reply as a reply to the command message, on the platform the command came from (non-critical). */
export async function sendChatCommandReply(
  config: ReplyListenerDaemonConfig,
  message: InboundMessage,
  text: string,
): Promise<void> {
  if (message.platform === "telegram") {
    if (!config.telegramBotToken) return;
    await replyToTelegramMessage(config, {
      chat_id: message.chat,
      text,
      reply_to_message_id: Number(message.messageId),
    });
  } else if (message.platform === "discord-bot") {
    if (!config.discordBotToken) return;
    await replyToDiscordMessage(config, message.chat, message.messageId, text);
  } else if (message.platform === "slack-bot") {
    if (!config.slackBotToken) return;
    try {
      await replySlackThread(config.slackBotToken, message.chat, message.thread ?? message.messageId, text);
    } catch (e) {
      log(`WARN: Failed to send Slack reply: ${e}`);
    }
  } else if (message.platform === "feishu") {
    // Lark is read by this daemon itself, not by a registered adapter: the reply goes through the same Lark client.
    await replyToLarkMessage(config, message, text);
  } else {
    await replyThroughAdapter(message, text);
  }
}

/** Replies to a Lark command message in its chat, with the app that received it; a failed send is only logged. */
async function replyToLarkMessage(config: ReplyListenerDaemonConfig, message: InboundMessage, text: string): Promise<void> {
  const { feishuAppId: appId, feishuAppSecret: appSecret } = config;
  if (!appId || !appSecret || message.appId !== appId) {
    log("WARN: chat command reply not sent: no credentials for the Lark app that received the command");
    return;
  }
  const domain = config.feishuDomain ?? "feishu";
  try {
    const token = await getTenantToken({ fetch, appId, appSecret, domain, now: Date.now() });
    await replyFeishuText({ domain, parentMessageId: message.messageId, text, token });
  } catch (error) {
    if (error instanceof FeishuApiError && error.invalidToken) invalidateTenantToken(appId, domain);
    log(`WARN: Lark chat command reply failed: ${redactTokens(errorText(error))}`);
  }
}

/**
 * Replies through a registered chat adapter's own transport. An unknown platform, or an adapter that cannot reply in
 * the chat a command came from, sends nothing and logs why; a failed send is logged and does not stop the daemon.
 */
async function replyThroughAdapter(message: InboundMessage, text: string): Promise<void> {
  const adapter = platformAdapter(message.platform);
  if (!adapter) {
    log(`WARN: chat command reply not sent: no adapter for platform ${message.platform}`);
    return;
  }
  if (!adapter.replyInChat) {
    log(`WARN: chat command reply not sent: ${message.platform} adapter cannot reply in the chat it came from`);
    return;
  }
  try {
    const result = await adapter.replyInChat(message, text);
    if (!result.success) log(`WARN: ${message.platform} chat command reply not sent: ${result.error ?? "unknown error"}`);
  } catch (error) {
    log(`WARN: ${message.platform} chat command reply failed: ${errorText(error)}`);
  }
}

/**
 * Ends the queue rows of messages that left the chat batcher for good: injected (delivered) or released (dropped).
 * A process killed between the typing of a text and the markDone below injects that text again after the restart. This
 * duplicate is accepted: a row marked done before the typing would instead lose the message whenever the process dies
 * between the two, and that loss is the worse failure.
 */
async function settleRouted(messages: readonly InboundMessage[], outcome: PromptOutcome): Promise<void> {
  for (const message of messages) {
    if (message.row === undefined) continue;
    ingress().markDone(message.row);
    await runPromptHook(message, outcome);
  }
}

/** Injection attempts of a routed message without a queue row; after the last one its sender is told it was not delivered. */
const ROUTED_MAX_ATTEMPTS = 3;
/** The wait before the next attempt of a routed message without a queue row: the rate limit counts a minute. */
const ROUTED_RETRY_MS = 60_000;

/**
 * Puts back a batch whose delivery did not happen. A message with a queue row returns to the queue, which retries it by
 * its own limits; its message id is forgotten first, so the retried copy is not taken for a duplicate. A message without a
 * row goes back to the chat batcher and is released after ROUTED_RETRY_MS. A put-back injection stays whole, rows included:
 * its text is typed as decided, and a row returned to the queue would type that text a second time. After the last attempt
 * the sender of the addressed message gets one reply that it was not delivered. With `deferUntil` the rate limit refused the
 * batch: its queue rows are due again at that time and no queue attempt is counted. Returns true when a batch went back to
 * the batcher.
 */
async function retryRouted(
  config: ReplyListenerDaemonConfig,
  batch: InboundBatch,
  error: string,
  deferUntil?: number,
): Promise<boolean> {
  const unqueued = batch.messages.filter((message) => message.row === undefined);
  const again = batch.attempts + 1 < ROUTED_MAX_ATTEMPTS;
  const waits = again && batch.decided !== undefined && unqueued.length > 0;
  // The queued messages whose last attempt this was: the queue marks their rows dead.
  const ended: InboundMessage[] = [];
  if (!waits) {
    for (const message of batch.messages) {
      if (message.row === undefined) continue;
      routing?.batcher.forget(message);
      adapterDeduper.forget(adapterMessageKey(message.platform, message.messageId));
      if (deferUntil !== undefined) {
        ingress().defer(message.row, deferUntil);
      } else if (ingress().markFailed(message.row, error, Date.now()).state === "dead") {
        ended.push(message);
      }
    }
  }
  // As for a message without a row, the sender of a queued message whose last attempt failed is told it was not delivered.
  if (ended.length > 0) await sendChatCommandReply(config, ended[0], replyRefusalText("not_attempted"));
  if (unqueued.length === 0) return false;
  if (again) {
    const back =
      batch.decided !== undefined
        ? { ...batch, attempts: batch.attempts + 1 }
        : toBatch(batch.match, unqueued, batch.attempts + 1);
    chatRouting().batcher.requeue(back, Date.now() + ROUTED_RETRY_MS);
    return true;
  }
  const target = batch.decided !== undefined ? addressee(batch) : unqueued[0];
  log(`WARN: ${target.platform} message ${target.messageId} not delivered after ${batch.attempts + 1} attempts: ${error}`);
  // A message with a row is the queue's to retry, so only a message without one is told here.
  if (target.row === undefined) await sendChatCommandReply(config, target, replyRefusalText("not_attempted"));
  return false;
}

/** What the log says of a message the rate limit refused: a queue row waits for a free window, a message without one is dropped. */
function refusedFate(message: InboundMessage): string {
  return message.row === undefined ? "dropping" : "waits for a free window";
}

/** The batch of one injection that goes back: it is typed as decided, with the messages it carries. */
function decidedBatch(batch: InboundBatch, injection: Injection): InboundBatch {
  return { match: batch.match, messages: injection.messages, text: batch.text, attempts: batch.attempts, decided: injection };
}

/**
 * Ends the queue rows of messages whose text was typed while its Enter is unconfirmed. They are not retried, so the text is
 * not typed again. The message ids stay known to the deduper and the batcher, so a redelivery is not taken as new.
 */
function markDeadRouted(messages: readonly InboundMessage[], error: string): void {
  for (const message of messages) {
    if (message.row === undefined) continue;
    ingress().markDead(message.row, error);
  }
}

/** Runs the prompt hook of the message's adapter once the message is settled. A failing hook is logged. */
async function runPromptHook(message: InboundMessage, outcome: PromptOutcome): Promise<void> {
  const adapter = platformAdapter(message.platform);
  if (!adapter?.onPromptSettled) return;
  try {
    await adapter.onPromptSettled(message, outcome);
  } catch (error) {
    log(`WARN: ${message.platform} prompt hook failed: ${String(error)}`);
  }
}

/**
 * Poll the X mentions of the bot account on the configured interval. A poll still running is not started again, and
 * a failed poll is logged without the token and retried at the next interval.
 */
/** Whether an X poll is running; a handoff of the listener waits for it. */
let xPolling = false;

/** Starts the X poll timer and returns the function that stops it. */
function startXPolling(x: XReplyConfig, agentCredentials: Record<string, string>): () => void {
  const poll = async (): Promise<void> => {
    if (xPolling) return;
    xPolling = true;
    try {
      await pollXMentions({
        apiBase: "https://api.x.com",
        botUserId: x.botUserId,
        accessToken: x.accessToken,
        refresh: x.refresh,
        allowFrom: x.allowFrom,
        dailyReadLimit: x.dailyReadLimit,
        guests: x.guests,
        log,
        stateFile: join(DEFAULT_STATE_DIR, "x-poll-state.json"),
        ownerCwd: homedir(),
        agentCredentials,
        claudeCommand: "claude",
        now: () => new Date(),
      });
    } catch (error) {
      log(`WARN: X poll failed: ${redactTokens(error instanceof Error ? error.message : String(error))}`);
    } finally {
      xPolling = false;
    }
  };
  void poll();
  const timer = setInterval(() => void poll(), x.pollIntervalMs);
  return () => clearInterval(timer);
}

/** Panes whose title was set by a routed request: only the first request of a pane names it. */
const namedPanes = new Set<string>();

/**
 * Name a routed pane after the first sentence of its first request, at most 40 characters. A pane whose title is
 * set to anything but the host name keeps it, so a title set by hand is never overwritten.
 */
function nameSessionPane(paneId: string, requestText: string): void {
  if (namedPanes.has(paneId)) return;
  namedPanes.add(paneId);
  try {
    const current = tmuxExec(["display-message", "-p", "-t", paneId, "#{pane_title}"], {
      stripTmux: true,
      timeout: 2000,
    }).trim();
    if (current !== "" && current !== hostname()) return;
    const sentence = requestText.split(/[.!?\n]/)[0].trim();
    const title = Array.from(sentence).slice(0, 40).join("").trim();
    if (title === "") return;
    tmuxExec(["select-pane", "-t", paneId, "-T", tmuxFormatEscape(title)], { stripTmux: true, timeout: 2000 });
  } catch {
    // The title is cosmetic: a pane that cannot be renamed keeps its name.
  }
}

/** The message a file refusal answers. Sending a reply needs its platform, chat, thread and id only. */
function refusalTarget(platform: InboundMessage["platform"], chat: string, messageId: string, thread?: string): InboundMessage {
  return { platform, chat, thread, messageId, senderId: "", sender: "", text: "" };
}

/** Tells the sender why a file was not taken, as a reply to its message. Non-critical: a failed send is only logged. */
async function sendFileRefusal(config: ReplyListenerDaemonConfig, message: InboundMessage, text: string): Promise<void> {
  try {
    await sendChatCommandReply(config, message, text);
  } catch (error) {
    log(`WARN: File refusal not sent: ${redactTokens(errorText(error))}`);
  }
}

/** Said to the sender of a file that no route or reply takes, when the bot is addressed: the message names it or replies to it. */
const UNROUTED_REFUSAL = "File not taken: reply to a message from OMC, or set up a chat route.";

/**
 * Refuses the files of a Telegram message that no route or reply takes, when the bot is addressed: the chat is private,
 * or the message names the bot or replies to its message. The bot account is read only when the poll has none; a failed
 * read sends nothing. Nothing happens without OMC_CHANNEL_MEDIA=1.
 */
async function refuseUnroutedTelegramFiles(
  config: ReplyListenerDaemonConfig,
  botToken: string,
  bot: TelegramBot | null,
  msg: any,
  fileCount: number,
): Promise<void> {
  if (!channelMediaEnabled() || fileCount === 0 || String(msg.chat.id) !== config.telegramChatId) return;
  if (msg.from === undefined) return;
  const privateChat = msg.from.id === msg.chat.id;
  if (!privateChat && !(config.authorizedTelegramUserIds ?? []).includes(String(msg.from.id))) return;
  let addressed = privateChat;
  if (!addressed) {
    const identity = bot ?? (await routeIdentity("telegram", () => telegramBotAccount(botToken)));
    if (identity === null) return;
    const inbound = telegramInbound(msg, identity);
    addressed = inbound.mentionsBot === true || inbound.replyToBot === true;
  }
  if (addressed) {
    await sendFileRefusal(config, refusalTarget("telegram", config.telegramChatId ?? "", String(msg.message_id)), UNROUTED_REFUSAL);
  }
}

/** The parts of a Discord message that the refusal of its files reads. */
interface DiscordMessageParts {
  id: string;
  author: { id: string };
  attachments?: DiscordAttachment[];
  mentions?: Array<{ id: string }>;
  referenced_message?: { author: { id: string } } | null;
}

/**
 * Refuses the files of a Discord message that no route or reply takes, when its author is authorized and the message names
 * the bot or replies to its message. The bot account is read only when the poll has none; a failed read sends nothing.
 */
async function refuseUnroutedDiscordFiles(
  config: ReplyListenerDaemonConfig,
  botToken: string,
  botId: string | null,
  msg: DiscordMessageParts,
): Promise<void> {
  if (!channelMediaEnabled() || !config.authorizedDiscordUserIds.includes(msg.author.id)) return;
  if ((msg.attachments?.length ?? 0) === 0) return;
  const id = botId ?? (await routeIdentity("discord", () => discordBotAccountId(botToken)));
  if (id === null) return;
  const addressed = (msg.mentions ?? []).some((user) => user.id === id) || msg.referenced_message?.author.id === id;
  if (addressed) {
    await sendFileRefusal(config, refusalTarget("discord-bot", config.discordChannelId ?? "", msg.id), UNROUTED_REFUSAL);
  }
}

/**
 * Refuses the files of a Slack message that no route or thread takes, when it is in a direct message channel or its text
 * names the bot. The bot user is read only for a channel message; a failed read sends nothing.
 */
async function refuseUnroutedSlackFiles(
  config: ReplyListenerDaemonConfig,
  botToken: string,
  channel: string,
  event: { ts: string; text: string; files?: SlackFile[] },
  thread: string | undefined,
): Promise<void> {
  if (!channelMediaEnabled() || (event.files?.length ?? 0) === 0) return;
  if (!channel.startsWith("D")) {
    const botUserId = await routeIdentity("slack", () => slackBotAccountId(botToken));
    if (botUserId === null || !event.text.includes(`<@${botUserId}>`)) return;
  }
  await sendFileRefusal(config, refusalTarget("slack-bot", channel, event.ts, thread), UNROUTED_REFUSAL);
}

/** A chat route or a room takes the text only. A message with files says so, so the sender knows they were left out. */
function routedText(text: string, hasFiles: boolean): string {
  if (!channelMediaEnabled() || !hasFiles) return text;
  return [text, "[attachment: omitted]"].filter((part) => part !== "").join(" ");
}

/** The Telegram bot account behind the token: replies and mentions are matched against its id and username. */
interface TelegramBot {
  id: string;
  username: string;
}

let telegramBotIdentity: TelegramBot | null = null;

/** GET a Telegram Bot API method; resolves with the `result` of a 2xx response. */
function telegramGet(path: string): Promise<any> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        hostname: "api.telegram.org",
        path,
        method: "GET",
        family: 4, // Force IPv4
        timeout: 10000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          try {
            const body = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
            if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
              resolve(body.result);
            } else {
              reject(new Error(`HTTP ${res.statusCode}`));
            }
          } catch (e) {
            reject(e);
          }
        });
      },
    );

    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("Request timeout"));
    });

    req.end();
  });
}

/** The bot account behind the token, read once with getMe. A failed read throws; the poll retries at the next interval. */
async function telegramBotAccount(token: string): Promise<TelegramBot> {
  if (telegramBotIdentity !== null) return telegramBotIdentity;
  const me = await telegramGet(`/bot${token}/getMe`);
  if (typeof me?.id !== "number" || typeof me.username !== "string") {
    throw new Error("Telegram getMe returned no bot identity");
  }
  const bot: TelegramBot = { id: String(me.id), username: me.username };
  telegramBotIdentity = bot;
  return bot;
}

/** A message names the bot when it has an @username mention of the bot or a text mention of its account. */
function telegramMentionsBot(msg: any, bot: TelegramBot): boolean {
  // With OMC_CHANNEL_MEDIA=1 a caption is the text of the message (telegramInbound), so it can name the bot too.
  const caption = msg.text === undefined && channelMediaEnabled();
  const text: string = (caption ? msg.caption : msg.text) ?? "";
  const mention = `@${bot.username}`.toLowerCase();
  return ((caption ? msg.caption_entities : msg.entities) ?? []).some((entity: any) =>
    entity.type === "mention"
      ? text.slice(entity.offset, entity.offset + entity.length).toLowerCase() === mention
      : entity.type === "text_mention" && String(entity.user?.id) === bot.id,
  );
}

function telegramInbound(msg: any, bot: TelegramBot): InboundMessage {
  const sender = msg.from ?? {};
  const repliedToId = msg.reply_to_message?.from?.id;
  return {
    platform: "telegram",
    chat: String(msg.chat.id),
    thread: msg.message_thread_id === undefined ? undefined : String(msg.message_thread_id),
    senderId: String(sender.id ?? ""),
    sender: String(sender.username ?? sender.first_name ?? sender.id ?? ""),
    messageId: String(msg.message_id),
    // A caption is text only with OMC_CHANNEL_MEDIA=1; without it a photo message carries no text, as before.
    text: msg.text ?? (channelMediaEnabled() ? msg.caption : undefined) ?? "",
    // Only a reply to a message of this bot account counts as a mention; replies to other bots do not.
    replyToBot: repliedToId !== undefined && String(repliedToId) === bot.id,
    mentionsBot: telegramMentionsBot(msg, bot),
    sentAt: msg.date === undefined ? undefined : msg.date * 1000,
  };
}

/**
 * Inject reply text into a tmux pane after verification and sanitization.
 *
 * Returns true if injection succeeded, false otherwise.
 */
export type ReplyInjectionStep =
  | { kind: "literal"; value: string }
  | { kind: "key"; value: string };

/**
 * Marks where the attachment parts start in an inbound text. composeInboundText removes it from the sender's text, so
 * buildReplyInjectionSteps can cut the sender's text to maxMessageLength and keep every saved file's part whole.
 */
export const PARTS_SEPARATOR = "\uE000";

/** The sender's text, then its attachment parts after PARTS_SEPARATOR. Empty parts are dropped. */
export function composeInboundText(text: string, parts: readonly string[]): string {
  const head = text.replace(/\uE000/g, "");
  const tail = parts.filter((part) => part !== "").join(" ");
  return tail === "" ? head : `${head}${PARTS_SEPARATOR}${tail}`;
}

function prefixedReply(
  text: string,
  platform: string,
  config: Pick<ReplyListenerDaemonConfig, "includePrefix">,
): string {
  return (config.includePrefix ? `[reply:${platform}] ` : "") + text;
}

function sanitizeReplyText(
  text: string,
  platform: string,
  config: Pick<ReplyListenerDaemonConfig, "includePrefix">,
): string {
  return sanitizeReplyInput(prefixedReply(text, platform, config));
}

/** The inverse of escapeReplyInput, apart from the trim: it undoes the escapes and nothing else. */
function unescapeReplyInput(text: string): string {
  return text.replace(/\\(\\|`|\$(?=[({]))/g, "$1");
}

/**
 * The forms in which a text that was typed into a pane (the argument of the command that typed it) can stand in
 * the message of an error from that command, which Node builds as `Command failed: <file> <arguments joined by
 * spaces>`. Every layer that is put around the argument on its way to such a message belongs here:
 * - quoteForCmd: tmux as a `.cmd` or `.bat` wrapper on native Windows gets every argument quoted (resolveTmuxInvocation
 *   in tmux-utils.ts): wrapped in quotes, with every `"` and `%` doubled. The doubled quotes end a quoted value for
 *   the scan, so the text cannot be redacted in this form. It throws for NUL, CR and LF, so such a text cannot stand
 *   in a command line in this form;
 * - the argument as it is: tmux on every other system, a native Windows tmux.exe, Herdr (execFile, no shell).
 * The escapes of escapeReplyInput are part of the typed text itself.
 */
const TYPED_TEXT_FORMS: ReadonlyArray<(typed: string) => string> = [(typed) => quoteForCmd(typed), (typed) => typed];

/**
 * A text that was typed into a pane (`literal`) and, when the caller has it, the form in which it goes to the log
 * (`logged`: see typedReplyForLog). `literal` is cut at maxMessageLength, so a key that runs over the cut is only
 * a fragment in it, too short to be recognized; `logged` is made from the whole reply, so it is not.
 */
interface TypedText {
  literal: string;
  logged?: string;
}

/**
 * `text` with every typed text that stands in it, in any of its forms (TYPED_TEXT_FORMS), replaced by the same text
 * redacted as it was written, in the same form. The scan then never sees a layer that changes where a value ends.
 * A typed text that comes with its `logged` form is replaced by that; any other is redacted as it stands.
 */
function maskTypedText(text: string, typed: readonly TypedText[]): string {
  let masked = text;
  for (const { literal, logged } of typed) {
    const redacted = logged ?? escapeReplyInput(redactTokens(unescapeReplyInput(literal)));
    if (redacted === literal) continue; // the redaction changes nothing; an empty text is never changed, so no form below is empty
    for (const form of TYPED_TEXT_FORMS) {
      try {
        masked = masked.split(form(literal)).join(form(redacted));
      } catch {
        // this form cannot hold the text (quoteForCmd refuses NUL, CR and LF)
      }
    }
  }
  return masked;
}

/**
 * An error text that holds the typed text of a command: first the typed text is masked as it was written (see
 * maskTypedText), then the whole text is redacted with the escapes of the typed text undone, which also catches
 * what is not in a known form, as before.
 */
function redactTypedText(text: string, typed: readonly TypedText[]): string {
  return redactTokens(unescapeReplyInput(maskTypedText(text, typed)));
}

/**
 * The text of an error from a tmux send-keys command for the daemon log. The message of such an error is the
 * command line, and it holds the reply as it was typed: in the escaped form of escapeReplyInput and, with a `.cmd`
 * wrapper, in the quoting of quoteForCmd (see TYPED_TEXT_FORMS). With the switch on the typed texts of `steps`
 * are redacted as they were written (see redactTypedText); with it off the message is logged as it is. The typed
 * text is cut, so it is the log form of the whole reply (see loggedReplyOf) that is put in its place.
 */
function sendKeysErrorText(error: unknown, steps: readonly ReplyInjectionStep[]): string {
  const message = error instanceof Error ? error.message : String(error);
  if (!keyShapesEnabled()) return message;
  const logged = loggedReplyOf(steps); // buildReplyInjectionSteps makes one literal step, the reply
  return redactTypedText(
    message,
    steps.flatMap((step) => (step.kind === "literal" ? [{ literal: step.value, logged }] : [])),
  );
}

/**
 * The text of an error from the Herdr CLI for the daemon log. For plain-text stderr the error message holds
 * only the first 300 characters, while `detail` keeps all of it, so the message is rebuilt from the whole
 * stderr: redacted first and cut afterwards (see redactedPrefix). Every other error keeps its own message,
 * except that, for a command that typed a reply (`typed` is the text it typed) and with the switch on, the typed
 * text is redacted as it was written wherever it stands in the stderr or the message (see maskTypedText): when
 * Herdr printed nothing to stderr the message is the command line of the failed process, and the command line
 * holds the reply as it was typed (see sendKeysErrorText). `logged` is the log form of the typed reply (see
 * typedReplyForLog).
 */
function herdrErrorText(error: unknown, typed?: string, logged?: string): string {
  if (!(error instanceof Error)) return String(error);
  const typedTexts: TypedText[] = typed !== undefined && keyShapesEnabled() ? [{ literal: typed, logged }] : [];
  if (error instanceof HerdrError && error.detail) {
    const stderr = error.detail.trim();
    const prefix = `herdr_${error.code}: `;
    if (error.message === prefix + stderr.slice(0, 300)) {
      return prefix + redactedPrefix(maskTypedText(stderr, typedTexts), 300);
    }
  }
  return typedTexts.length > 0 ? redactTypedText(error.message, typedTexts) : error.message;
}

/**
 * The reply as it is typed into a pane (see buildReplyInjectionSteps), for the daemon log: the whole reply is
 * redacted first and cut afterwards (see redactedPrefix), as the escapes of escapeReplyInput are added after the
 * redaction. The typed text itself is cut at maxMessageLength before anything can redact it, so a key that runs
 * over the cut is a fragment in it that is too short to be recognized. It is the text that replaces the typed one
 * in the message of an error from the command that typed it.
 */
function typedReplyForLog(
  text: string,
  platform: string,
  config: Pick<ReplyListenerDaemonConfig, "includePrefix" | "maxMessageLength">,
): string {
  return redactedPrefix(
    stripReplyInput(prefixedReply(text, platform, config)),
    config.maxMessageLength,
    escapeReplyInput,
  );
}

/** For the steps that buildReplyInjectionSteps made: the log form of the reply they type (see typedReplyForLog). */
const loggedReplies = new WeakMap<readonly ReplyInjectionStep[], () => string>();

/** The log form of the reply that `steps` type, made from the whole reply, or undefined for steps built by hand. */
function loggedReplyOf(steps: readonly ReplyInjectionStep[]): string | undefined {
  return loggedReplies.get(steps)?.();
}

/**
 * The first 50 characters of the injected reply for the daemon log. The reply is redacted before it is cut
 * (see redactedPreview), not after: a key that starts shortly before the cut would otherwise be logged as
 * a fragment that is too short to be recognized. It is also redacted before the escapes of sanitizeReplyInput
 * are added (see escapeReplyInput): they double every backslash, which turns `"a\"b"` into a quoted value
 * that ends after `a\\` and leaves `b` visible. What is typed into the pane is not changed.
 */
export function replyLogPreview(
  text: string,
  platform: string,
  config: Pick<ReplyListenerDaemonConfig, "includePrefix" | "maxMessageLength">,
): string {
  return redactedPreview(
    stripReplyInput(prefixedReply(text, platform, config)),
    50,
    config.maxMessageLength,
    escapeReplyInput,
  );
}

/** The header of a Feishu envelope: it stays in the pane, while the reply itself goes to the file. */
const FEISHU_ENVELOPE_HEADER = /^\[Feishu \| [^\]\r\n]*\] /;

/** The inbox of a pane's project, else of the directory the pane runs in, else the global state (Herdr, or tmux fails). */
function replyFilesDir(paneId: string, mapping?: SessionMapping): string {
  if (mapping?.projectPath) return join(projectOmcRoot(mapping.projectPath), "inbox", "replies");
  if (!isHerdrPaneId(paneId)) {
    try {
      const cwd = tmuxExec(["display-message", "-p", "-t", paneId, "#{pane_current_path}"], {
        stripTmux: true,
        timeout: 2000,
      }).trim();
      if (cwd) return join(projectOmcRoot(cwd), "inbox", "replies");
    } catch {
      // the pane cannot be asked: the global state takes the file
    }
  }
  return getGlobalOmcStatePath("notify", "replies");
}

/**
 * The text to type into a pane for `text`: the reply itself, or, for a long or multi-line reply, a line with the path of
 * the file that holds it (see reply-text-file.ts). A route (no mapping) cuts its multi-line reply to maxMessageLength
 * before it is saved. Null when the file cannot be written; the reply is then not typed.
 * @internal Exported for testing only.
 */
export function replyForPane(
  paneId: string,
  text: string,
  platform: string,
  config: Pick<ReplyListenerDaemonConfig, "includePrefix" | "maxMessageLength">,
  mapping?: SessionMapping,
): string | null {
  if (!replyTextFileEnabled()) return text;
  const at = text.indexOf(PARTS_SEPARATOR);
  const senderText = at < 0 ? text : text.slice(0, at);
  const partsText = at < 0 ? "" : text.slice(at + PARTS_SEPARATOR.length);
  const header = platform === "feishu" ? (FEISHU_ENVELOPE_HEADER.exec(senderText)?.[0] ?? "") : "";
  let body = senderText.slice(header.length);
  const multiline = /[\r\n]/.test(body.trim());
  // A one-line reply that fits is typed as it is; a route only gets a file for its multi-line text.
  const fits = sanitizeReplyText(senderText, platform, config).length <= config.maxMessageLength;
  if (!multiline && (mapping === undefined || fits)) return text;
  if (mapping === undefined) body = body.slice(0, config.maxMessageLength);
  let path: string;
  try {
    path = saveReplyText(replyFilesDir(paneId, mapping), body);
  } catch (error) {
    log(`ERROR: Failed to save the reply for pane ${paneId}: ${errorText(error)}`);
    return null;
  }
  return composeInboundText(header.trim(), [replyFilePart(path), partsText]);
}

export function buildReplyInjectionSteps(
  text: string,
  platform: string,
  config: Pick<ReplyListenerDaemonConfig, "includePrefix" | "maxMessageLength">,
  mapping?: Pick<
    SessionMapping,
    "event" | "askUserQuestionOptionCount" | "askUserQuestionAllowOther"
  >,
): ReplyInjectionStep[] {
  // Only the sender's text is cut to maxMessageLength; the attachment parts after PARTS_SEPARATOR are kept whole.
  const at = text.indexOf(PARTS_SEPARATOR);
  const senderText = at < 0 ? text : text.slice(0, at);
  const partsText = at < 0 ? "" : text.slice(at + PARTS_SEPARATOR.length);
  const truncated =
    sanitizeReplyText(senderText, platform, config).slice(0, config.maxMessageLength) +
    (partsText === "" ? "" : ` ${sanitizeReplyText(partsText, platform, { includePrefix: false })}`);
  let steps: ReplyInjectionStep[];

  if (
    mapping?.event === "ask-user-question" &&
    mapping.askUserQuestionAllowOther !== false &&
    Number.isFinite(mapping.askUserQuestionOptionCount)
  ) {
    const optionCount = Math.max(
      0,
      Math.floor(mapping.askUserQuestionOptionCount ?? 0),
    );
    steps = [
      ...Array.from({ length: optionCount }, () => ({
        kind: "key" as const,
        value: "Down",
      })),
      { kind: "key", value: "Enter" },
      { kind: "literal", value: truncated },
      { kind: "key", value: "Enter" },
    ];
  } else {
    steps = [
      { kind: "literal", value: truncated },
      { kind: "key", value: "Enter" },
    ];
  }
  loggedReplies.set(steps, () => typedReplyForLog(text, platform, config));
  return steps;
}

export function sendReplyInjectionSteps(
  paneId: string,
  steps: ReplyInjectionStep[],
): boolean {
  try {
    for (const step of steps) {
      if (step.kind === "literal") {
        // `--` is added only for a reply that begins with a hyphen, which tmux would read as an option.
        const endOfOptions = step.value.startsWith("-") ? ["--"] : [];
        tmuxExec(["send-keys", "-t", paneId, "-l", ...endOfOptions, step.value], {
          stripTmux: true,
          timeout: 2000,
        });
      } else {
        tmuxExec(["send-keys", "-t", paneId, step.value], {
          stripTmux: true,
          timeout: 2000,
        });
      }
    }
    return true;
  } catch (error) {
    log(
      `ERROR: Failed to send reply injection steps to pane ${paneId}: ${sendKeysErrorText(error, steps)}`,
    );
    return false;
  }
}

/**
 * Inject a reply into a Herdr agent pane through the semantic agent surface.
 *
 * herdrSendPrompt types the sanitized text and submits it in one
 * submission-verified step (the literal + Enter pair the tmux path sends).
 * The ask-user-question Down/Enter menu walk is a tmux-keyboard artifact;
 * Herdr delivers the typed reply itself, which Claude's question UI accepts.
 */
export async function injectReplyIntoHerdrPane(
  paneId: string,
  text: string,
  platform: string,
  config: ReplyListenerDaemonConfig,
  mapping?: SessionMapping,
): Promise<boolean> {
  let content = "";
  try {
    content = await captureHerdrWorkerPane(paneId, 15);
  } catch (error) {
    log(
      `WARN: Failed to capture herdr pane ${paneId}: ${herdrErrorText(error)}`,
    );
  }

  if (!content.trim()) {
    // An empty or failed capture alone is inconclusive. Prune the mapping only
    // when Herdr confirms no agent runs in the pane; keep it when Herdr itself
    // cannot be queried so the next poll can retry.
    let alive: boolean;
    try {
      alive = await isHerdrWorkerAlive(paneId);
    } catch {
      alive = true;
    }
    if (!alive) {
      log(`WARN: Herdr pane ${paneId} has no running agent. Removing its mappings.`);
      removeMessagesByPane(paneId);
    } else {
      log(`WARN: Herdr pane ${paneId} capture was empty or inconclusive. Retrying on next poll.`);
    }
    return false;
  }

  // A Herdr pane whose agent has exited shows its shell; Herdr tells whether the agent still runs.
  let running = false;
  try {
    running = await isHerdrWorkerAlive(paneId);
  } catch {
    running = false;
  }
  if (!running || !paneAcceptsReply(content, mapping?.event === "ask-user-question")) {
    log(`WARN: Herdr pane ${paneId} is not at the agent input field. Skipping injection.`);
    return false;
  }

  const typed = replyForPane(paneId, text, platform, config, mapping);
  if (typed === null) return false;
  const steps = buildReplyInjectionSteps(typed, platform, config, mapping);
  const preview = steps.find((step) => step.kind === "literal")?.value ?? "";

  try {
    await herdrSendPrompt(paneId, preview);
    log(
      `Injected reply from ${platform} into herdr pane ${paneId}: "${replyLogPreview(typed, platform, config)}"`,
    );
    return true;
  } catch (error) {
    log(
      `ERROR: Failed to inject reply into herdr pane ${paneId}: ${herdrErrorText(error, preview, loggedReplyOf(steps))}`,
    );
    return false;
  }
}

/**
 * Whether the /stop reply command is enabled. Off unless OMC_REPLY_STOP is "1".
 */
function replyStopEnabled(): boolean {
  return process.env.OMC_REPLY_STOP === "1";
}

/**
 * True when a reply is exactly the /stop command, ignoring surrounding whitespace and letter case.
 * @internal Exported for testing only.
 */
export function isStopCommand(text: string): boolean {
  return text.trim().toLowerCase() === "/stop";
}

/**
 * The confirmation sent back to the chat once a reply was delivered. A /stop that
 * interrupted the session is confirmed as such; every other reply keeps the injection text.
 * @internal Exported for testing only.
 */
export function replyConfirmationText(text: string): string {
  return replyStopEnabled() && isStopCommand(text)
    ? "Interrupt sent to the session."
    : "Injected into Claude Code session.";
}

/**
 * Send Escape to the session in a pane, which interrupts the current response or tool call.
 * Herdr panes go through the agent surface; tmux panes through send-keys.
 */
export async function sendInterruptToPane(paneId: string): Promise<boolean> {
  if (isHerdrPaneId(paneId)) {
    try {
      await herdrSendKey(paneId, "esc");
      log(`Sent interrupt to herdr pane ${paneId}`);
      return true;
    } catch (error) {
      log(`ERROR: Failed to send interrupt to herdr pane ${paneId}: ${herdrErrorText(error)}`);
      return false;
    }
  }

  try {
    tmuxExec(["send-keys", "-t", paneId, "Escape"], {
      stripTmux: true,
      timeout: 2000,
    });
    log(`Sent interrupt to pane ${paneId}`);
    return true;
  } catch (error) {
    log(
      `ERROR: Failed to send interrupt to pane ${paneId}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return false;
  }
}

/** The chat text for a reply the pane did not take. After an `unconfirmed` send, part of it may have been typed. */
export function replyRefusalText(outcome: PaneSendOutcome): string {
  return outcome === "unconfirmed"
    ? "Part of your reply may have reached the agent. Check the agent's panel before sending it again."
    : "Your reply was not delivered to the agent. Send it again when the agent is idle.";
}

/** Tells the chat of a queued reply that the pane did not take it. Only Telegram chats are told so far. */
async function refuseIngress(
  config: ReplyListenerDaemonConfig,
  payload: IngressPayload,
  outcome: PaneSendOutcome,
): Promise<void> {
  if (payload.platform === "telegram") {
    await sendTelegramReply(config, Number(payload.messageRef), replyRefusalText(outcome));
  }
}

/** Sends one reply and reports its outcome; `unconfirmed` means some keys were typed into the pane. */
export async function injectReplyResult(
  paneId: string,
  text: string,
  platform: string,
  config: ReplyListenerDaemonConfig,
  mapping?: SessionMapping,
): Promise<PaneSendOutcome> {
  return injectReplyOutcome(paneId, text, platform, config, mapping, (pane, value) =>
    sendToPane(pane, value, true) ? "delivered" : "not_attempted",
  );
}

/** The socket path of the tmux server a pane belongs to, or null when tmux does not report it. */
function paneSocketPath(paneId: string): string | null {
  try {
    const socket = tmuxExec(
      ["display-message", "-p", "-t", paneId, "#{socket_path}"],
      { stripTmux: true, timeout: 5000 },
    ).trim();
    return socket === "" ? null : socket;
  } catch {
    return null;
  }
}

/** Sends one reply; `sendText` types the text into a tmux pane and reports how far it got. */
async function injectReplyOutcome(
  paneId: string,
  text: string,
  platform: string,
  config: ReplyListenerDaemonConfig,
  mapping: SessionMapping | undefined,
  sendText: (paneId: string, text: string) => PaneSendOutcome,
): Promise<PaneSendOutcome> {
  const interrupt = replyStopEnabled() && isStopCommand(text);
  const sendInterrupt = async (): Promise<PaneSendOutcome> =>
    (await sendInterruptToPane(paneId)) ? "delivered" : "not_attempted";

  // Herdr pane ids (wN:pM) route to the Herdr agent surface; tmux panes
  // keep the send-keys path below.
  if (isHerdrPaneId(paneId)) {
    if (interrupt) return sendInterrupt();
    return (await injectReplyIntoHerdrPane(paneId, text, platform, config, mapping))
      ? "delivered"
      : "not_attempted";
  }

  // Reads the pane, checks it and types into it. Under the pane input lock when OMC_CHANNEL_MEDIA=1 (see below).
  const typeIntoPane = async (): Promise<PaneSendOutcome> => {
    // 1. Verify pane has content (non-empty pane = active session per registry)
    const content = capturePaneContent(paneId, 15);

    if (!content.trim()) {
      log(
        `WARN: Pane ${paneId} appears empty. Skipping injection, removing stale mapping.`,
      );
      removeMessagesByPane(paneId);
      return "not_attempted";
    }

    if (interrupt) return sendInterrupt();

    // Type only into a pane whose agent still runs: a pane whose agent exited shows its shell, which the screen
    // cannot tell apart. A trust prompt or a choice dialog gets no reply, except the ask-user-question dialog that the reply answers.
    if (
      (await providerRunningInPaneAsync(paneId)) !== true ||
      !paneAcceptsReply(content, mapping?.event === "ask-user-question")
    ) {
      log(`WARN: Pane ${paneId} is not at the agent input field. Skipping injection.`);
      return "not_attempted";
    }

    const typed = replyForPane(paneId, text, platform, config, mapping);
    if (typed === null) return "not_attempted";
    const steps = buildReplyInjectionSteps(typed, platform, config, mapping);
    const preview = steps.find((step) => step.kind === "literal")?.value ?? "";

    let outcome: PaneSendOutcome;
    if (mapping?.event === "ask-user-question") {
      // Several tmux calls: a failure can come after some keys were typed.
      outcome = sendReplyInjectionSteps(paneId, steps) ? "delivered" : "unconfirmed";
    } else {
      outcome = sendText(paneId, preview);
    }

    if (outcome === "delivered") {
      log(
        `Injected reply from ${platform} into pane ${paneId}: "${replyLogPreview(typed, platform, config)}"`,
      );
    } else {
      log(`ERROR: Failed to inject reply into pane ${paneId}`);
    }

    return outcome;
  };

  // /stop only sends Escape, so it takes no lock. A pane whose socket cannot be read is typed into without one.
  if (interrupt || !channelMediaEnabled()) return typeIntoPane();
  const socketPath = paneSocketPath(paneId);
  if (socketPath === null) return typeIntoPane();
  const locked = await withPaneInputLock(socketPath, paneId, 15_000, typeIntoPane);
  if (locked !== PANE_INPUT_BUSY) return locked;
  log(`WARN: Pane ${paneId} input lock is still busy, typing without it.`);
  return typeIntoPane();
}

/**
 * Types a chat message's reply into its session's pane. When the pane does not take it, the chat of the message is told
 * that it was not delivered, as the Telegram paths tell it. Returns true when the reply reached the pane.
 */
async function injectReplyTellingChat(
  config: ReplyListenerDaemonConfig,
  message: InboundMessage,
  paneId: string,
  text: string,
  platform: string,
  mapping?: SessionMapping,
): Promise<boolean> {
  const outcome = await injectReplyOutcome(paneId, text, platform, config, mapping, (pane, value) =>
    sendToPane(pane, value, true) ? "delivered" : "not_attempted",
  );
  if (outcome === "delivered") return true;
  await sendChatCommandReply(config, message, replyRefusalText(outcome));
  return false;
}

/**
 * Deliver one reply to the pane of its session; true when it reached the pane.
 * @internal Exported for testing only.
 */
export async function injectReply(
  paneId: string,
  text: string,
  platform: string,
  config: ReplyListenerDaemonConfig,
  mapping?: SessionMapping,
): Promise<boolean> {
  const outcome = await injectReplyOutcome(paneId, text, platform, config, mapping, (pane, value) =>
    sendToPane(pane, value, true) ? "delivered" : "not_attempted",
  );
  return outcome === "delivered";
}

// ============================================================================
// Ingress Queue (OMC_CHANNELS_OPS=1)
// ============================================================================

/** A platform reply waiting for injection; `messageRef` is the platform message to acknowledge afterwards. */
interface IngressPayload {
  paneId: string;
  text: string;
  platform: "telegram" | "discord" | "slack";
  mapping?: SessionMapping;
  messageRef: string;
  /** A Telegram voice transcript: the voice origin is recorded when it is delivered. */
  voice?: boolean;
}

let ingressQueue: IngressQueue | null = null;

function ingress(): IngressQueue {
  if (!ingressQueue) {
    ingressQueue = openIngressQueue(ingressQueuePath());
  }
  return ingressQueue;
}

/** Queues a reply; the caller saves the platform offset only after this returns. */
function enqueueInjection(payload: IngressPayload): void {
  ingress().enqueue(payload.platform, payload);
  log(`Queued ${payload.platform} reply for pane ${payload.paneId}`);
}

/**
 * The reaction that confirms an injected Discord or Slack reply. With OMC_CHANNEL_MEDIA=1 it is the inbox emoji, which the
 * first phase replaces; without it, the check mark.
 */
function injectionReaction(platform: "discord-bot" | "slack-bot"): string {
  if (channelMediaEnabled()) return INJECTION_REACTIONS[platform];
  return platform === "discord-bot" ? "✅" : "white_check_mark";
}

/** Confirmation reaction and channel notice after a Discord reply was injected (non-critical). */
async function acknowledgeDiscordInjection(
  config: ReplyListenerDaemonConfig,
  msg: { id: string; content?: string },
): Promise<void> {
  // Send confirmation reaction (non-critical)
  try {
    await fetch(
      `https://discord.com/api/v10/channels/${config.discordChannelId}/messages/${msg.id}/reactions/${encodeURIComponent(injectionReaction("discord-bot"))}/@me`,
      {
        method: "PUT",
        headers: { Authorization: `Bot ${config.discordBotToken}` },
        signal: AbortSignal.timeout(5000),
      },
    );
  } catch (e) {
    log(`WARN: Failed to add confirmation reaction: ${e}`);
  }

  // Send injection notification to channel (non-critical)
  try {
    const mentionPrefix = config.discordMention ? `${config.discordMention} ` : "";
    const feedbackAllowedMentions = config.discordMention
      ? parseMentionAllowedMentions(config.discordMention)
      : { parse: [] as string[] };
    await fetch(
      `https://discord.com/api/v10/channels/${config.discordChannelId}/messages`,
      {
        method: "POST",
        headers: {
          Authorization: `Bot ${config.discordBotToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          content: `${mentionPrefix}${replyConfirmationText(msg.content ?? "")}`,
          message_reference: { message_id: msg.id },
          allowed_mentions: feedbackAllowedMentions,
        }),
        signal: AbortSignal.timeout(5000),
      },
    );
  } catch (e) {
    log(`WARN: Failed to send injection channel notification: ${e}`);
  }
}

/** Sends one plain reply to a Telegram message (non-critical). */
async function replyToTelegramMessage(
  config: ReplyListenerDaemonConfig,
  reply: { chat_id: string | undefined; text: string; reply_to_message_id: number },
): Promise<void> {
  try {
    const replyBody = JSON.stringify(reply);

    await new Promise<void>((resolve) => {
      const replyReq = httpsRequest(
        {
          hostname: "api.telegram.org",
          path: `/bot${config.telegramBotToken}/sendMessage`,
          method: "POST",
          family: 4,
          headers: {
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(replyBody),
          },
          timeout: 5000,
        },
        (res) => {
          res.resume(); // Drain response
          resolve();
        },
      );

      replyReq.on("error", () => resolve());
      replyReq.on("timeout", () => {
        replyReq.destroy();
        resolve();
      });

      replyReq.write(replyBody);
      replyReq.end();
    });
  } catch (e) {
    log(`WARN: Failed to send Telegram reply: ${e}`);
  }
}

/** Posts `body` as a reply to a Telegram message. Non-critical: a failure is logged and the caller's result stands. */
async function sendTelegramReply(
  config: ReplyListenerDaemonConfig,
  messageId: number,
  body: string,
): Promise<void> {
  await replyToTelegramMessage(config, { chat_id: config.telegramChatId, text: body, reply_to_message_id: messageId });
}

/**
 * Confirmation reply to a Telegram message after its reply (text or voice) was injected; `text` is what was injected.
 * Non-critical: the request has a 5 s timeout, and a failure does not change the injection result.
 */
async function acknowledgeTelegramInjection(
  config: ReplyListenerDaemonConfig,
  messageId: number,
  text: string,
): Promise<void> {
  await sendTelegramReply(config, messageId, replyConfirmationText(text));
}

/** Plain reply to one Discord message in one channel (non-critical). */
async function replyToDiscordMessage(
  config: ReplyListenerDaemonConfig,
  channelId: string,
  messageId: string,
  body: string,
): Promise<void> {
  try {
    await fetch(`https://discord.com/api/v10/channels/${channelId}/messages`, {
      method: "POST",
      headers: {
        Authorization: `Bot ${config.discordBotToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        content: body,
        message_reference: { message_id: messageId },
        allowed_mentions: { parse: [] as string[] },
      }),
      signal: AbortSignal.timeout(5000),
    });
  } catch (e) {
    log(`WARN: Failed to send Discord reply: ${e}`);
  }
}

/** Confirmation reaction on a Slack message after its reply was injected (non-critical). */
async function acknowledgeSlackInjection(
  botToken: string,
  channelId: string,
  ts: string,
): Promise<void> {
  try {
    const { addSlackReaction } = await import("./slack-socket.js");
    await addSlackReaction(botToken, channelId, ts, injectionReaction("slack-bot"));
  } catch (e) {
    log(`WARN: Failed to add Slack reaction: ${e}`);
  }
}

async function acknowledgeIngress(
  config: ReplyListenerDaemonConfig,
  payload: IngressPayload,
): Promise<void> {
  if (payload.platform === "discord") {
    await acknowledgeDiscordInjection(config, { id: payload.messageRef, content: payload.text });
  } else if (payload.platform === "telegram") {
    await acknowledgeTelegramInjection(config, Number(payload.messageRef), payload.text);
  } else if (config.slackBotToken && config.slackChannelId) {
    await acknowledgeSlackInjection(
      config.slackBotToken,
      config.slackChannelId,
      payload.messageRef,
    );
  }
}

/**
 * Phase reactions for a reply that the ingress queue injected; the queue path has no follow of its own. Called after the
 * confirmation, so the first phase replaces the confirmation reaction.
 */
function followIngressPhases(config: ReplyListenerDaemonConfig, payload: IngressPayload, injectedAt: number): void {
  if (payload.mapping === undefined) return;
  if (payload.platform === "telegram") {
    followPhaseReactions(config, "telegram", payload.messageRef, payload.mapping, injectedAt, payload.text);
  } else if (payload.platform === "discord") {
    followPhaseReactions(config, "discord-bot", payload.messageRef, payload.mapping, injectedAt, payload.text);
  } else if (config.slackBotToken && config.slackChannelId) {
    followPhaseReactions(config, "slack-bot", payload.messageRef, payload.mapping, injectedAt, payload.text);
  }
}

/**
 * True when the session of a queued reply is still registered on the pane the reply was queued for. A tmux pane id
 * is reused after the server restarts, so a reply must not be typed into whatever pane now carries that id.
 */
function sessionStillOnPane(payload: IngressPayload): boolean {
  if (!payload.mapping) return false;
  return lookupBySessionId(payload.mapping.sessionId)?.tmuxPaneId === payload.paneId;
}

/**
 * Hands one durable inbound message to the reply path. beforePrompt may drop it. A failed reply is returned to the queue
 * for retry. A message the chat batcher holds stays held until its text is injected or released, and onPromptSettled
 * runs only once the message is delivered or dropped for good. A failing hook is logged.
 */
async function drainAdapterInbound(
  message: InboundMessage,
  config: ReplyListenerDaemonConfig,
  state: ReplyListenerState,
  rateLimiter: RateLimiter,
): Promise<DeliveryOutcome> {
  const adapter = platformAdapter(message.platform);
  if (adapter?.beforePrompt && !(await adapter.beforePrompt(message))) return "delivered";
  const result = await handleAdapterMessage(message, config, state, rateLimiter);
  if (result.outcome === "failed") return result.deferUntil === undefined ? "retry" : { deferUntil: result.deferUntil };
  if (result.held) return "held";
  await runPromptHook(message, result.disposition.accepted ? "delivered" : "dropped");
  return "delivered";
}

/** Injects every queued reply that is due. Called once per poll cycle while OMC_CHANNELS_OPS=1 or a webhook channel runs. */
export async function drainIngressQueue(
  config: ReplyListenerDaemonConfig,
  state: ReplyListenerState,
  rateLimiter: RateLimiter,
): Promise<void> {
  const result = await drainIngress(ingress(), async (row): Promise<DeliveryOutcome> => {
    if (isAdapterInboundPayload(row.payload)) {
      return drainAdapterInbound(
        { ...row.payload.message, row: row.id, recipient: parseRouteRecipient(row.recipient) },
        config,
        state,
        rateLimiter,
      );
    }
    const payload = row.payload as IngressPayload;
    if (!sessionStillOnPane(payload)) {
      log(`WARN: Queued reply for pane ${payload.paneId} no longer belongs to its session, not injected`);
      return "dead";
    }
    const injectedAt = Date.now();
    const outcome = await injectReplyOutcome(
      payload.paneId,
      payload.text,
      payload.platform,
      config,
      payload.mapping,
      sendToPaneOutcome,
    );
    if (outcome === "unconfirmed") {
      log(`WARN: Reply for pane ${payload.paneId} may have reached the pane, not retried`);
      await refuseIngress(config, payload, outcome);
      return "dead";
    }
    if (outcome !== "delivered") {
      // The row goes dead after its last attempt, so the chat hears about the refusal once.
      if (row.attempts + 1 >= INGRESS_MAX_ATTEMPTS) await refuseIngress(config, payload, outcome);
      return "retry";
    }
    state.messagesInjected++;
    if (payload.voice && payload.mapping) {
      state.voiceOrigin = { at: new Date().toISOString(), sessionId: payload.mapping.sessionId };
      writeDaemonState(state);
    }
    await acknowledgeIngress(config, payload);
    followIngressPhases(config, payload, injectedAt);
    return "delivered";
  });
  state.errors += result.failed;
}

/** Failures are recorded only until the first poll cycle ends. */
let startingUp = true;

function noteStartupFailure(
  state: ReplyListenerState,
  platform: StartupPlatform,
  reason: string,
): void {
  if (!channelOpsEnabled() || !startingUp) return;
  state.startupFailures = recordStartupFailure(
    state.startupFailures ?? [],
    platform,
    reason,
  );
}

/**
 * The platforms the poll cycle and the Slack listener act on, under the same conditions. Feishu and X are
 * included so that the daemon exits 1 only when every poller failed, not when the platforms above did.
 * @internal Exported for testing only.
 */
export function configuredPlatforms(
  config: ReplyListenerDaemonConfig,
): StartupPlatform[] {
  const platforms: StartupPlatform[] = [];
  if (config.telegramBotToken && config.telegramChatId) platforms.push("telegram");
  if (
    config.discordBotToken &&
    config.discordChannelId &&
    config.authorizedDiscordUserIds.length > 0
  ) {
    platforms.push("discord");
  }
  if (config.slackAppToken && config.slackBotToken && config.slackChannelId) {
    platforms.push("slack");
  }
  if (
    config.feishuAppId &&
    config.feishuAppSecret &&
    config.feishuChatId &&
    (config.authorizedFeishuOpenIds ?? []).length > 0
  ) {
    platforms.push("feishu");
  }
  if (config.x) platforms.push("x");
  return platforms;
}

/** Notes a chat or person the listener has seen (OMC_CHANNELS_OPS=1). Recording never stops a reply. */
function noteObservedContact(
  sighting: ContactSighting,
  lookupName?: () => Promise<string | undefined>,
): void {
  if (!channelOpsEnabled()) return;
  try {
    const contact = observeContact(sighting);
    if (lookupName && sighting.label === undefined) {
      void scheduleLabelLookup(contact, lookupName);
    }
  } catch (e) {
    log(`WARN: Failed to record observed contact: ${e instanceof Error ? e.message : String(e)}`);
  }
}

// ============================================================================
// Discord Polling
// ============================================================================

/** The Discord bot account behind the token, read once from /users/@me. Replies are matched against its id. */
let discordBotUserId: string | null = null;

async function discordBotAccountId(token: string): Promise<string> {
  if (discordBotUserId !== null) return discordBotUserId;
  const response = await fetch("https://discord.com/api/v10/users/@me", {
    headers: { Authorization: `Bot ${token}` },
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error(`Discord users/@me failed: HTTP ${response.status}`);
  const me = (await response.json()) as { id?: unknown };
  if (typeof me.id !== "string") throw new Error("Discord users/@me returned no bot id");
  discordBotUserId = me.id;
  return me.id;
}

/** The Slack bot's user id, read once with auth.test and kept for the process. A channel message names the bot by it. */
let slackBotUserId: string | null = null;

async function slackBotAccountId(token: string): Promise<string> {
  if (slackBotUserId !== null) return slackBotUserId;
  const response = await fetch("https://slack.com/api/auth.test", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(10000),
  });
  const me = (await response.json()) as { ok?: unknown; user_id?: unknown };
  if (!response.ok || me.ok !== true || typeof me.user_id !== "string") {
    throw new Error("Slack auth.test returned no bot user id");
  }
  slackBotUserId = me.user_id;
  return me.user_id;
}

/** Track when to back off Discord polling due to rate limits */
let discordBackoffUntil = 0;

/** Voice channel of the meetings feature; null unless OMC_MEETINGS=1 and OMC_DISCORD_VOICE=1. */
let discordVoice: DiscordVoiceSession | null = null;

/**
 * Poll Discord for new replies and inject them.
 */
export async function pollDiscord(
  config: ReplyListenerDaemonConfig,
  state: ReplyListenerState,
  rateLimiter: RateLimiter,
): Promise<void> {
  if (!config.discordBotToken || !config.discordChannelId) {
    return;
  }

  if (config.authorizedDiscordUserIds.length === 0) {
    // Discord reply listening disabled when no authorized users
    return;
  }

  // Rate limit backoff
  if (Date.now() < discordBackoffUntil) {
    return;
  }

  // Captured after the check above: a closure does not keep the narrowing of a property.
  const botToken = config.discordBotToken;

  try {
    // The bot identity is read only for the routes; without it the routes are skipped and the replies go on.
    const botId = routesEnabled(config)
      ? await routeIdentity("discord", () => discordBotAccountId(botToken))
      : null;
    const after = state.discordLastMessageId
      ? `?after=${state.discordLastMessageId}&limit=10`
      : "?limit=10";
    const url = `https://discord.com/api/v10/channels/${config.discordChannelId}/messages${after}`;

    const response = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: `Bot ${config.discordBotToken}`,
      },
      signal: AbortSignal.timeout(10000),
    });

    // Read rate limit headers and back off when remaining < 2
    const remaining = response.headers.get("x-ratelimit-remaining");
    const reset = response.headers.get("x-ratelimit-reset");
    if (remaining !== null && parseInt(remaining, 10) < 2) {
      const resetTime = reset ? parseFloat(reset) * 1000 : Date.now() + 10_000;
      discordBackoffUntil = resetTime;
      log(
        `WARN: Discord rate limit low (remaining: ${remaining}), backing off until ${new Date(resetTime).toISOString()}`,
      );
    }

    if (!response.ok) {
      log(`Discord API error: HTTP ${response.status}`);
      if (response.status === 401 || response.status === 403) {
        noteStartupFailure(state, "discord", `HTTP ${response.status}`);
      }
      return;
    }

    const messages = (await response.json()) as Array<{
      id: string;
      author: { id: string; username?: string; bot?: boolean };
      content: string;
      message_reference?: { message_id: string };
      attachments?: DiscordAttachment[];
      referenced_message?: { author: { id: string; bot?: boolean } } | null;
      mentions?: Array<{ id: string }>;
    }>;

    if (!Array.isArray(messages) || messages.length === 0) return;

    // Process messages in chronological order (oldest first; Discord returns newest first)
    const sorted = [...messages].reverse();

    // The cutoff is set once, by the first poll that finds the cursor empty, and kept for every later page and poll.
    if (state.discordLastMessageId === null && state.discordCutoffAt === undefined) state.discordCutoffAt = state.startedAt;
    const cutoff = routeCutoff(state.discordCutoffAt);
    for (const msg of sorted) {
      const inbound: InboundMessage = {
        platform: "discord-bot",
        chat: config.discordChannelId ?? "",
        senderId: msg.author.id,
        sender: msg.author.username ?? msg.author.id,
        messageId: msg.id,
        text: msg.content,
        // Only a reply to a message of this bot account counts as a mention; replies to other bots do not.
        replyToBot: msg.referenced_message?.author.id === botId,
        // A mention is a user entry of the message whose id is this bot account (Discord's `mentions` array).
        mentionsBot: botId !== null && (msg.mentions ?? []).some((user) => user.id === botId),
        sentAt: discordSentAt(msg.id),
      };
      // Captured only from an authorized author, as the other platforms capture only their authorized senders or chat
      if (config.authorizedDiscordUserIds.includes(msg.author.id)) noteFollowThroughMessage(inbound, log);
      // Chat routes: a message that is not a reply to a registered notification goes to the route that covers it
      const repliedTo = msg.message_reference?.message_id
        ? lookupByMessageId("discord-bot", msg.message_reference.message_id)
        : null;
      if (
        !repliedTo &&
        botId !== null &&
        routeInbound(
          await attachRouteFiles(inbound, discordInboundFiles(msg.attachments ?? []), config, cutoff),
          config,
          cutoff,
        )
      ) {
        state.discordLastMessageId = msg.id;
        writeDaemonState(state);
        continue;
      }

      // A file no route or reply takes is refused when the message is addressed to the bot. The filters below go on as before.
      if (!repliedTo) await refuseUnroutedDiscordFiles(config, botToken, botId, msg);

      // Filter: message has message_reference (it's a reply)
      if (!msg.message_reference?.message_id) {
        // Still advance the offset
        state.discordLastMessageId = msg.id;
        writeDaemonState(state);
        continue;
      }

      // Filter: author is in authorizedDiscordUserIds
      if (!config.authorizedDiscordUserIds.includes(msg.author.id)) {
        state.discordLastMessageId = msg.id;
        writeDaemonState(state);
        continue;
      }

      noteObservedContact({
        platform: "discord",
        kind: "group",
        chatId: config.discordChannelId ?? "",
        userId: msg.author.id,
        label: msg.author.username ?? msg.author.id,
      });

      // Filter: referenced message exists in session registry
      const mapping = lookupByMessageId(
        "discord-bot",
        msg.message_reference.message_id,
      );
      if (!mapping) {
        state.discordLastMessageId = msg.id;
        writeDaemonState(state);
        continue;
      }

      // Approval-gate replies resolve the gate instead of injecting a pane
      if (mapping.approvalRef) {
        // AT-MOST-ONCE: persist offset BEFORE processing
        state.discordLastMessageId = msg.id;
        writeDaemonState(state);
        const decision = handleApprovalReply(
          mapping.approvalRef,
          msg.content,
          "discord",
        );
        if (decision !== null) {
          // Confirmation reaction (non-critical)
          const reaction = decision === "approved" ? "%E2%9C%85" : "%E2%9D%8C";
          try {
            await fetch(
              `https://discord.com/api/v10/channels/${config.discordChannelId}/messages/${msg.id}/reactions/${reaction}/@me`,
              {
                method: "PUT",
                headers: { Authorization: `Bot ${config.discordBotToken}` },
                signal: AbortSignal.timeout(5000),
              },
            );
          } catch (e) {
            log(`WARN: Failed to add approval confirmation reaction: ${e}`);
          }
        } else {
          log(
            `Discord reply on approval message ${msg.id} was not a decision; ignored`,
          );
        }
        continue;
      }

      // Rate limiting
      if (!rateLimiter.hasCapacity()) {
        log(`WARN: Rate limit exceeded, dropping Discord message ${msg.id}`);
        state.discordLastMessageId = msg.id;
        writeDaemonState(state);
        state.errors++;
        continue;
      }

      // AT-MOST-ONCE: without the ingress queue the offset is persisted before the download and the injection
      if (!channelOpsEnabled()) {
        state.discordLastMessageId = msg.id;
        writeDaemonState(state);
      }

      const withFiles = channelMediaEnabled() && (msg.attachments?.length ?? 0) > 0;
      const text = withFiles ? await discordMessageText(config, mapping, msg) : composeInboundText(msg.content, []);

      if (channelOpsEnabled()) {
        // Queued before the offset is saved: when the queue refuses the reply, the offset stays and the message is fetched again.
        // Files that left no text queue nothing.
        if (!withFiles || text !== "") {
          enqueueInjection({
            paneId: mapping.tmuxPaneId,
            text,
            platform: "discord",
            mapping,
            messageRef: msg.id,
          });
          rateLimiter.record();
        }
        state.discordLastMessageId = msg.id;
        writeDaemonState(state);
        continue;
      }
      if (withFiles && text === "") continue;

      // AT-MOST-ONCE: persist offset BEFORE injection
      rateLimiter.record();
      state.discordLastMessageId = msg.id;
      writeDaemonState(state);

      // Inject reply
      const injectedAt = Date.now();
      const success = await injectReplyTellingChat(
        config,
        {
          platform: "discord-bot",
          chat: config.discordChannelId ?? "",
          messageId: msg.id,
          senderId: msg.author.id,
          sender: msg.author.username ?? msg.author.id,
          text,
        },
        mapping.tmuxPaneId,
        text,
        "discord",
        mapping,
      );
      if (success) {
        state.messagesInjected++;
        await acknowledgeDiscordInjection(config, msg);
        followPhaseReactions(config, "discord-bot", msg.id, mapping, injectedAt, text);
      } else {
        state.errors++;
      }
    }
  } catch (error) {
    state.errors++;
    state.lastError = redactTokens(
      error instanceof Error ? error.message : String(error),
    );
    log(`Discord polling error: ${state.lastError}`);
  }
}

// ============================================================================
// Telegram Polling
// ============================================================================

/**
 * Poll Telegram for new replies and inject them.
 * Uses httpsRequest with family:4 to match sendTelegram() pattern.
 */
export async function pollTelegram(
  config: ReplyListenerDaemonConfig,
  state: ReplyListenerState,
  rateLimiter: RateLimiter,
): Promise<void> {
  if (!config.telegramBotToken || !config.telegramChatId) {
    return;
  }

  // Captured after the check above: a closure does not keep the narrowing of a property.
  const botToken = config.telegramBotToken;

  try {
    const offset = state.telegramLastUpdateId
      ? state.telegramLastUpdateId + 1
      : 0;
    const path = `/bot${config.telegramBotToken}/getUpdates?offset=${offset}&timeout=0`;

    const updates: any[] = (await telegramGet(path)) || [];
    // The bot identity is read only for the routes and the mention check; without it they are skipped and the replies go on.
    const bot = routesEnabled(config)
      ? await routeIdentity("telegram", () => telegramBotAccount(botToken))
      : null;

    const handledAlbums = new Set<string>();
    // The cutoff is set once, by the first poll that finds the cursor empty, and kept for every later page and poll.
    if (state.telegramLastUpdateId === null && state.telegramCutoffAt === undefined) state.telegramCutoffAt = state.startedAt;
    const cutoff = routeCutoff(state.telegramCutoffAt);
    for (const update of updates) {
      const msg = update.message;
      if (!msg) {
        // Always advance offset even for non-message updates
        state.telegramLastUpdateId = update.update_id;
        writeDaemonState(state);
        continue;
      }

      // Captured only from the configured chat, the only chat the listener is authorized for on Telegram
      if (String(msg.chat.id) === config.telegramChatId) {
        noteFollowThroughText("tg", String(msg.chat.id), String(msg.message_id), String(msg.from?.id ?? ""), msg.text ?? (channelMediaEnabled() ? msg.caption : undefined) ?? "", log);
      }
      // An album is one update per photo, all with one media_group_id. The first update of the album handles it all.
      const albumId: string | undefined = channelMediaEnabled() ? msg.media_group_id : undefined;
      if (albumId !== undefined) {
        if (handledAlbums.has(albumId)) {
          if ((state.telegramLastUpdateId ?? 0) < update.update_id) {
            state.telegramLastUpdateId = update.update_id;
            writeDaemonState(state);
          }
          continue;
        }
        handledAlbums.add(albumId);
      }
      // The members of an album are all its updates in this page; a single message is its only member.
      const members = albumId === undefined ? [update] : updates.filter((u) => u.message?.media_group_id === albumId);

      // Chat routes: a message that is not a reply to a registered notification goes to the route that covers it
      const repliedTo = msg.reply_to_message?.message_id
        ? lookupByMessageId("telegram", String(msg.reply_to_message.message_id))
        : null;
      if (!repliedTo) {
        // The caption of an album, and the mentions in it, come from the first member that has a caption.
        const captioned = members.map((member) => member.message).find((member) => member.caption !== undefined);
        const routeMsg = captioned === undefined ? msg : { ...msg, caption: captioned.caption, caption_entities: captioned.caption_entities };
        const files = members.flatMap((member) => telegramFiles(member.message, botToken));
        if (bot !== null && routeInbound(await attachRouteFiles(telegramInbound(routeMsg, bot), files, config, cutoff), config, cutoff)) {
          state.telegramLastUpdateId = update.update_id;
          writeDaemonState(state);
          continue;
        }
        // A file no route takes is refused when the bot is addressed. The filters below go on as before.
        await refuseUnroutedTelegramFiles(config, botToken, bot, routeMsg, files.length);
      }

      // Filter: message has reply_to_message
      if (!msg.reply_to_message?.message_id) {
        state.telegramLastUpdateId = update.update_id;
        writeDaemonState(state);
        continue;
      }

      // Filter: chat.id matches configured chatId
      if (String(msg.chat.id) !== config.telegramChatId) {
        state.telegramLastUpdateId = update.update_id;
        writeDaemonState(state);
        continue;
      }

      // Filter: sender is in authorizedTelegramUserIds. A private chat (from.id equals chat.id) needs no list.
      // In a group an empty list rejects every sender, and the rejection is logged.
      const authorizedIds = config.authorizedTelegramUserIds ?? [];
      const privateChat = msg.from !== undefined && msg.from.id === msg.chat.id;
      if (!msg.from || !(privateChat || authorizedIds.includes(String(msg.from.id)))) {
        if (authorizedIds.length === 0) {
          log("WARN: Telegram group message ignored: authorizedTelegramUserIds is empty (set OMC_REPLY_TELEGRAM_USER_IDS).");
        }
        state.telegramLastUpdateId = update.update_id;
        writeDaemonState(state);
        continue;
      }

      noteObservedContact({
        platform: "telegram",
        kind: Number(msg.chat.id) < 0 ? "group" : "peer",
        chatId: String(msg.chat.id),
        userId: msg.from?.id !== undefined ? String(msg.from.id) : undefined,
        label: msg.from?.first_name ?? msg.from?.username,
      });

      // Filter: referenced message exists in session registry
      const mapping = lookupByMessageId(
        "telegram",
        String(msg.reply_to_message.message_id),
      );
      if (!mapping) {
        state.telegramLastUpdateId = update.update_id;
        writeDaemonState(state);
        continue;
      }

      // Approval-gate replies resolve the gate instead of injecting a pane
      if (mapping.approvalRef) {
        // AT-MOST-ONCE: persist offset BEFORE processing
        state.telegramLastUpdateId = update.update_id;
        writeDaemonState(state);
        const decision = handleApprovalReply(
          mapping.approvalRef,
          msg.text || "",
          "telegram",
        );
        if (decision !== null) {
          // Confirmation reply (non-critical)
          try {
            const confirmBody = JSON.stringify({
              chat_id: config.telegramChatId,
              text: `Approval recorded: ${decision}`,
              reply_to_message_id: msg.message_id,
            });
            await new Promise<void>((resolve) => {
              const confirmReq = httpsRequest(
                {
                  hostname: "api.telegram.org",
                  path: `/bot${config.telegramBotToken}/sendMessage`,
                  method: "POST",
                  family: 4,
                  headers: {
                    "Content-Type": "application/json",
                    "Content-Length": Buffer.byteLength(confirmBody),
                  },
                  timeout: 5000,
                },
                (res) => {
                  res.resume();
                  resolve();
                },
              );
              confirmReq.on("error", () => resolve());
              confirmReq.on("timeout", () => {
                confirmReq.destroy();
                resolve();
              });
              confirmReq.write(confirmBody);
              confirmReq.end();
            });
          } catch (e) {
            log(`WARN: Failed to send approval confirmation: ${e}`);
          }
        } else {
          log(
            `Telegram reply on approval message ${msg.message_id} was not a decision; ignored`,
          );
        }
        continue;
      }

      if (channelMediaEnabled() && (albumId !== undefined || telegramHasFiles(msg) || locationFromTelegram(msg) !== null)) {
        await handleTelegramMedia(config, state, rateLimiter, mapping, members);
        continue;
      }

      // composeInboundText drops the separator, so the sender's text is cut to maxMessageLength
      const text = composeInboundText(msg.text || "", []);
      if (!text) {
        const media = msg.voice ?? msg.audio;
        if (media && process.env.OMC_VOICE_TELEGRAM === "1") {
          await handleTelegramVoice(
            config,
            state,
            rateLimiter,
            mapping,
            update.update_id,
            msg.message_id,
            media,
          );
          continue;
        }
        state.telegramLastUpdateId = update.update_id;
        writeDaemonState(state);
        continue;
      }

      // Rate limiting
      if (!rateLimiter.hasCapacity()) {
        log(
          `WARN: Rate limit exceeded, dropping Telegram message ${msg.message_id}`,
        );
        state.telegramLastUpdateId = update.update_id;
        writeDaemonState(state);
        state.errors++;
        continue;
      }

      if (channelOpsEnabled()) {
        // Queued before the offset is saved: when the queue refuses the reply, the offset stays and the update is fetched again
        enqueueInjection({
          paneId: mapping.tmuxPaneId,
          text,
          platform: "telegram",
          mapping,
          messageRef: String(msg.message_id),
        });
        rateLimiter.record();
        state.telegramLastUpdateId = update.update_id;
        writeDaemonState(state);
        continue;
      }

      // AT-MOST-ONCE: persist offset BEFORE injection
      rateLimiter.record();
      state.telegramLastUpdateId = update.update_id;
      writeDaemonState(state);

      // Inject reply
      const injectedAt = Date.now();
      const outcome = await injectReplyResult(
        mapping.tmuxPaneId,
        text,
        "telegram",
        config,
        mapping,
      );
      if (outcome === "delivered") {
        state.messagesInjected++;

        await acknowledgeTelegramInjection(config, msg.message_id, text);
        followPhaseReactions(config, "telegram", String(msg.message_id), mapping, injectedAt, text);
      } else {
        // The sender learns that the reply did not reach the agent, through the same chat path as the confirmation.
        await sendTelegramReply(config, msg.message_id, replyRefusalText(outcome));
        state.errors++;
      }
    }
  } catch (error) {
    state.errors++;
    state.lastError = redactTokens(
      error instanceof Error ? error.message : String(error),
    );
    log(`Telegram polling error: ${state.lastError}`);
    const message = error instanceof Error ? error.message : String(error);
    if (message === "HTTP 401" || message === "HTTP 403") {
      noteStartupFailure(state, "telegram", message);
    }
  }
}

/** A file of a Telegram message: a photo size or a document, as the Bot API describes it. */
interface TelegramFileRef {
  file_id: string;
  file_unique_id?: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

/**
 * Shows the phase of the turn that an injected message started, as a reaction on that message (OMC_CHANNEL_MEDIA=1).
 * `injectedAt` (ms, taken before the injection) keeps only the progress rows of this turn. The follow ends with the turn.
 * An answer to AskUserQuestion enters a running turn with no start row of its own, so its follow takes the turn's rows as
 * they come. /stop (with OMC_REPLY_STOP=1) shows Stopped at once and starts no follow: on an idle session no interrupt row
 * comes, and a follow would take the next turn's rows for this message.
 * The turn's progress rows come from the channel stream (OMC_CHANNEL_STREAM=progress). A failed reaction is logged;
 * the reply is not affected.
 */
export function followPhaseReactions(
  config: ReplyListenerDaemonConfig,
  platform: ReactionPlatform,
  messageRef: string,
  mapping: SessionMapping,
  injectedAt: number,
  text: string,
): void {
  if (!channelMediaEnabled()) return;
  const chat = reactionChat(config, platform);
  if (chat === null) return;
  // Discord and Slack keep the injection confirmation until the first phase removes it; Telegram has none.
  let shown: string | null = platform === "telegram" ? null : INJECTION_REACTIONS[platform];
  const reactOn = (emoji: string, remove: boolean): Promise<string> =>
    // An off-record session sends nothing to a chat, a reaction included.
    offRecordMarkerExists(mapping.sessionId)
      ? Promise.resolve("")
      : runChannelAction(
          { action: "react", channel: platform, target: chat.target, messageId: messageRef, emoji, remove },
          { config: chat.config, http: defaultChannelHttp },
        );
  const reactor = new PhaseReactor(
    async (phase) => {
      const emoji = reactionEmoji(platform, phase);
      // Telegram replaces its whole set of reactions with each call; Discord and Slack add each one and need a removal.
      if (platform !== "telegram" && shown !== null && shown !== emoji) {
        const previous = shown;
        await reactOn(previous, true).catch((error: unknown) =>
          log(`WARN: ${platform} phase reaction removal failed: ${redactTokens(error instanceof Error ? error.message : String(error))}`),
        );
      }
      await reactOn(emoji, false);
      shown = emoji;
    },
    (error) => log(`WARN: ${platform} phase reaction failed: ${redactTokens(error instanceof Error ? error.message : String(error))}`),
  );
  if (replyStopEnabled() && isStopCommand(text)) {
    reactor.setPhase("stopped");
    return;
  }
  // The hook writes the pointer when the injected prompt starts its turn, so the pointer is waited for after the injection.
  void waitForPointerProgressPath(mapping.sessionId, POINTER_WAIT_MS).then((progressPath) => {
    if (progressPath !== null) {
      followTurnPhases({
        progressPath,
        since: injectedAt,
        awaitStart: mapping.event !== "ask-user-question",
        setPhase: (phase) => reactor.setPhase(phase),
      });
    }
  });
}

/** The chat of a platform with the token the reaction needs, or null when the platform has no configured chat. */
function reactionChat(
  config: ReplyListenerDaemonConfig,
  platform: ReactionPlatform,
): { target: string; config: NotificationConfig } | null {
  if (platform === "telegram") {
    if (!config.telegramBotToken || !config.telegramChatId) return null;
    return {
      target: config.telegramChatId,
      config: { enabled: true, telegram: { enabled: true, botToken: config.telegramBotToken, chatId: config.telegramChatId } },
    };
  }
  if (platform === "discord-bot") {
    if (!config.discordBotToken || !config.discordChannelId) return null;
    return {
      target: config.discordChannelId,
      config: {
        enabled: true,
        "discord-bot": { enabled: true, botToken: config.discordBotToken, channelId: config.discordChannelId },
      },
    };
  }
  if (!config.slackBotToken || !config.slackChannelId) return null;
  return {
    target: config.slackChannelId,
    config: {
      enabled: true,
      "slack-bot": { enabled: true, botToken: config.slackBotToken, channelId: config.slackChannelId },
    },
  };
}

/** Converts a downloaded audio file to 16 kHz mono WAV and returns what the recognizer heard. */
/**
 * Speech to text for a recording of a chat message. The recording goes to a recognizer endpoint that is not on this
 * machine only when the session is not off-record and external models are not disabled for its project.
 */
async function transcribeRecording(wavPath: string, mapping: SessionMapping): Promise<string> {
  const url = process.env.OMC_VOICE_STT_URL?.trim();
  if (!process.env.OMC_VOICE_STT_CMD?.trim() && url && !isLoopbackJevEndpoint(url)) {
    const refusal = offRecordMarkerExists(mapping.sessionId)
      ? "the session is off-record"
      : getSecurityConfig(mapping.projectPath).disableExternalLLM
        ? "disableExternalLLM is set"
        : null;
    if (refusal !== null) {
      const reason = `${refusal}, so the recording is not sent to OMC_VOICE_STT_URL`;
      log(`WARN: Speech recognition refused: ${reason}`);
      throw new Error(reason);
    }
  }
  const projectDirs = mapping.projectPath ? [mapping.projectPath] : undefined;
  return (await transcribe(wavPath, { projectDirs })).text;
}

async function transcribeChannelAudio(audioPath: string, mapping: SessionMapping): Promise<string> {
  // Not audio.wav: a .wav upload is already audio.wav, and ffmpeg cannot write its output over its input.
  const wavPath = join(dirname(audioPath), "stt-input.wav");
  await runFfmpeg(["-i", audioPath, "-ar", "16000", "-ac", "1", wavPath]);
  return transcribeRecording(wavPath, mapping);
}

/**
 * The text of a Discord message with its attachments: the content, then one part per saved file. Its files go to the
 * inbox of the session's project under the message id.
 */
export async function discordMessageText(
  config: ReplyListenerDaemonConfig,
  mapping: SessionMapping,
  message: { id: string; content: string; attachments?: DiscordAttachment[] },
): Promise<string> {
  const target = refusalTarget("discord-bot", config.discordChannelId ?? "", message.id);
  if (!mapping.projectPath) {
    log(`Discord files of message ${message.id} dropped: the session has no project path`);
    await sendFileRefusal(config, target, NO_PROJECT_REFUSAL);
    return composeInboundText(attachmentPlaceholder(message.content, message.attachments?.length ?? 0), []);
  }
  const files = discordInboundFiles(message.attachments ?? []);
  const parts = await renderInboundParts(files, {
    inboxDir: join(projectOmcRoot(mapping.projectPath), "inbox", message.id),
    maxBytes: mediaLimitBytes(config.mediaMaxMb),
    maxVoiceChars: config.maxMessageLength,
    transcribe: (audioPath) => transcribeChannelAudio(audioPath, mapping),
  });
  const refusal = fileRefusalText(parts);
  if (refusal !== null) await sendFileRefusal(config, target, refusal);
  return composeInboundText(messageLead(message.content, files.length, parts), parts);
}

/**
 * The text of a Slack message with its files: the text, then one part per saved file. Files go to the inbox of the
 * session's project under the message timestamp. Without a project path the text is injected alone.
 */
export async function slackMessageText(
  config: ReplyListenerDaemonConfig,
  botToken: string,
  mapping: SessionMapping | undefined,
  event: { ts: string; text: string; files?: SlackFile[] },
): Promise<string> {
  const target = refusalTarget("slack-bot", config.slackChannelId ?? "", event.ts);
  if (!mapping?.projectPath) {
    log(`Slack files of message ${event.ts} dropped: the session has no project path`);
    await sendFileRefusal(config, target, NO_PROJECT_REFUSAL);
    return composeInboundText(attachmentPlaceholder(event.text, event.files?.length ?? 0), []);
  }
  const files = slackInboundFiles(event.files ?? [], botToken);
  const parts = await renderInboundParts(files, {
    inboxDir: join(projectOmcRoot(mapping.projectPath), "inbox", event.ts),
    maxBytes: mediaLimitBytes(config.mediaMaxMb),
    maxVoiceChars: config.maxMessageLength,
    transcribe: (audioPath) => transcribeChannelAudio(audioPath, mapping),
  });
  const refusal = fileRefusalText(parts);
  if (refusal !== null) await sendFileRefusal(config, target, refusal);
  return composeInboundText(messageLead(event.text, files.length, parts), parts);
}

/** The parts of a Telegram message this module reads. */
interface TelegramMessageParts extends TelegramLocationParts {
  message_id: number;
  text?: string;
  caption?: string;
  media_group_id?: string;
  photo?: TelegramFileRef[];
  document?: TelegramFileRef;
  video?: TelegramFileRef;
}

/** True when the message carries a photo or a document. */
function telegramHasFiles(message: TelegramMessageParts): boolean {
  return (message.photo?.length ?? 0) > 0 || message.document !== undefined || message.video !== undefined;
}

/** The largest photo size and the document of a message as inbound files. Photos are JPEG. */
function telegramFiles(message: TelegramMessageParts, botToken: string): InboundFile[] {
  const files: InboundFile[] = [];
  const sizes = message.photo ?? [];
  const photo = sizes[sizes.length - 1];
  if (photo) {
    files.push({
      name: `${photo.file_unique_id ?? photo.file_id}.jpg`,
      size: photo.file_size,
      download: (dest, maxBytes, signal) =>
        downloadTelegramFile(botToken, photo.file_id, dest, maxBytes, ATTACHMENT_DOWNLOAD_TIMEOUT_MS, signal),
    });
  }
  const document = message.document;
  if (document) {
    files.push({
      name: document.file_name ?? document.file_unique_id ?? document.file_id,
      mime: document.mime_type,
      size: document.file_size,
      download: (dest, maxBytes, signal) =>
        downloadTelegramFile(botToken, document.file_id, dest, maxBytes, ATTACHMENT_DOWNLOAD_TIMEOUT_MS, signal),
    });
  }
  const video = message.video;
  if (video) {
    files.push({
      name: video.file_name ?? `${video.file_unique_id ?? video.file_id}.mp4`,
      mime: video.mime_type,
      size: video.file_size,
      download: (dest, maxBytes, signal) =>
        downloadTelegramFile(botToken, video.file_id, dest, maxBytes, ATTACHMENT_DOWNLOAD_TIMEOUT_MS, signal),
    });
  }
  return files;
}

/**
 * Injects one Telegram message (or an album) with its caption, its files and its location. The files are saved in the
 * project inbox: "<caption> [attachment: <path>] ... [location] <lat>,<lon>". The offset is persisted before the first
 * download (AT-MOST-ONCE); with the ingress queue on, after the text is queued. Files without a project path are not
 * saved, and that is logged.
 */
async function handleTelegramMedia(
  config: ReplyListenerDaemonConfig,
  state: ReplyListenerState,
  rateLimiter: RateLimiter,
  mapping: SessionMapping,
  updates: Array<{ update_id: number; message: TelegramMessageParts }>,
): Promise<void> {
  const lastUpdateId = Math.max(...updates.map((update) => update.update_id));
  const messageId = updates[0].message.message_id;
  if (!rateLimiter.canProceed()) {
    log(`WARN: Rate limit exceeded, dropping Telegram media of message ${messageId}`);
    state.telegramLastUpdateId = lastUpdateId;
    writeDaemonState(state);
    state.errors++;
    return;
  }

  const saveOffset = (): void => {
    state.telegramLastUpdateId = lastUpdateId;
    writeDaemonState(state);
  };
  // AT-MOST-ONCE: without the ingress queue the offset is persisted before the download
  if (!channelOpsEnabled()) saveOffset();

  const caption = updates.map((update) => update.message.caption ?? update.message.text ?? "").find((part) => part !== "") ?? "";
  const files = updates.flatMap((update) => telegramFiles(update.message, config.telegramBotToken ?? ""));
  let parts: string[] = [];
  if (files.length > 0) {
    if (!mapping.projectPath) {
      log(`Telegram files of message ${messageId} dropped: the session has no project path`);
    } else {
      parts = await renderInboundParts(files, {
        inboxDir: join(projectOmcRoot(mapping.projectPath), "inbox", String(messageId)),
        maxBytes: mediaLimitBytes(config.mediaMaxMb),
        maxVoiceChars: config.maxMessageLength,
        transcribe: (audioPath) => transcribeChannelAudio(audioPath, mapping),
      });
    }
  }
  if (files.length > 0) {
    // Named to the sender after the download, when the files are known: a file the bot did not take is said so.
    const refusal = mapping.projectPath ? fileRefusalText(parts) : NO_PROJECT_REFUSAL;
    if (refusal !== null) {
      await sendFileRefusal(config, refusalTarget("telegram", config.telegramChatId ?? "", String(messageId)), refusal);
    }
  }
  const location = updates.map((update) => locationFromTelegram(update.message)).find((found) => found !== null);
  if (location) parts.push(await locationPart(location));
  const text = composeInboundText(messageLead(caption, files.length, parts), parts);
  if (text === "") {
    saveOffset();
    return;
  }

  if (channelOpsEnabled()) {
    // Queued before the offset is saved, as for a text reply
    enqueueInjection({ paneId: mapping.tmuxPaneId, text, platform: "telegram", mapping, messageRef: String(messageId) });
    saveOffset();
    return;
  }
  const injectedAt = Date.now();
  const outcome = await injectReplyResult(mapping.tmuxPaneId, text, "telegram", config, mapping);
  if (outcome === "delivered") {
    state.messagesInjected++;
    writeDaemonState(state);
    await acknowledgeTelegramInjection(config, messageId, text);
    followPhaseReactions(config, "telegram", String(messageId), mapping, injectedAt, text);
  } else {
    await sendTelegramReply(config, messageId, replyRefusalText(outcome));
    state.errors++;
    writeDaemonState(state);
  }
}

/** Telegram voice note or audio file as the Bot API describes it. */
interface TelegramVoiceMedia {
  file_id: string;
  duration?: number;
  file_size?: number;
}

/**
 * Transcribes one Telegram voice message and injects it as "[voice] <text>", through the ingress queue with
 * OMC_CHANNELS_OPS=1. Without the queue the offset is persisted before the download (AT-MOST-ONCE); with it, after the
 * transcript is queued, and on every drop. Each refusal or failure is logged and leaves nothing in the pane. Each network
 * and process step has a 60 s limit, and the steps run in sequence inside the poll loop, so one voice message can hold
 * the loop for several minutes.
 */
async function handleTelegramVoice(
  config: ReplyListenerDaemonConfig,
  state: ReplyListenerState,
  rateLimiter: RateLimiter,
  mapping: SessionMapping,
  updateId: number,
  messageId: number,
  media: TelegramVoiceMedia,
): Promise<void> {
  if (!rateLimiter.canProceed()) {
    log(`WARN: Rate limit exceeded, dropping Telegram voice message ${messageId}`);
    state.telegramLastUpdateId = updateId;
    writeDaemonState(state);
    state.errors++;
    return;
  }

  const saveOffset = (): void => {
    state.telegramLastUpdateId = updateId;
    writeDaemonState(state);
  };
  // AT-MOST-ONCE without the ingress queue: persist offset BEFORE the download
  if (!channelOpsEnabled()) saveOffset();

  const transcript = await transcribeTelegramVoice(config, mapping, messageId, media);
  if (transcript !== "") {
    const text = composeInboundText(`[voice] ${transcript}`, []);
    if (channelOpsEnabled()) {
      // Queued before the offset is saved, as for a text reply: when the queue refuses it, the update is fetched again
      enqueueInjection({
        paneId: mapping.tmuxPaneId,
        text,
        platform: "telegram",
        mapping,
        messageRef: String(messageId),
        voice: true,
      });
    } else {
      const injectedAt = Date.now();
      const outcome = await injectReplyResult(mapping.tmuxPaneId, text, "telegram", config, mapping);
      if (outcome === "delivered") {
        state.messagesInjected++;
        state.voiceOrigin = { at: new Date().toISOString(), sessionId: mapping.sessionId };
        writeDaemonState(state);
        await acknowledgeTelegramInjection(config, messageId, text);
        followPhaseReactions(config, "telegram", String(messageId), mapping, injectedAt, text);
      } else {
        await sendTelegramReply(config, messageId, replyRefusalText(outcome));
        state.errors++;
      }
    }
  }
  if (channelOpsEnabled()) saveOffset();
}

/**
 * Downloads and transcribes one Telegram voice message and returns its text. Returns "" when the message is dropped or
 * yields no text; each drop is logged.
 */
async function transcribeTelegramVoice(
  config: ReplyListenerDaemonConfig,
  mapping: SessionMapping,
  messageId: number,
  media: TelegramVoiceMedia,
): Promise<string> {
  const label = `Voice message ${messageId}`;
  if ((media.duration ?? 0) > VOICE_MAX_SECONDS) {
    log(`${label} dropped: longer than ${VOICE_MAX_SECONDS} seconds`);
    return "";
  }
  if ((media.file_size ?? 0) > VOICE_MAX_BYTES) {
    log(`${label} dropped: larger than 20 MB`);
    return "";
  }

  const workDir = mkdtempSync(join(tmpdir(), "omc-voice-telegram-"));
  try {
    const oggPath = join(workDir, "voice.oga");
    const wavPath = join(workDir, "voice.wav");
    await downloadTelegramFile(config.telegramBotToken ?? "", media.file_id, oggPath);
    // -t caps the WAV at the limit the duration check enforces, so a file that understates its duration cannot grow past it.
    await runFfmpeg(["-i", oggPath, "-t", String(VOICE_MAX_SECONDS), "-ar", "16000", "-ac", "1", wavPath]);
    const transcript = await transcribeRecording(wavPath, mapping);
    if (transcript === "") {
      log(`${label} produced no text; nothing injected`);
      return "";
    }
    return transcript;
  } catch (error) {
    log(`${label} dropped: ${error instanceof Error ? error.message : String(error)}`);
    return "";
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

// ============================================================================
// Main Daemon Loop
// ============================================================================

// ============================================================================
// Feishu / Lark Polling
// ============================================================================

/** Feishu app and group chat that one poll reads */
interface FeishuTarget {
  appId: string;
  appSecret: string;
  chatId: string;
  domain: FeishuDomain;
}

/**
 * Poll the Feishu or Lark group for replies and inject them.
 *
 * A reply is taken only from an authorized open_id, only when it mentions the bot, and only when it replies
 * to a message the session registry maps to a pane (platform "feishu"). The first run sets the cursor to now
 * and injects nothing from history.
 *
 * @internal Exported for testing only.
 */
export async function pollFeishu(
  config: ReplyListenerDaemonConfig,
  state: ReplyListenerState,
  rateLimiter: RateLimiter,
): Promise<void> {
  const { feishuAppId, feishuAppSecret, feishuChatId } = config;
  if (!feishuAppId || !feishuAppSecret || !feishuChatId) {
    return;
  }

  // Fail-closed: with no authorized sender and no Lark route nothing is read; a route names its own senders
  const routed = process.env.OMC_REPLY_ROUTES === "1" && (config.routes ?? []).some((route) => route.platform === "feishu");
  if ((config.authorizedFeishuOpenIds ?? []).length === 0 && !routed) {
    return;
  }

  // While the realtime consumer runs, its events deliver the messages at once and the history is read every LARK_HISTORY_LIVE_READ_MS
  if ((larkRealtime?.running() ?? false) && Date.now() - lastHistoryReadAt < LARK_HISTORY_LIVE_READ_MS) return;

  await readHistory(config, state, rateLimiter, {
    appId: feishuAppId,
    appSecret: feishuAppSecret,
    chatId: feishuChatId,
    domain: config.feishuDomain ?? "feishu",
  });
}

/**
 * The history reads of the daemon run one after the other: each reads the cursor the previous one left, so two reads never
 * hand the same message twice. Only the reads move the cursor; the realtime consumer does not.
 */
let historyReads: Promise<boolean> = Promise.resolve(true);
/** The read that waits in the chain and has not started: a request meanwhile gets this read, so events that come together read once */
let historyReadWaiting: Promise<boolean> | null = null;
/** History reads not finished yet: waiting, or fetching, also after their time limit gave them up. A handoff waits for them. */
let historyReadsOpen = 0;
/** Set while a handoff stops the inputs: no new history read starts until they are restarted. */
let historyReadsHeld = false;
/** When the last history read started; while the realtime consumer runs, the history is read this often */
let lastHistoryReadAt = 0;
const LARK_HISTORY_LIVE_READ_MS = 30_000;
/** A history read with no progress (no page and no handled message) for this time is given up, so a hung request does not hold the reads behind it */
const HISTORY_READ_TIMEOUT_MS = 20_000;

function readHistory(
  config: ReplyListenerDaemonConfig,
  state: ReplyListenerState,
  rateLimiter: RateLimiter,
  target: FeishuTarget,
): Promise<boolean> {
  if (historyReadWaiting !== null) return historyReadWaiting;
  if (historyReadsHeld) return Promise.resolve(false);
  historyReadsOpen++;
  const read = historyReads.then(() => {
    historyReadWaiting = null;
    lastHistoryReadAt = Date.now();
    return readHistoryWithLimit(config, state, rateLimiter, target);
  });
  historyReadWaiting = read;
  historyReads = read;
  return read;
}

/** What a history read tells its time limit: abandoned is set once the limit has given the read up */
interface HistoryAttempt {
  abandoned: boolean;
  /** A page was fetched or a message was handled: the time limit starts again */
  progressed(): void;
}

/**
 * One history read, given up with false when it goes HISTORY_READ_TIMEOUT_MS without progress. A given-up read takes no more
 * messages. The limit counts from the last page or handled message, so a long backlog that keeps moving is not cut off.
 */
function readHistoryWithLimit(
  config: ReplyListenerDaemonConfig,
  state: ReplyListenerState,
  rateLimiter: RateLimiter,
  target: FeishuTarget,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let finish: (completed: boolean) => void = () => undefined;
  const limit = new Promise<boolean>((resolve) => {
    finish = resolve;
  });
  const attempt: HistoryAttempt = {
    abandoned: false,
    progressed: () => {
      if (attempt.abandoned) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        attempt.abandoned = true;
        state.errors++;
        log(`WARN: Feishu history read made no progress for ${HISTORY_READ_TIMEOUT_MS} ms; the next read goes on`);
        finish(false);
      }, HISTORY_READ_TIMEOUT_MS);
    },
  };
  attempt.progressed();
  // The count drops when the read really ends, which can be after the time limit has given it up
  const work = readFeishuHistory(config, state, rateLimiter, target, attempt).finally(() => {
    historyReadsOpen--;
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

/** Reads the chat from the saved cursor and hands each new message to its handler. The first run only sets the cursor. */
async function readFeishuHistory(
  config: ReplyListenerDaemonConfig,
  state: ReplyListenerState,
  rateLimiter: RateLimiter,
  target: FeishuTarget,
  attempt: HistoryAttempt,
): Promise<boolean> {
  try {
    const cursorMs = state.feishuLastCreateTimeMs;
    if (cursorMs == null) {
      state.feishuLastCreateTimeMs = Date.now();
      state.feishuLastMessageIds = [];
      writeDaemonState(state);
      return true;
    }

    // Without the bot's open_id no mention can be checked: the cursor waits until Lark answers, and the next read tries again
    if ((await botOpenIdOf(target)) === undefined) throw new Error("the bot open_id is not known yet");
    const messages = await fetchFeishuMessages(target, Math.floor(cursorMs / 1000), attempt);

    let cursor = cursorMs;
    let seenIds = state.feishuLastMessageIds ?? [];
    for (const msg of messages) {
      // A read given up at its limit takes no more messages: the next read takes them from the cursor it left
      if (attempt.abandoned) return false;
      const createMs = Number(msg.create_time);
      if (!Number.isFinite(createMs)) continue;
      if (createMs < cursor || (createMs === cursor && seenIds.includes(msg.message_id))) continue;

      // AT-MOST-ONCE: the cursor is saved before the message is acted on, whether or not it is handled now
      if (createMs > cursor) {
        cursor = createMs;
        seenIds = [msg.message_id];
      } else {
        seenIds = [...seenIds, msg.message_id];
      }
      state.feishuLastCreateTimeMs = cursor;
      state.feishuLastMessageIds = seenIds;
      writeDaemonState(state);

      // The realtime consumer or an earlier read took this message: it is not handled again
      if (isHandledFeishuMessage(state, msg.message_id)) continue;
      markHandledFeishuMessage(state, msg.message_id);
      await handleInOrder(state, () => handleFeishuMessage(msg, config, target, state, rateLimiter));
      attempt.progressed();
    }
    return true;
  } catch (error) {
    state.errors++;
    state.lastError = redactTokens(
      error instanceof Error ? error.message : String(error),
    );
    log(`Feishu polling error: ${state.lastError}`);
    return false;
  }
}

/**
 * Read the chat history from startTimeSec (seconds), oldest first, following the pages. When Feishu rejects the
 * token the token is fetched again and the read is repeated once; a second rejection is an error.
 */
async function fetchFeishuMessages(
  target: FeishuTarget,
  startTimeSec: number,
  attempt: HistoryAttempt,
): Promise<FeishuMessage[]> {
  const readAll = async (): Promise<FeishuMessage[]> => {
    const token = await getTenantToken({
      fetch,
      appId: target.appId,
      appSecret: target.appSecret,
      domain: target.domain,
      now: Date.now(),
    });
    const messages: FeishuMessage[] = [];
    let pageToken: string | undefined;
    do {
      const page = await listMessages({
        domain: target.domain,
        chatId: target.chatId,
        startTimeSec,
        pageToken,
        token,
      });
      messages.push(...page.items);
      attempt.progressed();
      pageToken = page.hasMore ? page.pageToken : undefined;
    } while (pageToken);
    return messages;
  };

  try {
    return await readAll();
  } catch (error) {
    if (!(error instanceof FeishuApiError) || !error.invalidToken) throw error;
    invalidateTenantToken(target.appId, target.domain);
    return readAll();
  }
}

/** Whether the consumer or a history read already handled the message */
function isHandledFeishuMessage(state: ReplyListenerState, messageId: string): boolean {
  return state.feishuHandledMessageIds?.includes(messageId) ?? false;
}

/** Marks a message handled before its handler runs, and saves the mark: a restart does not handle it again */
function markHandledFeishuMessage(state: ReplyListenerState, messageId: string): void {
  state.feishuHandledMessageIds = [...(state.feishuHandledMessageIds ?? []), messageId].slice(-HANDLED_FEISHU_MESSAGE_LIMIT);
  writeDaemonState(state);
}

/** The handlers of the Feishu messages run one at a time, in the order the messages were taken */
let feishuHandling: Promise<void> = Promise.resolve();
/** Messages taken from the consumer or a history read whose handler has not finished */
let feishuQueued = 0;

/** Runs a handler after the handlers taken before it; a failure is counted and logged, and the next handler still runs */
function handleInOrder(state: ReplyListenerState, handler: () => Promise<void>): Promise<void> {
  feishuQueued++;
  const run = feishuHandling
    .then(handler)
    .catch((error: unknown) => {
      state.errors++;
      log(`WARN: Lark event failed: ${redactTokens(error instanceof Error ? error.message : String(error))}`);
    })
    .finally(() => {
      feishuQueued--;
    });
  feishuHandling = run;
  return run;
}

/** The realtime consumer of the assistant app; while it runs, pollFeishu reads the history less often */
let larkRealtime: LarkConsumerSupervisor | null = null;
/** The consumer of the approval card clicks, stopped with the message consumer */
let larkCardConsumer: LarkConsumerSupervisor | null = null;
/** A consumer that exits without being stopped starts again after 1 s, 2 s, 4 s ... up to one minute */
const LARK_RESTART_BASE_MS = 1_000;
const LARK_RESTART_MAX_MS = 60_000;

/** A lark-cli consumer that is started again when it exits, until it is stopped */
interface LarkConsumerSupervisor {
  /** Whether a consumer process is running now; false while the supervisor waits to start it again */
  running(): boolean;
  stop(): void;
}

/**
 * Keeps one `lark-cli event consume <key>` process running. An exit that is not a stop starts it again after a pause that
 * grows with each quick exit. Its stderr goes to the log with the app secret removed.
 */
function superviseLarkConsumer(options: {
  label: string;
  args: string[];
  secret: string;
  onEvent: (event: unknown) => void;
}): LarkConsumerSupervisor {
  let stopped = false;
  let failures = 0;
  let current: LarkConsumerHandle | null = null;
  let restart: ReturnType<typeof setTimeout> | undefined;
  const redact = (text: string): string => {
    const clean = redactTokens(text);
    return options.secret === "" ? clean : clean.split(options.secret).join("[redacted]");
  };
  const start = (): void => {
    const startedAt = Date.now();
    const handle: LarkConsumerHandle = startLarkEventConsumer({
      command: process.env.OMC_LARK_CLI?.trim() || "lark-cli",
      args: options.args,
      onEvent: options.onEvent,
      onError: (error) => log(`WARN: lark-cli ${options.label}: ${redact(error instanceof Error ? error.message : String(error))}`),
      onStderr: (line) => log(`lark-cli ${options.label} stderr: ${redact(line)}`),
    });
    current = handle;
    void handle.closed.then((code) => {
      current = null;
      if (stopped) return;
      // A consumer that ran for a minute counts as healthy: its next exit starts the pauses again
      failures = Date.now() - startedAt >= LARK_RESTART_MAX_MS ? 1 : failures + 1;
      const pauseMs = Math.min(LARK_RESTART_BASE_MS * 2 ** (failures - 1), LARK_RESTART_MAX_MS);
      log(`lark-cli ${options.label} exited with code ${code}; starting it again in ${pauseMs} ms`);
      restartAfter(pauseMs);
    });
  };
  const restartAfter = (pauseMs: number): void => {
    restart = setTimeout(() => {
      restart = undefined;
      start();
    }, pauseMs);
  };
  start();
  return {
    running: () => current !== null,
    stop: () => {
      stopped = true;
      clearTimeout(restart);
      current?.stop();
    },
  };
}

/** Realtime events taken while this many messages wait for their handler are left to the history read */
const LARK_CONSUME_CAPACITY = 64;
/** Message ids kept as handled in the daemon state */
const HANDLED_FEISHU_MESSAGE_LIMIT = 500;

/**
 * Start `lark-cli event consume im.message.receive_v1` for the assistant app instead of polling it. It needs
 * OMC_FEISHU_PROVIDER=1, OMC_FEISHU_CONSUME=1 and the Feishu chat; OMC_LARK_CLI names the binary (default lark-cli).
 * Each event goes to the same handler as a polled message, so the route and the inbox treat both alike.
 *
 * @internal Exported for testing only.
 */
export async function startLarkRealtime(config: ReplyListenerDaemonConfig, state: ReplyListenerState, rateLimiter: RateLimiter): Promise<void> {
  if (larkRealtime !== null || !larkProviderEnabled(process.env) || process.env.OMC_FEISHU_CONSUME !== "1") return;
  if (!config.feishuAppId || !config.feishuAppSecret || !config.feishuChatId) return;
  const target: FeishuTarget = {
    appId: config.feishuAppId,
    appSecret: config.feishuAppSecret,
    chatId: config.feishuChatId,
    domain: config.feishuDomain ?? "feishu",
  };
  // The consumer runs at once. A message is handled once, whichever of the event and the history read takes it first;
  // the history read that each event asks for takes the messages the events miss
  larkRealtime = superviseLarkConsumer({
    label: "message consumer",
    args: ["event", "consume", "im.message.receive_v1"],
    secret: target.appSecret,
    onEvent: (event) => {
      const msg = feishuMessageFromEvent(event);
      if (!msg || msg.chat_id !== target.chatId) return;
      // Until the bot's open_id is known no mention can be checked: the event is left to the history read, which waits for it
      if (botOpenIds.has(target.appId) && !isHandledFeishuMessage(state, msg.message_id)) {
        if (feishuQueued < LARK_CONSUME_CAPACITY) {
          markHandledFeishuMessage(state, msg.message_id);
          void handleInOrder(state, () => handleFeishuMessage(msg, config, target, state, rateLimiter));
        } else {
          log(`WARN: Lark event queue full; message ${msg.message_id} is read from the history`);
        }
      }
      void readHistory(config, state, rateLimiter, target);
    },
  });
  void readHistory(config, state, rateLimiter, target);

  // Approval cards: a click is a card.action.trigger line of its own consumer. The card record names the app that sent
  // the card, and Feishu delivers a click only to that app, so a click of another app's card is ignored.
  larkCardConsumer = superviseLarkConsumer({
    label: "card consumer",
    args: ["event", "consume", "card.action.trigger"],
    secret: target.appSecret,
    onEvent: (event) => {
      // Set when the gate already holds a decision: the card is then replaced by one without buttons. Set when the gate no
      // longer waits and holds none: the card then says that nothing was recorded
      let decidedBefore = false;
      let closedWithoutDecision = false;
      const outcome = handleCardAction(event, {
        stateDir: getGlobalOmcStateRoot(),
        appId: target.appId,
        nowMs: Date.now(),
        decide: (ref, decision) => {
          // A gate that is not waiting any more (its time limit passed, or its run ended) takes no decision: the click changes nothing
          if (!approvalGateWaits(ref)) {
            log(`Lark card click ignored: approval ${ref.runId}/${ref.activationId} is no longer waiting`);
            if (approvalDecisionStands(ref)) decidedBefore = true;
            else closedWithoutDecision = true;
            return false;
          }
          const result = recordApprovalDecision(ref, decision, "feishu-card");
          decidedBefore = result === "already-decided";
          return result === "recorded";
        },
      });
      if (outcome.status === "decided") {
        log(`Approval ${outcome.decision} from a Lark card`);
        void finishLarkCard(target, outcome.messageId, outcome.decision);
      } else if (decidedBefore) {
        log("Lark card click ignored: the gate already has a decision");
        // handleCardAction checked the card before it asked the gate, so the click's message id is a card of this app
        void finishLarkGateCard(target, String((event as { message_id?: unknown }).message_id), patchDecidedElsewhereCard);
      } else if (closedWithoutDecision) {
        void finishLarkGateCard(target, String((event as { message_id?: unknown }).message_id), patchGateClosedCard);
      } else {
        log(`Lark card click ignored: ${outcome.reason}`);
      }
    },
  });
}

/** Stops the realtime consumers of the assistant app; the daemon calls it on shutdown. */
export function stopLarkRealtime(): void {
  larkRealtime?.stop();
  larkRealtime = null;
  larkCardConsumer?.stop();
  larkCardConsumer = null;
}

/** Replaces the decided approval card by its result card; the readback is logged, not retried. */
async function finishLarkCard(target: FeishuTarget, messageId: string, decision: ApprovalDecision): Promise<void> {
  try {
    const token = await getTenantToken({ fetch, appId: target.appId, appSecret: target.appSecret, domain: target.domain, now: Date.now() });
    const verified = await patchResultCard({ domain: target.domain, token, messageId, decision });
    if (!verified) log("WARN: Lark result card did not read back");
  } catch (error) {
    log(`WARN: Lark result card failed: ${redactTokens(error instanceof Error ? error.message : String(error))}`);
  }
}

/** Replaces the card of a gate that holds no pending decision by a card without buttons; `patch` picks the card. The readback is logged only. */
async function finishLarkGateCard(
  target: FeishuTarget,
  messageId: string,
  patch: (options: { domain: FeishuDomain; token: string; messageId: string }) => Promise<boolean>,
): Promise<void> {
  try {
    const token = await getTenantToken({ fetch, appId: target.appId, appSecret: target.appSecret, domain: target.domain, now: Date.now() });
    const verified = await patch({ domain: target.domain, token, messageId });
    if (!verified) log("WARN: Lark closed card did not read back");
  } catch (error) {
    log(`WARN: Lark closed card failed: ${redactTokens(error instanceof Error ? error.message : String(error))}`);
  }
}

/** Tells the chat the outcome of a reply to a gate that no longer waits: no decision was recorded, or the one that stands is kept */
async function sendGateNotice(target: FeishuTarget, text: string): Promise<void> {
  try {
    const token = await getTenantToken({ fetch, appId: target.appId, appSecret: target.appSecret, domain: target.domain, now: Date.now() });
    await sendFeishuText({ domain: target.domain, chatId: target.chatId, text, token });
  } catch (error) {
    if (error instanceof FeishuApiError && error.invalidToken) invalidateTenantToken(target.appId, target.domain);
    log(`WARN: Failed to send the gate notice: ${redactTokens(error instanceof Error ? error.message : String(error))}`);
  }
}

/** Confirmation text sent to the Feishu chat after a reply was injected */
const FEISHU_INJECTED_CONFIRMATION = "Injected into Claude Code session.";

/** The text of a reply to a gate that no longer waits while its decision stands: the reply changed nothing, the decision is kept */
const DECISION_STANDS_TEXT = "The gate already has a recorded decision, so this reply changed nothing.";

/** The text of a Feishu text message without the `@_user_N` placeholders of mentions; null when it is not text. */
function parseFeishuText(content: string | undefined): string | null {
  if (!content) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return null;
  }
  const text = (parsed as { text?: unknown } | null)?.text;
  if (typeof text !== "string") return null;
  return text.replace(/@_user_\d+/g, "").trim();
}

/**
 * Hand a Lark message to the chat route of its app and chat. A reply to a message the bot sent counts as a mention only
 * after the parent is read and its sender is the app itself. Replies to registered notifications are not routed.
 */
async function routeFeishuMessage(
  msg: FeishuMessage,
  config: ReplyListenerDaemonConfig,
  target: FeishuTarget,
): Promise<boolean> {
  if (process.env.OMC_REPLY_ROUTES !== "1" || msg.msg_type !== "text") return false;
  if (msg.parent_id && lookupByMessageId("feishu", msg.parent_id)) return false;
  const text = parseFeishuText(msg.body?.content);
  const senderId = msg.sender?.id;
  if (!text || !senderId) return false;

  const message: InboundMessage = {
    platform: "feishu",
    appId: target.appId,
    chat: msg.chat_id,
    senderId,
    sender: senderId,
    messageId: msg.message_id,
    text,
    mentionsBot: mentionsOpenId(msg.mentions, await botOpenIdOf(target)),
  };
  const candidates = (config.routes ?? []).filter((route) => route.platform === "feishu");
  // A reply that does not mention the bot is read against its parent: a reply to the bot's own message counts as a mention
  if (!msg.parent_id || message.mentionsBot || candidates.length === 0) {
    return routeLark(message, msg, config);
  }
  const replyToBot = await isReplyToBot(target, msg.parent_id).catch((error: unknown) => {
    log(`WARN: Lark parent read failed: ${redactTokens(error instanceof Error ? error.message : String(error))}`);
    return false;
  });
  return routeLark({ ...message, replyToBot }, msg, config);
}

/** Whether the parent message was sent by the bot. A rejected token is refreshed and the read is repeated once. */
async function isReplyToBot(target: FeishuTarget, parentId: string): Promise<boolean> {
  const readParent = async () => {
    const token = await getTenantToken({ fetch, appId: target.appId, appSecret: target.appSecret, domain: target.domain, now: Date.now() });
    return readFeishuMessage({ domain: target.domain, messageId: parentId, token });
  };
  let parent: Awaited<ReturnType<typeof readParent>>;
  try {
    parent = await readParent();
  } catch (error) {
    if (!(error instanceof FeishuApiError) || !error.invalidToken) throw error;
    invalidateTenantToken(target.appId, target.domain);
    parent = await readParent();
  }
  return parent?.senderId === target.appId;
}

/**
 * Queue a Lark message for its route. With OMC_FEISHU_PROVIDER=1 the event is written to the owner inbox first; a failed
 * write throws, so the message is not injected without its inbox record.
 */
function routeLark(message: InboundMessage, msg: FeishuMessage, config: ReplyListenerDaemonConfig): boolean {
  const match = resolveRoute(message, config.routes ?? [], (sessionId) => lookupBySessionId(sessionId)?.tmuxPaneId);
  if (!match) return false;
  // A route whose session has no pane is dropped by routeInbound. It is not captured here: a captured item would stay in the inbox.
  if (match.paneId !== null && larkProviderEnabled(process.env) && message.appId !== undefined) {
    const captured = captureItem(getGlobalOmcStateRoot(), {
      kind: "message",
      messageId: msg.message_id,
      route: larkRouteName(message.appId, message.chat),
      chatId: message.chat,
      senderId: message.senderId,
      text: message.text,
      createTimeMs: Number(msg.create_time),
    });
    // An item already in the inbox was routed before, so a redelivery is not injected a second time. A catch-up that only
    // captured the item left it captured: the daemon injects it now and marks it processing
    if (!captured && readItem(getGlobalOmcStateRoot(), larkRouteName(message.appId, message.chat), msg.message_id)?.state !== "captured") {
      return true;
    }
  }
  return routeInbound(message, config, null);
}

/**
 * Marks the messages of a Lark batch that was injected as processing, then adds a reaction to each. The local mark comes
 * first, so a failed token read leaves no injected message in "captured". Failures are logged only.
 */
async function markLarkProcessing(config: ReplyListenerDaemonConfig, appId: string, chat: string, messages: InboundMessage[]): Promise<void> {
  if (!larkProviderEnabled(process.env)) return;
  const route = larkRouteName(appId, chat);
  for (const message of messages) {
    try {
      markProcessing(getGlobalOmcStateRoot(), route, message.messageId);
    } catch (error) {
      log(`WARN: Lark inbox update failed: ${redactTokens(error instanceof Error ? error.message : String(error))}`);
    }
  }
  if (!config.feishuAppId || !config.feishuAppSecret) return;
  const domain = config.feishuDomain ?? "feishu";
  try {
    const token = await getTenantToken({ fetch, appId: config.feishuAppId, appSecret: config.feishuAppSecret, domain, now: Date.now() });
    for (const message of messages) {
      await reactProcessing({ domain, messageId: message.messageId, token }).catch((error) => {
        log(`WARN: Lark reaction failed: ${redactTokens(error instanceof Error ? error.message : String(error))}`);
      });
    }
  } catch (error) {
    log(`WARN: Lark reaction failed: ${redactTokens(error instanceof Error ? error.message : String(error))}`);
  }
}

const LARK_OPEN_BASE: Record<FeishuDomain, string> = {
  feishu: "https://open.feishu.cn",
  lark: "https://open.larksuite.com",
};
/** Time limit of one Lark request that the daemon waits for before it tries again at the next read */
const LARK_REQUEST_TIMEOUT_MS = 10_000;
/** The open_id of the bot, read once per app. Undefined when Lark does not answer: then no mention addresses the bot. */
const botOpenIds = new Map<string, string>();
async function botOpenIdOf(target: FeishuTarget): Promise<string | undefined> {
  const known = botOpenIds.get(target.appId);
  if (known !== undefined) return known;
  try {
    const token = await getTenantToken({ fetch, appId: target.appId, appSecret: target.appSecret, domain: target.domain, now: Date.now() });
    const response = await fetch(`${LARK_OPEN_BASE[target.domain]}/open-apis/bot/v3/info`, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(LARK_REQUEST_TIMEOUT_MS),
    });
    const body = (await response.json()) as { code?: unknown; bot?: { open_id?: unknown } };
    const openId = body.bot?.open_id;
    if (body.code !== 0 || typeof openId !== "string") {
      // A rejected token is fetched again at the next read
      invalidateTenantToken(target.appId, target.domain);
      throw new Error(`no bot open_id (code ${String(body.code)})`);
    }
    botOpenIds.set(target.appId, openId);
    return openId;
  } catch (error) {
    log(`WARN: Lark bot info failed: ${redactTokens(error instanceof Error ? error.message : String(error))}`);
    return undefined;
  }
}

/** Whether a Lark mention list names the bot. A realtime line gives the id as text, the history as an {open_id} object. */
function mentionsOpenId(mentions: unknown[] | undefined, openId: string | undefined): boolean {
  if (openId === undefined) return false;
  return (mentions ?? []).some((mention) => {
    const id = (mention as { id?: unknown } | null)?.id;
    return id === openId || (typeof id === "object" && id !== null && (id as { open_id?: unknown }).open_id === openId);
  });
}

/**
 * The Lark routes the daemon can serve: a route reads one chat through the app the daemon runs (OMC_FEISHU_APP_ID and
 * OMC_FEISHU_CHAT_ID). Any other Lark route is dropped with a message instead of waiting silently.
 *
 * @internal Exported for testing only.
 */
export function servedLarkRoutes(config: ReplyListenerDaemonConfig): ReplyListenerDaemonConfig["routes"] {
  return config.routes?.filter((route) => {
    if (route.platform !== "feishu") return true;
    const served = route.appId === config.feishuAppId && route.chat === config.feishuChatId;
    if (!served) {
      log(`WARN: Lark route for chat ${route.chat} of app ${route.appId ?? "-"} is dropped: the daemon reads chat ${config.feishuChatId ?? "-"} of app ${config.feishuAppId ?? "-"}`);
    }
    return served;
  });
}

async function handleFeishuMessage(
  msg: FeishuMessage,
  config: ReplyListenerDaemonConfig,
  target: FeishuTarget,
  state: ReplyListenerState,
  rateLimiter: RateLimiter,
): Promise<void> {
  const senderId = msg.sender?.id;
  const authorized = !!senderId && (config.authorizedFeishuOpenIds ?? []).includes(senderId);
  // Captured before the routes, as on the other platforms: a routed message is handled there and goes no further
  if (authorized) {
    noteFollowThroughText(
      "lk",
      msg.chat_id,
      msg.message_id,
      senderId,
      msg.msg_type === "text" ? (parseFeishuText(msg.body?.content) ?? "") : "",
      log,
    );
  }
  if (await routeFeishuMessage(msg, config, target)) return;
  if (!authorized) return;

  // Only messages that mention the bot are taken (see pollFeishu); a mention of another person does not count
  if (!mentionsOpenId(msg.mentions, await botOpenIdOf(target))) {
    return;
  }

  // Filter: a reply to a message the registry maps to a pane
  if (msg.msg_type !== "text" || !msg.parent_id) {
    return;
  }
  const mapping = lookupByMessageId("feishu", msg.parent_id);
  if (!mapping) {
    return;
  }

  const text = parseFeishuText(msg.body?.content);
  if (!text) {
    return;
  }

  // Approval-gate replies resolve the gate instead of injecting a pane
  if (mapping.approvalRef) {
    // A gate that no longer waits takes no decision from a reply: the chat is told so, as the card is
    if (parseApprovalReply(text) !== null && !approvalGateWaits(mapping.approvalRef)) {
      // A decision that stands is named as recorded; only a gate that holds none is told that nothing was recorded
      const decided = approvalDecisionStands(mapping.approvalRef);
      log(`Feishu reply on approval message ${msg.parent_id} ignored: approval ${mapping.approvalRef.runId}/${mapping.approvalRef.activationId} is no longer waiting`);
      await sendGateNotice(target, decided ? DECISION_STANDS_TEXT : GATE_CLOSED_TEXT);
      return;
    }
    const decision = handleApprovalReply(mapping.approvalRef, text, "feishu");
    if (decision === null) {
      log(`Feishu reply on approval message ${msg.parent_id} was not a decision; ignored`);
    }
    return;
  }

  if (!rateLimiter.canProceed()) {
    log(`WARN: Rate limit exceeded, dropping Feishu message ${msg.message_id}`);
    state.errors++;
    return;
  }

  // The envelope names the sender, the chat and the send time; injectReply applies sanitizeReplyInput
  const sentAt = new Date(Number(msg.create_time)).toISOString();
  const envelope = `[Feishu | ${senderId} | ${msg.chat_id} | ${sentAt}] ${composeInboundText(text, [])}`;
  const success = await injectReplyTellingChat(
    config,
    {
      platform: "feishu",
      chat: String(msg.chat_id),
      messageId: String(msg.message_id),
      senderId: senderId ?? "",
      sender: senderId ?? "",
      appId: target.appId,
      text,
    },
    mapping.tmuxPaneId,
    envelope,
    "feishu",
    mapping,
  );
  if (!success) {
    state.errors++;
    return;
  }
  state.messagesInjected++;

  // Confirmation (non-critical, one attempt)
  try {
    const token = await getTenantToken({
      fetch,
      appId: target.appId,
      appSecret: target.appSecret,
      domain: target.domain,
      now: Date.now(),
    });
    await sendFeishuText({
      domain: target.domain,
      chatId: target.chatId,
      text: FEISHU_INJECTED_CONFIRMATION,
      token,
    });
  } catch (e) {
    if (e instanceof FeishuApiError && e.invalidToken) {
      invalidateTenantToken(target.appId, target.domain);
    }
    log(
      `WARN: Failed to send Feishu confirmation: ${redactTokens(e instanceof Error ? e.message : String(e))}`,
    );
  }
}

/** Prune stale registry entries every hour */
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
/** The chat queue's worker is checked this often, so entries queued by the channel stream or a failed send are sent. */
const CHAT_WORKER_CHECK_MS = 60 * 1000;

/**
 * The state a daemon starts from: the saved state, or a fresh one, with this process as the pid. Failures saved by
 * an earlier run describe credentials that may since have been fixed, so they are cleared here.
 * @internal Exported for testing only.
 */
export function resumeDaemonState(saved: ReplyListenerState | null): ReplyListenerState {
  const state: ReplyListenerState = saved || {
    isRunning: true,
    pid: process.pid,
    startedAt: new Date().toISOString(),
    lastPollAt: null,
    telegramLastUpdateId: null,
    discordLastMessageId: null,
    messagesInjected: 0,
    errors: 0,
  };
  state.isRunning = true;
  state.pid = process.pid;
  state.startupFailures = [];
  if (handoffEnabled()) state.version = RUNNING_VERSION;
  else delete state.version;
  return state;
}

/**
 * Record this daemon's own start identity in its state and PID record. The parent
 * records it asynchronously and may exit first, and the poll loop rewrites the state
 * from its own copy on every tick, which would drop an identity written later.
 * @internal Exported for testing only.
 */
export async function recordDaemonStartIdentity(
  state: ReplyListenerState,
): Promise<void> {
  const record = readPidRecord();
  // Bounded, so a slow process lookup cannot hold up the poll loop; a null identity records nothing.
  const identity = await getProcessStartIdentity(process.pid, Date.now() + 2000);
  if (
    !identity ||
    record?.pid !== process.pid ||
    !record.generation ||
    (state.generation && record.generation !== state.generation)
  )
    return;
  state.generation = record.generation;
  state.processStartIdentity = identity;
  writePidFile({
    pid: process.pid,
    generation: record.generation,
    processStartIdentity: identity,
  });
  writeDaemonState(state);
}

/**
 * Main daemon polling loop
 */
/**
 * Starts the Discord voice channel when both switches are on and a bot token is set. Resolves with the session, or with
 * null when the channel stays off or fails to start. A start failure is logged and never ends the poll loop. The
 * channel's own log lines (speech recognition, /vc) go to the same log, not to the stderr of the detached daemon.
 */
export async function startDiscordVoiceChannel(
  discordBotToken: string | undefined,
  authorizedDiscordUserIds: string[],
  env: NodeJS.ProcessEnv,
  logMessage: (message: string) => void,
): Promise<DiscordVoiceSession | null> {
  if (!discordBotToken || env.OMC_MEETINGS !== "1" || env.OMC_DISCORD_VOICE !== "1") return null;
  try {
    const { discordVoiceEnabled, discordVoiceConfigFromEnv, productionDeps, startDiscordVoice } = await import("../meetings/discord-voice.js");
    if (!discordVoiceEnabled()) return null;
    return await startDiscordVoice(discordVoiceConfigFromEnv(env, authorizedDiscordUserIds, discordBotToken), {
      ...productionDeps(),
      log: (message: string) => logMessage(redactTokens(message)),
    });
  } catch (e: unknown) {
    logMessage(`WARN: Discord voice channel not started: ${redactTokens(e instanceof Error ? e.message : String(e))}`);
    return null;
  }
}

async function pollLoop(): Promise<void> {
  log("Reply listener daemon starting poll loop");
  // The daemon is long-lived: the helper gets its configured timeout, not the 1 s hook budget.
  loadSecretsHelper(Number.POSITIVE_INFINITY);
  // The environment before the provider keys leave it. A listener that a handoff starts gets this environment, so the keys
  // reach it as they reached this one; nothing taken from it is written to the state, the PID record or the log.
  const launchEnv = { ...process.env };
  // The persona and the X agent read some of the same keys: the persona takes its set from a copy, so the X agent still
  // finds its own, and the last call removes the persona's other keys from the daemon environment.
  personaProviderEnv = takeProviderAuthEnv({ ...process.env });
  const agentCredentials = takeAgentCredentials();
  takeProviderAuthEnv(process.env);

  const config = await buildDaemonConfig();
  if (!config) {
    // Under the service, no config means wait for a settings change: SERVICE_BUSY_EXIT restarts it without counting a failure.
    if (process.env.OMC_SERVICE === "1") {
      log(
        "No notification config for the reply listener: nothing to listen to, the service waits for a settings change",
      );
      process.exit(SERVICE_BUSY_EXIT);
    }
    log("ERROR: No notification config found for reply listener, exiting");
    process.exit(1);
  }

  if (followThroughEnabled()) {
    // An invalid followThrough config disables only the capture; the reply listener keeps running.
    try {
      const { getFollowThroughConfig } = await import("./config.js");
      for (const source of unreadFollowThroughSources(getFollowThroughConfig(), config)) {
        log(`WARN: follow-through source ${source} is not read by the reply listener; its messages are not captured`);
      }
    } catch (error) {
      log(
        `WARN: follow-through config is invalid, no message is captured: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  const state = resumeDaemonState(readDaemonState());
  state.streamBlockTargets = streamBlockTargetsOf(config, process.env);
  await recordDaemonStartIdentity(state);

  const rateLimiter = new RateLimiter(config.rateLimitPerMinute);
  let lastPruneAt = Date.now();
  // The channel stream keeps its drafts across restarts of the inputs; only its timer starts and stops with them.
  const channelStream = createDaemonChannelStream(config, process.env, log);

  // The inputs that take messages in. stop() ends all of them: a handoff stops them before it moves the listener, and a
  // handoff that does not happen starts them again.
  const startInputs = async (): Promise<() => void> => {
    const stopX = config.x ? startXPolling(config.x, agentCredentials) : null;
    void startLarkRealtime(config, state, rateLimiter);

    // Discord voice channel (/vc, transcript). Not awaited: the gateway connect must not hold the poll loop.
    let voiceStopped = false;
    startDiscordVoiceChannel(config.discordBotToken, config.authorizedDiscordUserIds, process.env, log).then((session) => {
      // A session that comes up after stop() is stopped at once, so no connection outlives its inputs.
      if (voiceStopped) {
        session?.stop();
        return;
      }
      discordVoice = session;
      if (session) log("Discord voice channel started");
    });

    // Start Slack Socket Mode listener if configured
    let slackSocket: import("./slack-socket.js").SlackSocketClient | null = null;
    if (config.slackAppToken && config.slackBotToken && config.slackChannelId) {
      if (typeof WebSocket === "undefined") {
        log(
          "WARN: WebSocket not available (requires Node 20.10+), Slack Socket Mode disabled",
        );
      } else {
        try {
          const { SlackSocketClient, addSlackReaction } =
            await import("./slack-socket.js");
          const slackChannelId = config.slackChannelId;
          const slackBotToken = config.slackBotToken;
          // Routed Slack messages are handled one after another in arrival order: the socket delivers events in parallel, so a
          // text would otherwise overtake a file that came before it while the file is downloaded.
          let slackRouting: Promise<boolean> = Promise.resolve(false);

          slackSocket = new SlackSocketClient(
            {
              appToken: config.slackAppToken,
              botToken: slackBotToken,
              channelId: slackChannelId,
            },
            (event) => trackInbound(async () => {
              // Authorization: fail-closed — reject when no authorized users configured
              if (
                !config.authorizedSlackUserIds ||
                config.authorizedSlackUserIds.length === 0
              ) {
                log(
                  "WARN: No authorized Slack user IDs configured, rejecting all messages (fail-closed)",
                );
                return;
              }
              if (!config.authorizedSlackUserIds.includes(event.user)) {
                log(
                  `REJECTED Slack message from unauthorized user ${event.user}`,
                );
                return;
              }

              noteObservedContact(
                {
                  platform: "slack",
                  kind: "group",
                  chatId: slackChannelId,
                  userId: event.user,
                },
                () => lookupSlackUserName(slackBotToken, event.user),
              );

              // Chat routes: a message that is not a reply to a registered notification goes to the route that covers it
              const threadRoot =
                event.thread_ts && event.thread_ts !== event.ts ? event.thread_ts : undefined;
              const inbound: InboundMessage = {
                platform: "slack-bot",
                chat: slackChannelId,
                thread: threadRoot,
                senderId: event.user,
                sender: event.user,
                messageId: event.ts,
                text: event.text,
              };
              noteFollowThroughMessage(inbound, log);
              const repliedTo = threadRoot ? lookupByMessageId("slack-bot", threadRoot) : null;
              if (!repliedTo) {
                // A file without a download address is not saved: the text names it as omitted, as for any file a route leaves out.
                const files = slackInboundFiles(event.files ?? [], slackBotToken ?? "");
                const unsaved = files.length === 0 && (event.files?.length ?? 0) > 0;
                const routed = unsaved ? { ...inbound, text: routedText(event.text, true) } : inbound;
                const handled = slackRouting.then(async () =>
                  routeInbound(await attachRouteFiles(routed, files, config, null), config, null),
                );
                slackRouting = handled.catch(() => false);
                if (await handled) return;
              }

              // Rate limiting
              if (!rateLimiter.canProceed()) {
                log(
                  `WARN: Rate limit exceeded, dropping Slack message ${event.ts}`,
                );
                state.errors++;
                return;
              }

              // Find target pane for injection
              let targetPaneId: string | null = null;
              let targetMapping: SessionMapping | undefined;

              // Thread replies: look up parent message in session registry
              if (event.thread_ts && event.thread_ts !== event.ts) {
                const mapping = lookupByMessageId("slack-bot", event.thread_ts);
                if (mapping) {
                  // Approval-gate replies resolve the gate instead of injecting a pane
                  if (mapping.approvalRef) {
                    const decision = handleApprovalReply(
                      mapping.approvalRef,
                      event.text,
                      "slack",
                    );
                    if (decision !== null) {
                      try {
                        await addSlackReaction(
                          slackBotToken,
                          slackChannelId,
                          event.ts,
                        );
                      } catch (e) {
                        log(`WARN: Failed to add Slack approval reaction: ${e}`);
                      }
                    } else {
                      log(
                        `Slack reply on approval message ${event.thread_ts} was not a decision; ignored`,
                      );
                    }
                    return;
                  }
                  targetPaneId = mapping.tmuxPaneId;
                  targetMapping = mapping;
                }
              }

              // No thread match: skip injection to avoid sending to an unrelated session.
              // Discord and Telegram already skip when no match is found.

              if (!targetPaneId) {
                await refuseUnroutedSlackFiles(config, slackBotToken, slackChannelId, event, threadRoot);
                log("WARN: No target pane found for Slack message, skipping");
                return;
              }

              const withFiles = channelMediaEnabled() && (event.files?.length ?? 0) > 0;
              const text = withFiles ? await slackMessageText(config, slackBotToken ?? "", targetMapping, event) : composeInboundText(event.text, []);
              if (withFiles && text === "") return;

              if (channelOpsEnabled()) {
                enqueueInjection({
                  paneId: targetPaneId,
                  text,
                  platform: "slack",
                  mapping: targetMapping,
                  messageRef: event.ts,
                });
                return;
              }

              // Inject reply
              const injectedAt = Date.now();
              const success = await injectReplyTellingChat(
                config,
                {
                  platform: "slack-bot",
                  chat: slackChannelId ?? "",
                  messageId: event.ts,
                  ...(event.thread_ts ? { thread: event.thread_ts } : {}),
                  senderId: event.user ?? "",
                  sender: event.user ?? "",
                  text,
                },
                targetPaneId,
                text,
                "slack",
                targetMapping,
              );
              if (success) {
                state.messagesInjected++;
                writeDaemonState(state);
                await acknowledgeSlackInjection(slackBotToken, slackChannelId, event.ts);
                if (targetMapping) followPhaseReactions(config, "slack-bot", event.ts, targetMapping, injectedAt, text);
              } else {
                state.errors++;
                writeDaemonState(state);
              }
            }),
            log,
          );

          await slackSocket.start({ failOnRefusal: channelOpsEnabled() });
          log("Slack Socket Mode listener started");
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          log(`ERROR: Failed to start Slack Socket Mode: ${message}`);
          noteStartupFailure(state, "slack", message);
          slackSocket = null;
        }
      }
    }

    // Chat adapters that take input (platforms/): each runs until shutdown.
    const adapterAbort = new AbortController();
    startAdapterInbound(config, state, rateLimiter, adapterAbort.signal, log);

    // Scheduled chat turns: checked once a minute while the group persona is on. A relay-only daemon runs none: its config
    // is read once at start and never reloaded, so this one check covers the whole run.
    if (!config.relayOnly) startScheduledChatTurns(log, adapterAbort.signal);

    // Channel stream (OMC_CHANNEL_STREAM): progress drafts for the turns the hooks record. Its own timer, so the
    // draft timings do not wait for the reply poll.
    const channelStreamTimer = channelStream
      ? setInterval(() => {
          void channelStream.tick(Date.now());
        }, CHANNEL_TICK_MS)
      : null;

    return () => {
      stopX?.();
      adapterAbort.abort();
      voiceStopped = true;
      discordVoice?.stop();
      discordVoice = null;
      if (slackSocket) {
        slackSocket.stop();
        slackSocket = null;
      }
      if (channelStreamTimer) clearInterval(channelStreamTimer);
      stopLarkRealtime();
    };
  };

  let stopInputs = await startInputs();
  // Whether the inputs are stopped for a handoff that has not restarted them yet.
  let inputsStopped = false;
  const restartInputs = async (): Promise<void> => {
    historyReadsHeld = false;
    stopInputs = await startInputs();
    inputsStopped = false;
  };

  // Waits, delivering the routed messages that are due, until nothing is in progress. False when the wait runs out.
  const quietInputs = async (): Promise<boolean> => {
    historyReadsHeld = true;
    stopInputs();
    inputsStopped = true;
    const deadline = Date.now() + HANDOFF_QUIET_MS;
    try {
      for (;;) {
        await deliverRoutedMessages(config, state, rateLimiter);
        // A channel stream pass in progress may send a block whose ids are already recorded: its end is waited for too.
        if (!listenerBusy() && !channelStream?.busy) return true;
        if (Date.now() >= deadline) return false;
        await new Promise((resolve) => setTimeout(resolve, HANDOFF_QUIET_STEP_MS));
      }
    } catch (error) {
      log(`Handoff wait failed: ${errorText(error)}`);
      return false;
    }
  };

  // Moves this listener to the newer code, or with the service exits so the service starts that code. Runs only while
  // the listener is idle; its inputs stop first, and start again when the move does not happen. Returns the exit code of
  // this process, or null when it goes on.
  const handOver = async (next: { version: string; root: string }, modulePath: string): Promise<number | null> => {
    if (!(await quietInputs())) {
      await restartInputs();
      return null;
    }
    if (process.env.OMC_SERVICE === "1") {
      log(
        next.version === RUNNING_VERSION
          ? `settings.json changed; exiting with code ${SERVICE_RESTART_EXIT} so the service starts it`
          : `OMC ${next.version} is installed; exiting with code ${SERVICE_RESTART_EXIT} so the service starts it`,
      );
      // The stopped state is written from a copy: when a write fails, the live state still runs and the inputs restart.
      writeDaemonState({ ...state, isRunning: false, pid: null, streamBlockTargets: [] });
      removePidFile();
      state.isRunning = false;
      state.pid = null;
      state.streamBlockTargets = [];
      return SERVICE_RESTART_EXIT;
    }
    writeDaemonState(state);
    handedOff = true;
    let launched: LaunchedListener | null = null;
    try {
      launched = launchListener(modulePath, launchEnv, state, next.version, { command: process.execPath, cwd: existingCwd() });
    } catch (error) {
      log(`Could not start OMC ${next.version}: ${errorText(error)}`);
    }
    const outcome = launched === null ? "failed" : await watchSuccessor(launched.child);
    if (launched === null || outcome === "failed") {
      handedOff = false;
      // A successor that failed may have saved cursors: they are taken, and this listener's own PID is restored.
      const saved = readDaemonState();
      if (saved !== null) adoptCursors(state, saved);
      state.pid = process.pid;
      state.isRunning = true;
      try {
        writePidFile({ pid: process.pid, generation: state.generation, processStartIdentity: state.processStartIdentity });
        writeDaemonState(state);
      } catch (error) {
        log(`Could not restore PID ${process.pid}: ${errorText(error)}`);
      }
      // A successor that failed may have taken rows of the durable queue: they are queued again before the inputs restart.
      // After the PID is restored, so a throw here leaves no PID of a dead successor.
      try {
        requeueHeldInbound();
      } catch (error) {
        log(`Could not queue held inbound messages again: ${errorText(error)}`);
      }
      log(`OMC ${next.version} did not start; staying on ${RUNNING_VERSION}`);
      rejectDaemonCode(next.version);
      await restartInputs();
      return null;
    }
    if (outcome === "up") {
      log(`Moved from OMC ${RUNNING_VERSION} to ${next.version} (PID ${process.pid} -> ${launched.child.pid})`);
    }
    return 0;
  };

  // Acts on newer installed code before a poll. Returns the exit code when this process must stop, or null when it goes
  // on. A failing check is logged and polling goes on, so a broken update check never stops the chats.
  const takeNewerCode = async (): Promise<number | null> => {
    let next: { version: string; root: string } | null;
    try {
      next = process.env.OMC_SERVICE === "1" ? await serviceUpdate() : nextDaemonCode();
    } catch (error) {
      log(`Code update check failed: ${errorText(error)}`);
      return null;
    }
    // A busy listener keeps its turn and moves on a later poll.
    if (next === null || listenerBusy()) return null;
    const modulePath = join(next.root, "dist", "notifications", "reply-listener.js");
    // Running code needs no load check: a settings change restarts the same version.
    if (next.version !== RUNNING_VERSION && !(await loadsInChild(modulePath))) {
      log(`OMC ${next.version} does not load; staying on ${RUNNING_VERSION}`);
      rejectDaemonCode(next.version);
      return null;
    }
    const lock = acquireFileLockSync(START_LOCK_PATH, START_LOCK_OPTIONS);
    if (lock === null) return null;
    handoffLock = lock;
    try {
      return await handOver(next, modulePath);
    } catch (error) {
      log(`Handoff failed: ${errorText(error)}`);
      handedOff = false;
      if (inputsStopped) await restartInputs();
      return null;
    } finally {
      releaseHandoffLock();
    }
  };

  // Graceful shutdown handlers
  const shutdown = () => {
    // A handoff in progress holds the start lock: it is released here, since process.exit skips the handoff's cleanup.
    releaseHandoffLock();
    // Once a successor runs, the PID and state files belong to it: this process leaves them as they are.
    if (handedOff) process.exit(0);
    stopInputs();
    log("Shutdown signal received");
    state.isRunning = false;
    state.streamBlockTargets = [];
    writeDaemonState(state);
    removePidFile();
    process.exit(0);
  };

  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  // Prune stale registry entries on startup
  try {
    pruneStale();
    log("Pruned stale registry entries");
  } catch (e) {
    log(`WARN: Failed to prune stale entries: ${e}`);
  }

  const durableInboundActive = platformAdapters().some(
    (adapter) => adapter.durableInbound === true && isAdapterActivated(adapter.id),
  );
  // A message held in memory by an earlier run was never injected: its row is due again.
  const requeueHeldInbound = (): void => {
    if (!durableInboundActive) return;
    const requeued = ingress().releaseHeld();
    if (requeued > 0) log(`${requeued} inbound message(s) held by the previous run are queued again`);
  };
  requeueHeldInbound();
  // The chat queue's worker: started now, then from the loop every CHAT_WORKER_CHECK_MS. A no-op with the outbox off.
  ensureChatWorker();
  let lastChatWorkerAt = Date.now();
  while (state.isRunning) {
    try {
      // Newer code is acted on before any poll, so a listener that moves never polls again. Every path needs
      // OMC_DAEMON_HANDOFF=1 or a service run; otherwise the loop takes no extra await.
      if (handoffEnabled() || process.env.OMC_SERVICE === "1") {
        const exitCode = await takeNewerCode();
        if (exitCode !== null) {
          process.exit(exitCode);
          return;
        }
      }
      state.lastPollAt = new Date().toISOString();

      // Poll platforms sequentially (shared state, avoid race conditions)
      // A relay-only daemon polls no platform and delivers no routes.
      if (!config.relayOnly) {
        await pollDiscord(config, state, rateLimiter);
        await pollTelegram(config, state, rateLimiter);
        await deliverRoutedMessages(config, state, rateLimiter);
        await pollFeishu(config, state, rateLimiter);
      }

      if (startingUp) {
        startingUp = false;
        const verdict = startupVerdict(
          configuredPlatforms(config),
          state.startupFailures ?? [],
        );
        // A chat adapter that takes input has no startup failure to report, so it keeps the daemon up
        const adapterListening = platformAdapters().some(
          (adapter) => adapter.startInbound && isAdapterActivated(adapter.id),
        );
        if (channelOpsEnabled() && verdict === "all-failed" && !adapterListening) {
          log("ERROR: Every configured platform refused its credentials, exiting");
          state.isRunning = false;
          state.streamBlockTargets = [];
          writeDaemonState(state);
          removePidFile();
          process.exit(1);
        }
      }

      if (!config.relayOnly && (channelOpsEnabled() || durableInboundActive)) {
        // A failing queue must not stop the poll cycle, the verdict or the prune below
        try {
          await drainIngressQueue(config, state, rateLimiter);
        } catch (drainError) {
          state.errors++;
          state.lastError = redactTokens(
            drainError instanceof Error ? drainError.message : String(drainError),
          );
          log(`Ingress drain error: ${state.lastError}`);
        }
      }

      if (Date.now() - lastChatWorkerAt > CHAT_WORKER_CHECK_MS) {
        ensureChatWorker();
        lastChatWorkerAt = Date.now();
      }

      // Periodic prune (every hour)
      if (Date.now() - lastPruneAt > PRUNE_INTERVAL_MS) {
        try {
          pruneStale();
          lastPruneAt = Date.now();
          log("Pruned stale registry entries");
        } catch (e) {
          log(
            `WARN: Prune failed: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }

      writeDaemonState(state);

      // Wait for next poll
      await new Promise((resolve) =>
        setTimeout(resolve, config.pollIntervalMs),
      );
    } catch (error) {
      state.errors++;
      state.lastError = redactTokens(
        error instanceof Error ? error.message : String(error),
      );
      log(`Poll error: ${state.lastError}`);
      writeDaemonState(state);

      // Back off on repeated errors
      await new Promise((resolve) =>
        setTimeout(resolve, config.pollIntervalMs * 2),
      );
    }
  }

  log("Poll loop ended");
}

// ============================================================================
// Daemon Control
// ============================================================================

/** Chat messages whose handler has not finished; a handoff of the listener waits for them. */
let inboundInFlight = 0;

async function trackInbound<T>(work: () => T | Promise<T>): Promise<T> {
  inboundInFlight++;
  try {
    return await work();
  } finally {
    inboundInFlight--;
  }
}

/** Set when this process has started its successor: its shutdown leaves the PID and state files to the successor. */
let handedOff = false;

/** Releases the start lock a handoff holds. Called when the handoff ends and by a shutdown; only the first call releases it. */
function releaseHandoffLock(): void {
  if (handoffLock === null) return;
  releaseFileLockSync(handoffLock);
  handoffLock = null;
}

/** The directory a successor starts in: this process's own when it still exists, otherwise the home directory. */
function existingCwd(): string {
  try {
    const cwd = process.cwd();
    if (existsSync(cwd)) return cwd;
  } catch {
    // The working directory was removed: process.cwd() throws.
  }
  return homedir();
}

/**
 * Whether the listener has work in progress that a handoff must not cut off: a chat turn, an X poll, a Feishu message,
 * a routed message still waiting, a chat message whose handler runs, a history read of Lark, or a voice call.
 * @internal Exported for testing only.
 */
export function listenerBusy(): boolean {
  return (
    busyChatCount() > 0 ||
    feishuQueued > 0 ||
    historyReadsOpen > 0 ||
    xPolling ||
    (routing?.batcher.waiting ?? 0) > 0 ||
    inboundInFlight > 0 ||
    (discordVoice?.connections().length ?? 0) > 0
  );
}

/** The cursors a listener continues from. A listener started without them replays the backlog of the platforms. */
function cursorsOf(saved: ReplyListenerState): Partial<ReplyListenerState> {
  return {
    telegramLastUpdateId: saved.telegramLastUpdateId ?? null,
    discordLastMessageId: saved.discordLastMessageId ?? null,
    feishuLastCreateTimeMs: saved.feishuLastCreateTimeMs,
    feishuLastMessageIds: saved.feishuLastMessageIds,
    feishuHandledMessageIds: saved.feishuHandledMessageIds,
  };
}

/** A digit-string snowflake that is later than another: longer, or the same length and greater. */
function laterSnowflake(id: string, than: string): boolean {
  return id.length > than.length || (id.length === than.length && id > than);
}

/**
 * Takes the cursors a successor saved after a handoff that failed. A cursor only moves forward: a saved cursor that is
 * behind the one in memory is ignored, so a message the platform already gave is not read again.
 * @internal Exported for testing only.
 */
export function adoptCursors(state: ReplyListenerState, saved: ReplyListenerState): void {
  if (
    saved.telegramLastUpdateId != null &&
    (state.telegramLastUpdateId == null || saved.telegramLastUpdateId > state.telegramLastUpdateId)
  ) {
    state.telegramLastUpdateId = saved.telegramLastUpdateId;
  }
  if (
    saved.discordLastMessageId &&
    (!state.discordLastMessageId || laterSnowflake(saved.discordLastMessageId, state.discordLastMessageId))
  ) {
    state.discordLastMessageId = saved.discordLastMessageId;
  }
  if (
    saved.feishuLastCreateTimeMs != null &&
    (state.feishuLastCreateTimeMs == null || saved.feishuLastCreateTimeMs > state.feishuLastCreateTimeMs)
  ) {
    state.feishuLastCreateTimeMs = saved.feishuLastCreateTimeMs;
    state.feishuLastMessageIds = saved.feishuLastMessageIds;
  }
  // The handled ids are taken whatever the cursors say: a message handled by either listener is not handled again.
  if (saved.feishuHandledMessageIds !== undefined) {
    state.feishuHandledMessageIds = mergeHandledFeishu(state.feishuHandledMessageIds, saved.feishuHandledMessageIds);
  }
}

/** The handled Feishu message ids of two listeners: the saved ones last, and at most HANDLED_FEISHU_MESSAGE_LIMIT of them. */
function mergeHandledFeishu(mine: string[] | undefined, saved: string[]): string[] {
  const savedIds = new Set(saved);
  return [...(mine ?? []).filter((id) => !savedIds.has(id)), ...saved].slice(-HANDLED_FEISHU_MESSAGE_LIMIT);
}

/** A listener process started by launchListener, with the state it was recorded with. */
interface LaunchedListener {
  child: ChildProcess;
  state: ReplyListenerState;
  /** Settles once the start identity is recorded, or the lookup gives none. Never rejects. */
  identityRecorded: Promise<void>;
}

/**
 * Starts a listener from `modulePath` and records it: the PID record with a new generation, and the state the listener
 * continues from. `carried` is the state it takes over, or only its cursors, or null to start from zero. `env` goes to the
 * child alone: nothing taken from it is written to the state, the PID record or the log. `spawnFrom` names the binary and the
 * directory the child starts from. Returns null when the spawn gives no PID. A record that cannot be written stops the child
 * before the error is rethrown, so no second listener runs.
 * @internal Exported for testing only.
 */
export function launchListener(
  modulePath: string,
  env: NodeJS.ProcessEnv,
  carried: Partial<ReplyListenerState> | null,
  version: string | undefined,
  spawnFrom: { command: string; cwd: string } = { command: "node", cwd: process.cwd() },
): LaunchedListener | null {
  const moduleUrl = pathToFileURL(modulePath).href;
  const daemonScript = `
    import(${JSON.stringify(moduleUrl)}).then(({ pollLoop }) => {
      return pollLoop();
    }).catch((err) => { console.error('[reply-listener] Fatal:', err instanceof Error ? err.message : 'unknown error'); process.exit(1); });
  `;
  const child = spawn(spawnFrom.command, ["-e", daemonScript], {
    detached: true,
    stdio: "ignore",
    cwd: spawnFrom.cwd,
    env: childEnv(env),
  });
  child.unref();
  // A spawn that fails (no such binary or directory) reports it after this call, when there is no PID to return.
  child.on("error", (error) => log("Listener spawn failed: " + errorText(error)));

  const pid = child.pid;
  if (!pid) return null;
  const generation = randomUUID();
  const state: ReplyListenerState = {
    messagesInjected: 0,
    errors: 0,
    telegramLastUpdateId: null,
    discordLastMessageId: null,
    ...carried,
    isRunning: true,
    pid,
    startedAt: new Date().toISOString(),
    lastPollAt: null,
    generation,
    processStartIdentity: undefined,
    version,
  };
  try {
    writePidFile({ pid, generation });
    writeDaemonState(state);
  } catch (error) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // The child has already exited.
    }
    throw error;
  }

  const identityRecorded = getProcessStartIdentity(pid)
    .then((processStartIdentity) => {
      if (!processStartIdentity) return;
      const current = readDaemonState();
      const currentPid = readPidRecord();
      if (
        current?.pid !== pid ||
        current.generation !== generation ||
        currentPid?.generation !== generation
      )
        return;
      current.processStartIdentity = processStartIdentity;
      writeDaemonState(current);
      writePidFile({ pid, generation, processStartIdentity });
    })
    .catch(() => {});

  return { child, state, identityRecorded };
}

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
export function startReplyListener(
  _config: ReplyListenerDaemonConfig,
): DaemonResponse {
  if (!handoffEnabled()) return startReplyListenerLocked();
  // A start and a handoff never run at once. A start that finds the lock held does not wait for it: the listener is
  // being replaced, and the handoff starts the one that serves.
  const lock = acquireFileLockSync(START_LOCK_PATH, START_LOCK_OPTIONS);
  if (lock === null) return { success: true, message: "Reply listener is being replaced" };
  try {
    return startReplyListenerLocked();
  } finally {
    releaseFileLockSync(lock);
  }
}

function startReplyListenerLocked(): DaemonResponse {
  // Check if already running (idempotent)
  if (isDaemonRunning()) {
    const state = readDaemonState();
    return {
      success: true,
      message: "Reply listener daemon is already running",
      state: state ?? undefined,
    };
  }

  // Check for tmux or Herdr context. Herdr-backed panes (team multiplexer=herdr
  // or ambient HERDR_PANE_ID) inject through the Herdr agent surface, so either
  // setting unlocks startup even when tmux is absent.
  const ambientHerdrPane = getCurrentHerdrPaneId();
  const herdrBackend = resolveTeamMultiplexer() === "herdr";
  if (!isTmuxAvailable() && !herdrBackend && !ambientHerdrPane) {
    return {
      success: false,
      message: "tmux not available and no Herdr context found - reply injection requires tmux or Herdr",
    };
  }

  ensureStateDir();

  const modulePath = resolveDaemonModulePath(__filename, ['notifications', 'reply-listener.js']);
  try {
    // Cursors start from null unless OMC_REPLY_CARRY_CURSORS is exactly `1` (opt-in), or a replacement failed after it
    // stopped the old listener: then the next start takes over the cursors left on disk. A carried cursor replays the
    // backlog of an older state, so the default keeps the reset.
    const previous = readDaemonState();
    const saved = (process.env.OMC_REPLY_CARRY_CURSORS === "1" || previous?.replacementFailed) ? previous : null;
    const launched = launchListener(
      modulePath,
      createMinimalDaemonEnv(getReplyConfig()?.x !== undefined, getReplyListenerConfig()?.relayOnly === true),
      saved === null ? null : cursorsOf(saved),
      handoffEnabled() ? RUNNING_VERSION : undefined,
    );
    if (launched === null) {
      return { success: false, message: "Failed to start daemon process" };
    }
    const pid = launched.state.pid;
    log(`Reply listener daemon started with PID ${pid}`);
    return {
      success: true,
      message: `Reply listener daemon started with PID ${pid}`,
      state: launched.state,
    };
  } catch (error) {
    return {
      success: false,
      message: "Failed to start daemon",
      error: errorText(error),
    };
  }
}

/**
 * Under the start lock, makes this process the listener when none runs: the saved state keeps its cursors and gets a new
 * generation, and the PID record and the state name this process. Returns the refusal message, or null when claimed.
 * @internal Exported for testing only.
 */
export function claimForegroundListener(): string | null {
  const lock = acquireFileLockSync(START_LOCK_PATH, START_LOCK_OPTIONS);
  if (lock === null) return "Reply listener is being replaced";
  try {
    if (isDaemonRunning() && !recordedListenerReused()) return "Reply listener daemon is already running";
    const state = resumeDaemonState(readDaemonState());
    state.generation = randomUUID();
    const processStartIdentity = getProcessStartIdentitySync(process.pid) ?? undefined;
    state.processStartIdentity = processStartIdentity;
    writePidFile({ pid: process.pid, generation: state.generation, processStartIdentity });
    writeDaemonState(state);
    return null;
  } finally {
    releaseFileLockSync(lock);
  }
}

/**
 * Runs the listener in this process, as a service run or a foreground one. A refusal stops the run with SERVICE_BUSY_EXIT
 * under OMC_SERVICE=1, which the service retries without counting a failure; otherwise the refusal is printed and the code
 * is 1. Resolves 0 when the poll loop ends.
 */
export async function runReplyListenerForeground(): Promise<number> {
  const refusal = claimForegroundListener();
  if (refusal !== null) {
    if (process.env.OMC_SERVICE === "1") return SERVICE_BUSY_EXIT;
    console.error(refusal);
    return 1;
  }
  await pollLoop();
  return 0;
}

/**
 * Takes the start lock, retrying every REPLACE_STEP_MS until `timeoutMs` has passed. Each try is a single non-blocking
 * attempt, so a holder in this process can finish while the caller waits.
 */
async function takeStartLock(timeoutMs: number): Promise<FileLockHandle | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const lock = acquireFileLockSync(START_LOCK_PATH, START_LOCK_OPTIONS);
    if (lock !== null) return lock;
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, REPLACE_STEP_MS));
  }
}

/**
 * The listener a one-time replacement moves away from: the state and the PID record name the same live listener, which has
 * a generation and a start identity and no version, so it runs code from before the version was recorded. Null when there
 * is none.
 */
function listenerFromBeforeVersion(): { state: ReplyListenerState; pid: number; processStartIdentity: string } | null {
  const state = readDaemonState();
  const record = readPidRecord();
  if (
    state === null ||
    record === null ||
    !state.isRunning ||
    state.version !== undefined ||
    !state.generation ||
    !state.processStartIdentity ||
    record.pid !== state.pid ||
    record.generation !== state.generation ||
    record.processStartIdentity !== state.processStartIdentity
  ) {
    return null;
  }
  return { state, pid: record.pid, processStartIdentity: state.processStartIdentity };
}

/** Resolves true once the listener with this PID and start identity has exited, or false when the deadline passes first. */
async function listenerExited(pid: number, processStartIdentity: string, deadlineAt: number): Promise<boolean> {
  for (;;) {
    const liveness = await isProcessIdentityLive(pid, processStartIdentity, deadlineAt);
    if (liveness === "dead" || liveness === "mismatch") return true;
    if (Date.now() >= deadlineAt) return false;
    await new Promise((resolve) => setTimeout(resolve, REPLACE_STEP_MS));
  }
}

/** Settles when `promise` settles or after `ms`, whichever comes first; the timer is cleared either way. */
async function settledWithin(promise: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([promise, new Promise<void>((resolve) => { timer = setTimeout(resolve, ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Starts the successor of a replaced listener with the state it takes over. A start that gives no PID or throws is logged
 * and tried once more with the same state; null when both tries fail.
 */
function launchSuccessor(modulePath: string, carried: ReplyListenerState): LaunchedListener | null {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const launched = launchListener(
        modulePath,
        createMinimalDaemonEnv(getReplyConfig()?.x !== undefined, getReplyListenerConfig()?.relayOnly === true),
        carried,
        RUNNING_VERSION,
        { command: process.execPath, cwd: existingCwd() },
      );
      if (launched !== null) return launched;
      log(`Successor start ${attempt} of 2 gave no PID`);
    } catch (error) {
      log(`Successor start ${attempt} of 2 failed: ${errorText(error)}`);
    }
  }
  return null;
}

/** Writes the stopped state with its cursors and the mark that the next start takes them over, and removes the PID record. */
function keepStoppedState(carried: ReplyListenerState): void {
  try {
    writeDaemonState({ ...carried, isRunning: false, pid: null, replacementFailed: true, streamBlockTargets: [] });
    removePidFile();
  } catch (error) {
    log(`Could not record the failed replacement: ${errorText(error)}`);
  }
}

/**
 * One-time move of a listener from before the version was recorded (its state has no version). Session start runs it in
 * a detached process and does not wait for it. The start lock is held throughout, so a start or a second replacement
 * waits; a listener that has a version by then is left alone. Only the listener with the recorded PID and start identity
 * is stopped, and it must exit within REPLACE_EXIT_MS, otherwise no new listener starts. Its code does not report that
 * it is idle, so it is stopped without waiting for its chats: the chat turns it is running or has queued (persona and Lark)
 * are interrupted and not resumed, and text it accepted in the last 1.5 seconds of its debounce may be lost. The new
 * listener starts from the whole state the old one left on disk. A successor that does not start is tried once more; if
 * that fails too, the stopped state keeps the cursors and the next start takes them over.
 * @internal Exported for session start.
 */
export async function replaceUnversionedListener(): Promise<DaemonResponse> {
  const lock = await takeStartLock(REPLACE_LOCK_WAIT_MS);
  if (lock === null) return { success: false, message: "Reply listener start lock is held" };
  try {
    const old = listenerFromBeforeVersion();
    if (old === null) return { success: true, message: "Reply listener needs no replacement" };
    const deadlineAt = Date.now() + REPLACE_EXIT_MS;
    const termination = await terminateOwnedProcessTree({
      pid: old.pid,
      expectedStartIdentity: old.processStartIdentity,
      deadlineAt: new Date(deadlineAt).toISOString(),
    });
    // An identity mismatch means the old listener is gone already: its PID now belongs to another process, which is not signalled.
    const stopped = termination === "terminated" || termination === "already-dead" || termination === "identity-mismatch";
    // The termination signal does not wait for the exit, and the old listener writes its state while it exits: the state is
    // read again only once it is gone.
    if (!stopped || !(await listenerExited(old.pid, old.processStartIdentity, deadlineAt))) {
      log(`Reply listener PID ${old.pid} from before this version was not stopped (${termination}); not replaced`);
      return { success: false, message: `Reply listener PID ${old.pid} was not stopped (${termination})` };
    }
    const carried = readDaemonState() ?? old.state;
    ensureStateDir();
    const modulePath = resolveDaemonModulePath(__filename, ["notifications", "reply-listener.js"]);
    const launched = launchSuccessor(modulePath, carried);
    if (launched === null) {
      log(`Reply listener PID ${old.pid} was stopped and no successor started; the next start takes over its cursors`);
      keepStoppedState(carried);
      return { success: false, message: "Failed to start daemon process" };
    }
    await settledWithin(launched.identityRecorded, REPLACE_IDENTITY_WAIT_MS);
    const pid = launched.state.pid;
    log(`Replaced the reply listener from before this version: PID ${old.pid} -> ${pid}`);
    return { success: true, message: `Reply listener replaced (PID ${old.pid} -> ${pid})`, state: launched.state };
  } catch (error) {
    return { success: false, message: "Failed to replace daemon", error: errorText(error) };
  } finally {
    releaseFileLockSync(lock);
  }
}

/** Stop only the exact live listener generation; never signal a reused PID. */
export async function stopReplyListener(): Promise<DaemonResponse> {
  const record = readPidRecord();
  if (!record)
    return { success: true, message: "Reply listener daemon is not running" };

  if (!isProcessAlive(record.pid)) {
    removePidFile();
    return {
      success: true,
      message:
        "Reply listener daemon was not running (cleaned up stale PID file)",
    };
  }

  const state = readDaemonState();
  if (
    !record.generation ||
    !record.processStartIdentity ||
    state?.pid !== record.pid ||
    state.generation !== record.generation ||
    state.processStartIdentity !== record.processStartIdentity
  ) {
    return {
      success: false,
      message: "Refusing to stop listener without an exact live identity",
    };
  }

  // Revalidate under the registry lock. It is held through termination so a
  // concurrent registration cannot be accepted for a listener we are stopping.
  const emptyRegistryLock = lockRegistryIfEmpty();
  if (emptyRegistryLock === "active") {
    return {
      success: true,
      message: "Reply listener retained for active sessions",
      state,
    };
  }
  if (emptyRegistryLock === null) {
    return {
      success: false,
      message: "Could not durably verify an empty reply registry",
    };
  }

  try {
    const deadlineAt = Date.now() + 500;
    const liveness = await isProcessIdentityLive(
      record.pid,
      record.processStartIdentity,
      deadlineAt,
    );
    if (liveness !== "live") {
      return {
        success: liveness === "dead",
        message:
          liveness === "dead"
            ? "Reply listener was not running"
            : "Refusing to stop listener after identity revalidation failed",
      };
    }

    const termination = await terminateOwnedProcessTree({
      pid: record.pid,
      expectedStartIdentity: record.processStartIdentity,
      deadlineAt: new Date(deadlineAt).toISOString(),
    });
    if (termination !== "terminated" && termination !== "already-dead") {
      return {
        success: false,
        message:
          "Refusing to stop listener after termination identity revalidation failed",
      };
    }
    removePidFile();
    state.isRunning = false;
    state.pid = null;
    state.streamBlockTargets = [];
    writeDaemonState(state);
    log(`Reply listener daemon stopped (PID ${record.pid})`);
    return {
      success: true,
      message: `Reply listener daemon stopped (PID ${record.pid})`,
      state,
    };
  } catch (error) {
    return {
      success: false,
      message: "Failed to stop daemon",
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    emptyRegistryLock();
  }
}

/**
 * Get daemon status
 */
export function getReplyListenerStatus(): DaemonResponse {
  const state = readDaemonState();
  const running = isDaemonRunning();

  if (!running && !state) {
    return {
      success: true,
      message: "Reply listener daemon has never been started",
    };
  }

  if (!running && state) {
    return {
      success: true,
      message: "Reply listener daemon is not running",
      state: { ...state, isRunning: false, pid: null },
    };
  }

  return {
    success: true,
    message: "Reply listener daemon is running",
    state: state ?? undefined,
  };
}

// ============================================================================
// Slack WebSocket Message Validation Gate
// ============================================================================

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
export async function processSlackSocketMessage(
  rawMessage: string,
  connectionState: SlackConnectionStateTracker,
  paneId: string | null,
  config: ReplyListenerDaemonConfig,
  state: ReplyListenerState,
  rateLimiter: RateLimiter,
  signature?: string,
  timestamp?: string,
): Promise<{ injected: boolean; validation: SlackValidationResult }> {
  // 1. Validate the Slack message
  const validation = validateSlackMessage(
    rawMessage,
    connectionState,
    config.slackSigningSecret,
    signature,
    timestamp,
  );

  if (!validation.valid) {
    log(`REJECTED Slack message: ${validation.reason}`);
    state.errors++;
    return { injected: false, validation };
  }

  // 2. Must have a target pane
  if (!paneId) {
    log("REJECTED Slack message: no target pane ID");
    state.errors++;
    return {
      injected: false,
      validation: { valid: false, reason: "No target pane ID" },
    };
  }

  // 3. Extract text and sender from the validated message
  let text: string;
  let sender: string | undefined;
  try {
    const parsed = JSON.parse(rawMessage);
    const payload = parsed.payload;
    text = payload?.event?.text || payload?.text || "";
    sender = payload?.event?.user;
  } catch {
    log(
      "REJECTED Slack message: failed to extract text from validated message",
    );
    state.errors++;
    return {
      injected: false,
      validation: { valid: false, reason: "Failed to extract message text" },
    };
  }

  // Authorization: fail-closed, the same rule as the Slack callback in pollLoop
  if (
    !config.authorizedSlackUserIds ||
    config.authorizedSlackUserIds.length === 0
  ) {
    log(
      "WARN: No authorized Slack user IDs configured, rejecting all messages (fail-closed)",
    );
    state.errors++;
    return {
      injected: false,
      validation: { valid: false, reason: "No authorized Slack user IDs" },
    };
  }
  if (!sender || !config.authorizedSlackUserIds.includes(sender)) {
    log(`REJECTED Slack message from unauthorized user ${sender ?? "unknown"}`);
    state.errors++;
    return {
      injected: false,
      validation: { valid: false, reason: "Unauthorized Slack user" },
    };
  }

  // 4. Rate limiting, after authorization so a rejected sender does not use up a token
  if (!rateLimiter.canProceed()) {
    log("WARN: Rate limit exceeded, dropping Slack message");
    state.errors++;
    return {
      injected: false,
      validation: { valid: false, reason: "Rate limit exceeded" },
    };
  }

  if (!text) {
    log("REJECTED Slack message: empty message text");
    return {
      injected: false,
      validation: { valid: false, reason: "Empty message text" },
    };
  }

  // 5. Inject reply (applies sanitization + pane verification)
  const success = await injectReply(paneId, composeInboundText(text, []), "slack", config);
  if (success) {
    state.messagesInjected++;
  } else {
    state.errors++;
  }

  return { injected: success, validation };
}

// Re-export for Slack integration
export { SlackConnectionStateTracker } from "./slack-socket.js";
export type { SlackValidationResult } from "./slack-socket.js";

// Export RateLimiter for external use (e.g., Slack Socket Mode handler)
export { RateLimiter };

// Export pollLoop for use by the daemon subprocess
export { pollLoop };
