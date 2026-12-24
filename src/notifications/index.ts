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
  NotificationEvent,
  NotificationPlatform,
  NotificationPayload,
  NotificationResult,
  DispatchResult,
  TelegramNotificationConfig,
} from "./types.js";
import type { SessionMapping } from "./session-registry.js";
import {
  getNotificationConfig,
  isEventEnabled,
  getEnabledPlatforms,
  getVerbosity,
  getTmuxTailLines,
  isEventAllowedByVerbosity,
  isCompactionEventSwitchedOn,
  shouldIncludeTmuxTail,
} from "./config.js";
import { formatNotification } from "./formatter.js";
import { dispatchNotifications, getEffectivePlatformConfig } from "./dispatcher.js";
import { getCurrentTmuxSession } from "./tmux.js";
import { getHookConfig, resolveEventTemplate } from "./hook-config.js";
import { interpolateTemplate } from "./template-engine.js";
import { redactReplyTokens, redactTokens } from "./redact.js";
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
    if (r.platform === "discord-bot" || r.platform === "telegram" || r.platform === "slack-bot" || r.platform === "feishu") {
      for (const messageId of replyMessageIds(r)) {
        await registerReplyMessage(payload, r.platform, messageId);
      }
    }
  }
}

/** Records a message this notification sent, so a reply to that message reaches the session that sent it. */
async function registerReplyMessage(
  payload: NotificationPayload,
  platform: SessionMapping["platform"],
  messageId: string,
): Promise<void> {
  const { registerMessage } = await import("./session-registry.js");
  registerMessage({
    platform,
    messageId,
    sessionId: payload.sessionId,
    tmuxPaneId: payload.tmuxPaneId ?? "",
    tmuxSessionName: payload.tmuxSession || "",
    event: payload.event,
    createdAt: new Date().toISOString(),
    projectPath: payload.projectPath,
    ...(payload.approval ? { approvalRef: payload.approval } : {}),
    ...(payload.event === "ask-user-question" && payload.askUserQuestionPrompts?.[0]
      ? {
          askUserQuestionOptionCount: payload.askUserQuestionPrompts[0].options.length,
          askUserQuestionAllowOther: payload.askUserQuestionPrompts[0].allowOther !== false,
        }
      : {}),
  });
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
    const { getVoiceOrigin } = await import("./reply-listener.js");
    const { voiceReplyWindowOpen, sendVoiceReply } = await import("./telegram-voice.js");
    if (!voiceReplyWindowOpen(getVoiceOrigin(), sessionId)) return null;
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

/** Records a message this notification sent, so a reply to that message reaches the session that sent it. */
async function registerReplyMessage(
  payload: NotificationPayload,
  platform: SessionMapping["platform"],
  messageId: string,
): Promise<void> {
  const { registerMessage } = await import("./session-registry.js");
  registerMessage({
    platform,
    messageId,
    sessionId: payload.sessionId,
    tmuxPaneId: payload.tmuxPaneId ?? "",
    tmuxSessionName: payload.tmuxSession || "",
    event: payload.event,
    createdAt: new Date().toISOString(),
    projectPath: payload.projectPath,
    ...(payload.approval ? { approvalRef: payload.approval } : {}),
    ...(payload.event === "ask-user-question" && payload.askUserQuestionPrompts?.[0]
      ? {
          askUserQuestionOptionCount: payload.askUserQuestionPrompts[0].options.length,
          askUserQuestionAllowOther: payload.askUserQuestionPrompts[0].allowOther !== false,
        }
      : {}),
  });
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

// Cuts text to at most length UTF-16 units. A cut between the two halves of a surrogate pair would leave a lone
// surrogate, so the cut moves one unit back in that case.
function cutReply(text: string, length: number): string {
  if (text.length <= length) return text;
  const last = text.charCodeAt(length - 1);
  return last >= 0xd800 && last <= 0xdbff ? text.slice(0, length - 1) : text.slice(0, length);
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
  },
): Promise<DispatchResult | null> {
  // OMC_NOTIFY=0 suppresses all CCNotifier events (set by `omc --notify false`)
  if (process.env.OMC_NOTIFY === '0') {
    return null;
  }

  try {
    // An off-record session sends nothing (OMC_OFF_RECORD=1 and the session is switched off). A graph run names its run,
    // not its session, so the Claude Code session this process runs in is checked as well.
    if (isOffRecordEgress({ sessionId: data.sessionId }) || isOffRecordEgress({ sessionId: process.env.CLAUDE_CODE_SESSION_ID })) {
      return null;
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
      tmuxSession: data.tmuxSession ?? getCurrentTmuxSession() ?? undefined,
      tmuxPaneId: data.tmuxPaneId ?? getCurrentTmuxPaneId() ?? undefined,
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
      replyChannel: data.replyChannel ?? process.env.OPENCLAW_REPLY_CHANNEL ?? undefined,
      replyTarget: data.replyTarget ?? process.env.OPENCLAW_REPLY_TARGET ?? undefined,
      replyThread: data.replyThread ?? process.env.OPENCLAW_REPLY_THREAD ?? undefined,
      approval: data.approval,
      compactTrigger: data.compactTrigger,
      cronOutput: data.cronOutput,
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
    const result = await dispatchNotifications(
      config, event, payload, platformMessages, activePlatforms,
    );

    // NEW: Register message IDs for reply correlation. A cron output takes no reply, so it never registers
    // a pane: a chat reply to it would otherwise be typed into that shell.
    // A series that failed after some parts went out still registers those parts, so a reply to them reaches the session.
    if (
      result.results.some((r) => replyMessageIds(r).length > 0) &&
      payload.event !== "cron-output" &&
      (payload.tmuxPaneId || payload.event === "approval-request")
    ) {
      try {
        await registerDispatchReplies(payload, result.results);
      } catch {
        // Non-fatal: reply correlation is best-effort
      }
    }

    // Voice note after the text message: only for a session-idle reply with the switch on. It goes to the chat and bot of
    // this event's Telegram config, and only when that config is enabled and its text send was attempted.
    if (event === "session-idle" && process.env.OMC_VOICE_TELEGRAM_REPLY === "1" && payload.lastAssistantMessage) {
      const telegram = getEffectivePlatformConfig<TelegramNotificationConfig>("telegram", config, event);
      const telegramText = result.results.find((r) => r.platform === "telegram");
      if (
        telegram?.enabled &&
        activePlatforms.has("telegram") &&
        !telegramText &&
        result.results.some((r) => r.error === "Dispatch timeout") &&
        (await voiceReplyDue(payload.sessionId))
      ) {
        // The timed-out result has no Telegram entry, so the text's message id is unknown and no voice note can reply to it.
        await reportVoiceFailure("Dispatch timeout: no Telegram text result, so no voice note was sent");
      }
      if (telegram?.enabled && telegramText && telegramText.error !== "Not configured") {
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
