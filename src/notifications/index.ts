/**
 * Notification System - Public API
 *
 * Multi-platform lifecycle notifications for oh-my-claudecode.
 * Sends notifications to Discord, Telegram, Slack, and generic webhooks
 * on session lifecycle events.
 *
 * Usage:
 *   import { notify } from '../notifications/index.js';
 *   await notify('session-start', { sessionId, projectPath, ... });
 */

export type {
  NotificationEvent,
  NotificationPlatform,
  NotificationConfig,
  NotificationProfilesConfig,
  NotificationPayload,
  NotificationResult,
  DispatchResult,
  DiscordNotificationConfig,
  DiscordBotNotificationConfig,
  TelegramNotificationConfig,
  SlackNotificationConfig,
  SlackBotNotificationConfig,
  WebhookNotificationConfig,
  EventNotificationConfig,
} from "./types.js";
export type {
  HookNotificationConfig,
  HookEventConfig,
  PlatformTemplateOverride,
  TemplateVariable,
} from "./hook-config-types.js";

export type { TelegramDocumentInput } from "./dispatcher.js";
export {
  dispatchNotifications,
  sendDiscord,
  sendDiscordBot,
  sendTelegram,
  sendTelegramDocument,
  sendSlack,
  sendSlackBot,
  sendWebhook,
} from "./dispatcher.js";
export {
  formatNotification,
  formatSessionStart,
  formatSessionEnd,
  formatSessionIdle,
  formatAskUserQuestion,
  formatAgentCall,
  parseTmuxTail,
} from "./formatter.js";
export {
  getCurrentTmuxSession,
  getCurrentTmuxPaneId,
  getCurrentHerdrPaneId,
  getTeamTmuxSessions,
  getTeamHerdrWorkspaces,
  formatTmuxInfo,
} from "./tmux.js";
export {
  getNotificationConfig,
  isEventEnabled,
  getEnabledPlatforms,
  getVerbosity,
  getTmuxTailLines,
  isEventAllowedByVerbosity,
  shouldIncludeTmuxTail,
} from "./config.js";
export {
  getHookConfig,
  resolveEventTemplate,
  resetHookConfigCache,
  mergeHookConfigIntoNotificationConfig,
} from "./hook-config.js";
export {
  interpolateTemplate,
  validateTemplate,
  computeTemplateVariables,
} from "./template-engine.js";
export {
  verifySlackSignature,
  isTimestampValid,
  validateSlackEnvelope,
  validateSlackMessage,
  SlackConnectionStateTracker,
} from "./slack-socket.js";
export type {
  SlackConnectionState,
  SlackValidationResult,
  SlackSocketEnvelope,
} from "./slack-socket.js";
export { redactTokens } from "./redact.js";
export { reescalateStale } from "./escalation.js";

import { getClaudeConfigDir } from "../utils/config-dir.js";

/**
 * Session-start notice for switches that wait for a decision. The dependency-free helper under scripts/lib is loaded
 * only when OMC_WHATS_NEW_NOTICE=1, so importing notifications never touches zod or the whats-new feature graph and
 * enabling the switch works in plugin installs without node_modules.
 */
export async function whatsNewNotice(): Promise<string> {
  if (process.env.OMC_WHATS_NEW_NOTICE !== "1") return "";
  const { whatsNewNotice: readNotice } = await import("../../scripts/lib/whats-new-notice.mjs");
  return readNotice(getClaudeConfigDir(), process.env);
}

import type {
  NotificationConfig,
  NotificationEvent,
  NotificationPlatform,
  NotificationPayload,
  NotificationResult,
  DispatchResult,
  TelegramNotificationConfig,
} from "./types.js";
import type { ChatPlatformConfig } from "./chat-delivery.js";
import type { SessionMapping } from "./session-registry.js";
import {
  getNotificationConfig,
  isEventEnabled,
  getEnabledPlatforms,
  getVerbosity,
  getTmuxTailLines,
  isEventAllowedByVerbosity,
  isEventWatchEvent,
  isCompactionEventSwitchedOn,
  shouldIncludeTmuxTail,
} from "./config.js";
import { formatNotification } from "./formatter.js";
import { dispatchNotifications, getEffectivePlatformConfig } from "./dispatcher.js";
import { getCurrentTmuxSession } from "./tmux.js";
import { getHookConfig, resolveEventTemplate } from "./hook-config.js";
import { interpolateTemplate } from "./template-engine.js";
import { redactReplyTokens, redactTokens } from "./redact.js";
import { appendRecord, compactLedger, isLedgerRecorded, prepareLedgerRecord } from "./ledger.js";
import { basename, join } from "path";
import { getOmcRoot } from "../lib/worktree-paths.js";
import { getGlobalOmcStateRoot } from "../utils/paths.js";
import { appendFileSync, mkdirSync } from "fs";
import {
  presenceGateEnabled,
  presenceProfileForState,
  presenceProfilesConfigured,
  presenceSkipEvents,
  readPresence,
  type PresenceReading,
} from "../lib/presence.js";
import { isOffRecordEgress } from "../../scripts/lib/off-record-gate.mjs";
import { isAdapterActivated, platformAdapter, platformAdapters } from "./platforms/registry.js";
import { replyMappingOf } from "./reply-mapping.js";
import { deliverySessionIds, outboxEnabled } from "./outbox.js";
import type { OpenMessage } from "./open-alerts.js";

import { replyMessageIds } from "./dispatcher.js";

/**
 * Registers every message id of each dispatch result for reply correlation. A split message has one id per part, so a
 * reply to any part, not only the last, reaches the session that sent it.
 */
export async function registerDispatchReplies(
  payload: NotificationPayload,
  results: ReadonlyArray<Parameters<typeof replyMessageIds>[0]>,
): Promise<void> {
  for (const r of results) {
    if (r.platform === "discord-bot" || r.platform === "telegram" || r.platform === "slack-bot" || r.platform === "feishu" || platformAdapter(r.platform) !== undefined) {
      for (const messageId of replyMessageIds(r)) {
        await registerReplyMessage(payload, r.platform, messageId, r.threadId);
      }
    }
  }
}

/** Records a message this notification sent, so a reply to that message reaches the session that sent it. */
async function registerReplyMessage(
  payload: NotificationPayload,
  platform: SessionMapping["platform"],
  messageId: string,
  threadId?: string,
): Promise<void> {
  const mapping = replyMappingOf(payload);
  if (mapping === undefined) return;
  const { registerMessage } = await import("./session-registry.js");
  registerMessage({ ...mapping, platform, messageId, threadId, createdAt: new Date().toISOString() });
}

/** Whether a voice note is due: the last incoming voice message reached this session within the reply window. */
async function voiceReplyDue(sessionId: string): Promise<boolean> {
  const { getVoiceOrigin } = await import("./reply-listener.js");
  const { voiceReplyWindowOpen } = await import("./telegram-voice.js");
  return voiceReplyWindowOpen(getVoiceOrigin(), sessionId);
}

/**
 * Sends the reply as a Telegram voice note to the chat of the event's Telegram config, when the last incoming voice
 * message reached this session within the reply window. Nothing is sent otherwise. Failures (ffmpeg missing included)
 * are logged to the reply-listener log, never thrown. Returns the send result, or null when nothing was sent.
 */
async function replyByVoice(
  telegram: TelegramNotificationConfig,
  text: string,
  sessionId: string,
  replyTo: string | undefined,
): Promise<NotificationResult | null> {
  try {
    if (!(await voiceReplyDue(sessionId))) return null;
    const { sendVoiceReply } = await import("./telegram-voice.js");
    const result = await sendVoiceReply(telegram, text, replyTo);
    if (!result.success) await reportVoiceFailure(result.error ?? "unknown error");
    return result;
  } catch (error) {
    await reportVoiceFailure(error instanceof Error ? error.message : String(error));
    return null;
  }
}

/**
 * Prints a voice reply failure and writes it to the reply-listener log. The Stop-hook child runs detached with its
 * stdio ignored, so the console line alone is lost there.
 */
async function reportVoiceFailure(error: string): Promise<void> {
  const line = `[notifications] voice reply not sent: ${redactTokens(error)}`;
  console.error(line);
  try {
    const { logReplyListener } = await import("./reply-listener.js");
    logReplyListener(line);
  } catch {
    // The console line above is the fallback.
  }
}

// session-idle is sent by a detached process whose stdio is ignored, so a skipped notification is written to the OMC state
// directory: a console line would be lost there.
function logPresenceSkip(message: string): void {
  try {
    const dir = getGlobalOmcStateRoot();
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, "presence-gate.log"), `${new Date().toISOString()} [notifications] ${message}\n`);
  } catch {
    // The log is diagnostics only: a failed write must not change the notification outcome.
  }
}

// Cuts text to at most length UTF-16 units. A cut between the two halves of a surrogate pair would leave a lone
// surrogate, so the cut moves one unit back in that case.
function cutReply(text: string, length: number): string {
  if (text.length <= length) return text;
  const last = text.charCodeAt(length - 1);
  return last >= 0xd800 && last <= 0xdbff ? text.slice(0, length - 1) : text.slice(0, length);
}

/**
 * The chat platforms the chat queue sends to. Kept here, not imported from chat-outbox.ts, which loads only when the queue is on.
 * It must list the same platforms as PLATFORMS in chat-outbox.ts.
 */
const CHAT_QUEUE_PLATFORMS: ReadonlySet<string> = new Set(["telegram", "discord", "discord-bot", "slack", "slack-bot"]);

/** The chat platforms the channel stream writes text blocks to. */
const STREAM_CHAT_PLATFORMS = ["telegram", "discord-bot", "slack-bot"] as const;

/**
 * The chats a failed turn's alert leaves out, because the channel stream already writes that turn's text to them. Three
 * things must hold: the failed session streams (without its own OMC_CHANNEL_STREAM flag its hook writes nothing for the
 * stream), the running daemon writes to the chat, and the chat is the platform's configured target. An unreadable daemon
 * state leaves every chat in. Loaded only for turn-failed.
 */
async function streamCoveredPlatforms(
  config: NotificationConfig,
  platforms: ReadonlySet<NotificationPlatform>,
): Promise<NotificationPlatform[]> {
  const { parseChannelStreamFlags } = await import("./channel-stream.js");
  if (parseChannelStreamFlags(process.env.OMC_CHANNEL_STREAM).size === 0) return [];
  let targets: Set<string>;
  try {
    const { activeStreamBlockTargets } = await import("./reply-listener.js");
    targets = new Set(activeStreamBlockTargets());
  } catch {
    return [];
  }
  if (targets.size === 0) return [];
  const { chatTarget } = await import("./chat-delivery.js");
  const covered: NotificationPlatform[] = [];
  for (const platform of STREAM_CHAT_PLATFORMS) {
    if (!platforms.has(platform)) continue;
    const block = getEffectivePlatformConfig<ChatPlatformConfig>(platform, config, "turn-failed");
    const target = block === undefined ? undefined : chatTarget(platform, block);
    if (target !== undefined && targets.has(`${platform}|${target}`)) covered.push(platform);
  }
  return covered;
}

/**
 * Whether a result was accepted for delivery and its message is repeated by the chat queue without a new call: a chat
 * message the queue took, whose key was not refused and whose chat holds no entry refused with its key. A webhook or relay
 * message is queued too, but its queue waits for the next notification or `omc relay flush`; a refused key, or a chat held
 * by one, waits for a new key. A part the chat refused for good is dropped and the queue repeats only the parts after it, so
 * the message is not repeated whole and does not count.
 */
export function willRetryByItself(result: NotificationResult): boolean {
  return (
    result.queued === true &&
    CHAT_QUEUE_PLATFORMS.has(result.platform) &&
    result.retry?.refusedKey !== true &&
    result.refusal === undefined
  );
}

/**
 * The subject an open question is recorded under when the caller names none: an ask-user-question's session, or an approval's gate.
 */
function defaultAlertSubject(event: NotificationEvent, payload: NotificationPayload): string | undefined {
  if (event === "ask-user-question") return `ask:${payload.sessionId}`;
  if (payload.approval !== undefined) return `approval:${payload.approval.runId}:${payload.approval.activationId}`;
  return undefined;
}

// Lifecycle events a team worker stays quiet on when its leader sets OMC_TEAM_WORKER_NOTIFY=0. Questions and approval requests are never in this set.
const TEAM_WORKER_QUIET_EVENTS: ReadonlySet<NotificationEvent> = new Set([
  "session-start",
  "session-idle",
  "session-stop",
  "session-end",
]);

/**
 * Whether this process is a team worker that must not send the event. Only an explicit OMC_TEAM_WORKER_NOTIFY=0 silences it;
 * without the switch a worker sends as before.
 */
export function teamWorkerQuiet(event: NotificationEvent): boolean {
  if (process.env.OMC_TEAM_WORKER_NOTIFY !== "0") return false;
  if (!process.env.OMC_TEAM_WORKER && !process.env.OMX_TEAM_WORKER) return false;
  return TEAM_WORKER_QUIET_EVENTS.has(event);
}

/**
 * High-level notification function.
 *
 * Reads config, checks if the event is enabled, formats the message,
 * and dispatches to all configured platforms. Non-blocking, swallows errors.
 *
 * @param event - The notification event type
 * @param data - Partial payload data (message will be auto-formatted if not provided)
 * @returns DispatchResult or null if notifications are not configured/enabled
 */
export async function notify(
  event: NotificationEvent,
  data: Partial<NotificationPayload> & {
    sessionId: string;
    profileName?: string;
    /** Send only to these platforms (an empty list sends nothing); omitted sends to every configured platform. */
    platforms?: NotificationPlatform[];
    /** Presence reading the caller already took; notify() uses it instead of reading the source again. */
    presence?: PresenceReading;
    /** Set by a caller whose turn text reaches the chats later: a turn-failed alert then keeps every chat, even one the stream writes to. */
    streamDeferred?: true;
  },
): Promise<DispatchResult | null> {
  // OMC_NOTIFY=0 suppresses all CCNotifier events (set by `omc --notify false`)
  if (process.env.OMC_NOTIFY === '0') {
    return null;
  }

  if (teamWorkerQuiet(event)) {
    return null;
  }

  try {
    // An off-record session sends nothing (OMC_OFF_RECORD=1 and the session is switched off). A graph run names its run,
    // not its session, so the Claude Code session this process runs in is checked as well.
    if (isOffRecordEgress({ sessionId: data.sessionId }) || isOffRecordEgress({ sessionId: process.env.CLAUDE_CODE_SESSION_ID })) {
      return null;
    }

    // Event ledger (OMC_EVENT_LEDGER=1). Invalid input throws before anything is sent. An event whose
    // record is already in the day segment was delivered earlier and is not sent again. The record is
    // written after the dispatcher accepts the notification, so a failed attempt is retried. The check
    // and the append are not one atomic step: suppression covers sequential retries only, and two
    // concurrent calls with the same key can both send. Dedupe keys come from the caller's eventId or
    // timestamp; an event without either gets a fresh key per call and is never suppressed.
    const ledgerRecord = process.env.OMC_EVENT_LEDGER === '1' ? prepareLedgerRecord(event, data) : null;
    if (ledgerRecord !== null) {
      try {
        compactLedger(); // at most once an hour; best-effort
      } catch {
        // compaction failure must not block the notification
      }
      if (isLedgerRecorded(ledgerRecord)) {
        // Delivered earlier: report success without sending again, so a retry is not taken for a failure.
        return { event, results: [], anySuccess: true };
      }
    }

    // Presence is read at most once per call, and only when a switch needs it; a reading the caller passed is used as it is.
    let presenceReading: Promise<PresenceReading> | undefined = data.presence ? Promise.resolve(data.presence) : undefined;
    // A hook-less notification has no shared budget: each source keeps its own timeout (PowerShell 5 s).
    const currentPresence = (): Promise<PresenceReading> => (presenceReading ??= readPresence({ budgetMs: Number.POSITIVE_INFINITY }));

    let profileName = data.profileName;
    if (!profileName && !process.env.OMC_NOTIFY_PROFILE && presenceProfilesConfigured()) {
      profileName = presenceProfileForState((await currentPresence()).state);
    }

    const config = getNotificationConfig(profileName);
    if (!config || !isEventEnabled(config, event)) {
      return null;
    }
    // agent-stuck, session-stop and turn-failed are sent only when their entry is explicitly enabled in the profile selected above (a missing entry is not enough).
    if ((event === "agent-stuck" || event === "session-stop" || event === "turn-failed") && config.events?.[event]?.enabled !== true) {
      return null;
    }

    // Verbosity filter (second gate after isEventEnabled).  An explicitly
    // enabled ask-user-question event is user intent to surface an interactive
    // block, so do not let the default "session" verbosity silently drop it.
    const verbosity = getVerbosity(config);
    const isExplicitAskUserQuestionEvent =
      event === "ask-user-question" &&
      config.events?.["ask-user-question"]?.enabled === true;
    // Compaction notices are off by default; their switch (OMC_NOTIFY_COMPACTION=1 or an explicit event
    // enable) is user intent, like ask-user-question, and no verbosity level turns them on.
    const isSwitchedCompactEvent = isCompactionEventSwitchedOn(config, event);
    if (
      !isExplicitAskUserQuestionEvent &&
      !isSwitchedCompactEvent &&
      !isEventAllowedByVerbosity(verbosity, event)
    ) {
      return null;
    }

    // Presence gate: while the user is at the terminal, skip the listed events.
    if (presenceGateEnabled() && presenceSkipEvents().has(event)) {
      const reading = await currentPresence();
      if (reading.state === "active") {
        logPresenceSkip(`skipped ${event}: user active (source ${reading.source}, idle ${reading.idleSeconds}s)`);
        return null;
      }
    }

    // Get tmux pane ID
    const { getCurrentTmuxPaneId } = await import("./tmux.js");

    // Opt-in (OMC_NOTIFY_LAST_REPLY=1): the last reply is sent only at a verbosity that shows the pane tail; it then
    // replaces the tail. Off, the payload and the message are the same as without the switch.
    // Redact before cutting: redactedPrefix masks key shapes only with OMC_REDACT_KEY_SHAPES=1, but the token
    // rules must always apply to text that leaves the machine.
    const lastAssistantMessage =
      process.env.OMC_NOTIFY_LAST_REPLY === "1" && shouldIncludeTmuxTail(verbosity) && data.lastAssistantMessage
        ? cutReply(redactReplyTokens(data.lastAssistantMessage.trim()), 1500) || undefined
        : undefined;

    // Build the full payload
    const payload: NotificationPayload = {
      event,
      sessionId: data.sessionId,
      message: "", // Will be formatted below
      timestamp: data.timestamp || new Date().toISOString(),
      // Event-watch events have no pane of their own: never take the pane of the process that sends them.
      tmuxSession: data.tmuxSession ?? (isEventWatchEvent(event) ? undefined : getCurrentTmuxSession()) ?? undefined,
      tmuxPaneId: data.tmuxPaneId ?? (isEventWatchEvent(event) ? undefined : getCurrentTmuxPaneId()) ?? undefined,
      projectPath: data.projectPath,
      projectName:
        data.projectName ||
        (data.projectPath ? basename(data.projectPath) : undefined),
      modesUsed: data.modesUsed,
      contextSummary: data.contextSummary,
      lastAssistantMessage,
      durationMs: data.durationMs,
      agentsSpawned: data.agentsSpawned,
      agentsCompleted: data.agentsCompleted,
      reason: data.reason,
      activeMode: data.activeMode,
      iteration: data.iteration,
      maxIterations: data.maxIterations,
      question: data.question,
      askUserQuestionPrompts: data.askUserQuestionPrompts,
      incompleteTasks: data.incompleteTasks,
      agentName: data.agentName,
      agentType: data.agentType,
      // The detail is text written by the agent and leaves the machine: redact it like the other texts.
      stuckReport: data.stuckReport
        ? { category: data.stuckReport.category, detail: redactTokens(data.stuckReport.detail) }
        : undefined,
      replyChannel: data.replyChannel ?? process.env.OPENCLAW_REPLY_CHANNEL ?? undefined,
      replyTarget: data.replyTarget ?? process.env.OPENCLAW_REPLY_TARGET ?? undefined,
      replyThread: data.replyThread ?? process.env.OPENCLAW_REPLY_THREAD ?? undefined,
      approval: data.approval,
      compactTrigger: data.compactTrigger,
      cronOutput: data.cronOutput,
      subject: data.subject,
    };

    // Capture tmux tail for events that benefit from it
    if (
      shouldIncludeTmuxTail(verbosity) &&
      payload.tmuxPaneId &&
      !payload.lastAssistantMessage &&
      (event === "session-idle" || event === "session-end")
    ) {
      try {
        const { isHerdrPaneId } = await import(
          "../team/tmux-session.js"
        );
        const tailLines = getTmuxTailLines(config);
        let rawTail: string | undefined;

        if (isHerdrPaneId(payload.tmuxPaneId)) {
          // Route Herdr pane capture through the Herdr backend
          const { captureHerdrWorkerPane } = await import(
            "../team/herdr-session.js"
          );
          try {
            rawTail = await captureHerdrWorkerPane(payload.tmuxPaneId, tailLines);
          } catch {
            // Herdr capture failed; continue without tail
          }
        } else {
          // tmux pane capture
          const { capturePaneContent } = await import(
            "../features/rate-limit-wait/tmux-detector.js"
          );
          const { getNewPaneTail } = await import(
            "../features/rate-limit-wait/pane-fresh-capture.js"
          );
          rawTail = payload.projectPath
            ? getNewPaneTail(payload.tmuxPaneId, join(getOmcRoot(payload.projectPath), "state"), tailLines)
            : capturePaneContent(payload.tmuxPaneId, tailLines);
        }

        if (rawTail) {
          payload.tmuxTail = rawTail;
          payload.maxTailLines = tailLines;
        }
      } catch {
        // Non-blocking: pane capture is best-effort
      }
    }

    // Format the message (default for all platforms)
    const defaultMessage = data.message || formatNotification(payload);
    payload.message = defaultMessage;

    // Per-platform template resolution (only when hook config has overrides)
    let platformMessages: Map<NotificationPlatform, string> | undefined;
    if (!data.message) {
      const hookConfig = getHookConfig();
      if (hookConfig?.enabled) {
        const platforms: NotificationPlatform[] = [
          "discord", "discord-bot", "telegram", "slack", "slack-bot", "feishu", "webhook",
          ...platformAdapters().filter((adapter) => isAdapterActivated(adapter.id)).map((adapter) => adapter.id),
        ];
        const map = new Map<NotificationPlatform, string>();
        for (const platform of platforms) {
          const template = resolveEventTemplate(hookConfig, event, platform);
          if (template) {
            const resolved = interpolateTemplate(template, payload);
            if (resolved !== defaultMessage) {
              map.set(platform, resolved);
            }
          }
        }
        if (map.size > 0) {
          platformMessages = map;
        }
      }
    }

    // Dispatch to the enabled platforms whose OMC_* switch is set for this session,
    // narrowed to data.platforms when the caller names them (an empty list sends nothing)
    const enabledPlatforms = getEnabledPlatforms(config, event);
    const activePlatforms = new Set(
      data.platforms === undefined
        ? enabledPlatforms
        : enabledPlatforms.filter((platform) => data.platforms!.includes(platform)),
    );
    if (event === "turn-failed" && data.streamDeferred !== true) {
      for (const platform of await streamCoveredPlatforms(config, activePlatforms)) activePlatforms.delete(platform);
    }
    // With the chat queue on (OMC_NOTIFY_OUTBOX=1), a session-end message for a chat goes to the queue at once: the hook
    // does not wait for the network, and the queue's worker sends it. A platform the queue did not take is sent directly.
    const chatQueue = outboxEnabled() ? await import("./chat-outbox.js") : undefined;
    // With the chat queue on, a question is recorded under its subject before it is sent, so an answer can edit its chat
    // messages (open-alerts.ts). A record that cannot be written does not stop the notification: it goes out unrecorded.
    const openAlerts = chatQueue !== undefined ? await import("./open-alerts.js") : undefined;
    const alertSubject = payload.subject ?? defaultAlertSubject(event, payload);
    let alert: { subject: string; id: string } | undefined;
    // Messages of the questions this notification closes: the one it replaces, and its own when it is settled while sent. They
    // are noted after the reply register holds this notification's messages (below).
    const closedAfterReply: OpenMessage[] = [];
    if (openAlerts !== undefined && alertSubject !== undefined) {
      try {
        const opened = openAlerts.openAlert(alertSubject, deliverySessionIds(payload.sessionId));
        alert = { subject: alertSubject, id: opened.id };
        closedAfterReply.push(...opened.previous);
      } catch {
        // Not recorded: the notification is sent all the same.
      }
    }
    const queuedNow = chatQueue !== undefined && event === "session-end"
      ? chatQueue.queueChatNow(config, event, payload, platformMessages, activePlatforms, alert)
      : [];
    for (const queued of queuedNow) activePlatforms.delete(queued.platform);
    // The worker starts before the direct sends: a slow webhook must not end the session before the queue's process starts.
    if (chatQueue !== undefined && queuedNow.length > 0) chatQueue.ensureChatWorker();
    const dispatched = await dispatchNotifications(
      config, event, payload, platformMessages, activePlatforms,
    );
    const result: DispatchResult = {
      ...dispatched,
      results: [...dispatched.results, ...queuedNow],
      anySuccess: dispatched.anySuccess || queuedNow.length > 0,
    };
    if (chatQueue !== undefined) {
      // A failed chat send that may be repeated is queued. The worker is started again here, also when nothing failed, so
      // entries left by an earlier run go out. A queued message counts as accepted, so no other path sends it again.
      chatQueue.queueFailedChats(config, event, payload, platformMessages, result.results, alert);
      if (result.results.some((r) => r.queued)) result.anySuccess = true;
      chatQueue.ensureChatWorker();
    }
    if (chatQueue !== undefined && openAlerts !== undefined && alert !== undefined) {
      // The chat messages sent now are recorded under the question. A question settled while they were on their way is noted
      // closed with the messages it replaced.
      const messages = chatQueue.openMessagesOf(config, event, payload, platformMessages, result.results);
      let stillOpen = true;
      try {
        stillOpen = openAlerts.addAlertMessages(alert.subject, alert.id, messages);
      } catch {
        // Not recorded: the messages stay as they were sent.
      }
      if (!stillOpen) closedAfterReply.push(...messages);
    }

    if (ledgerRecord !== null && result.anySuccess) {
      // The notification is delivered; a record that cannot be written does not undo that.
      await appendRecord(ledgerRecord).catch(() => undefined);
    }

    // NEW: Register message IDs for reply correlation. A cron output and an event-watch event take no reply, so
    // they never register a pane: a chat reply to them would otherwise be typed into that shell.
    // A series that failed after some parts went out still registers those parts, so a reply to them reaches the session.
    if (replyMappingOf(payload) !== undefined && result.results.some((r) => replyMessageIds(r).length > 0)) {
      try {
        await registerDispatchReplies(payload, result.results);
      } catch {
        // Non-fatal: reply correlation is best-effort
      }
    }
    if (openAlerts !== undefined && closedAfterReply.length > 0) {
      // After the reply register: a reply to the new question finds its session before the closed notes are edited.
      await openAlerts.noteSettled(closedAfterReply, "closed");
    }

    // Voice note after the text message: only for a session-idle reply with the switch on. It goes to the chat and bot of
    // this event's Telegram config, and only when that config is enabled and its text send was attempted.
    if (event === "session-idle" && process.env.OMC_VOICE_TELEGRAM_REPLY === "1" && payload.lastAssistantMessage) {
      const telegram = getEffectivePlatformConfig<TelegramNotificationConfig>("telegram", config, event);
      const telegramText = result.results.find((r) => r.platform === "telegram");
      if (telegram?.enabled && telegramText && telegramText.error !== "Not configured") {
        if (telegramText.error === "Dispatch timeout" || telegramText.error === "Request timeout") {
          // The text may still be on its way and its message id is unknown, so no voice note can reply to it.
          if (await voiceReplyDue(payload.sessionId)) {
            await reportVoiceFailure(`${telegramText.error}: no Telegram message id, so no voice note was sent`);
          }
        } else {
          const voice = await replyByVoice(telegram, payload.lastAssistantMessage, payload.sessionId, telegramText.messageId);
          if (voice?.success && voice.messageId && payload.tmuxPaneId) {
            try {
              await registerReplyMessage(payload, "telegram", voice.messageId);
            } catch {
              // Non-fatal: reply correlation is best-effort
            }
          }
        }
      }
    }

    return result;
  } catch (error) {
    // Never let notification failures propagate to hooks
    console.error(
      "[notifications] Error:",
      error instanceof Error ? error.message : error,
    );
    return null;
  }
}
