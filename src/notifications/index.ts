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

export {
  dispatchNotifications,
  sendDiscord,
  sendDiscordBot,
  sendTelegram,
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

import type {
  NotificationConfig,
  NotificationEvent,
  NotificationPlatform,
  NotificationPayload,
  DispatchResult,
} from "./types.js";
import {
  getNotificationConfig,
  isEventEnabled,
  getVerbosity,
  getTmuxTailLines,
  isEventAllowedByVerbosity,
  shouldIncludeTmuxTail,
} from "./config.js";
import { formatNotification } from "./formatter.js";
import { dispatchNotifications } from "./dispatcher.js";
import { getCurrentTmuxSession } from "./tmux.js";
import { getHookConfig, resolveEventTemplate } from "./hook-config.js";
import { interpolateTemplate } from "./template-engine.js";
import { redactTokens } from "./redact.js";
import { basename, join } from "path";
import { getOmcRoot } from "../lib/worktree-paths.js";
import { isOffRecordEgress } from "../../scripts/lib/off-record-gate.mjs";

/**
 * Sends the reply as a Telegram voice note when the last incoming voice message is within the reply window.
 * Nothing is sent without a voice message before. Failures (ffmpeg missing included) are logged, never thrown.
 */
async function replyByVoice(
  telegram: NonNullable<NotificationConfig["telegram"]>,
  text: string,
  replyTo: string | undefined,
): Promise<void> {
  try {
    const { getVoiceOriginAt } = await import("./reply-listener.js");
    const { voiceReplyWindowOpen, sendVoiceReply } = await import("./telegram-voice.js");
    if (!voiceReplyWindowOpen(getVoiceOriginAt())) return;
    const result = await sendVoiceReply(telegram, text, replyTo);
    if (!result.success) {
      console.error(`[notifications] voice reply not sent: ${redactTokens(result.error ?? "unknown error")}`);
    }
  } catch (error) {
    console.error(
      `[notifications] voice reply not sent: ${redactTokens(error instanceof Error ? error.message : String(error))}`,
    );
  }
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
  data: Partial<NotificationPayload> & { sessionId: string; profileName?: string },
): Promise<DispatchResult | null> {
  // OMC_NOTIFY=0 suppresses all CCNotifier events (set by `omc --notify false`)
  if (process.env.OMC_NOTIFY === '0') {
    return null;
  }

  try {
    // An off-record session sends nothing (OMC_OFF_RECORD=1 and the session is switched off).
    if (await isOffRecordEgress({ directory: data.projectPath ?? process.cwd(), sessionId: data.sessionId })) {
      return null;
    }

    const config = getNotificationConfig(data.profileName);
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
    if (
      !isExplicitAskUserQuestionEvent &&
      !isEventAllowedByVerbosity(verbosity, event)
    ) {
      return null;
    }

    // Get tmux pane ID
    const { getCurrentTmuxPaneId } = await import("./tmux.js");

    // The last reply is sent only at a verbosity that shows the pane tail; it then replaces the tail.
    // Redact before cutting: redactedPrefix masks key shapes only with OMC_REDACT_KEY_SHAPES=1, but the token
    // rules must always apply to text that leaves the machine.
    const lastAssistantMessage =
      shouldIncludeTmuxTail(verbosity) && data.lastAssistantMessage
        ? redactTokens(data.lastAssistantMessage.trim()).slice(0, 1500) || undefined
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
          "discord", "discord-bot", "telegram", "slack", "slack-bot", "webhook",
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

    // Dispatch to all enabled platforms
    const result = await dispatchNotifications(
      config, event, payload, platformMessages,
    );

    // NEW: Register message IDs for reply correlation
    if (
      result.anySuccess &&
      (payload.tmuxPaneId || payload.event === "approval-request")
    ) {
      try {
        const { registerMessage } = await import("./session-registry.js");
        for (const r of result.results) {
          if (
            r.success &&
            r.messageId &&
            (r.platform === "discord-bot" || r.platform === "telegram" || r.platform === "slack-bot")
          ) {
            registerMessage({
              platform: r.platform,
              messageId: r.messageId,
              sessionId: payload.sessionId,
              tmuxPaneId: payload.tmuxPaneId ?? "",
              tmuxSessionName: payload.tmuxSession || "",
              event: payload.event,
              createdAt: new Date().toISOString(),
              projectPath: payload.projectPath,
              ...(payload.approval
                ? { approvalRef: payload.approval }
                : {}),
              ...(payload.event === "ask-user-question" && payload.askUserQuestionPrompts?.[0]
                ? {
                    askUserQuestionOptionCount: payload.askUserQuestionPrompts[0].options.length,
                    askUserQuestionAllowOther: payload.askUserQuestionPrompts[0].allowOther !== false,
                  }
                : {}),
            });
          }
        }
      } catch {
        // Non-fatal: reply correlation is best-effort
      }
    }

    // Voice note after the text message: only for a session-idle reply, and only when the switch is on
    const telegramReply = result.results.find((r) => r.platform === "telegram" && r.success);
    if (
      event === "session-idle" &&
      process.env.OMC_VOICE_TELEGRAM_REPLY === "1" &&
      payload.lastAssistantMessage &&
      config.telegram
    ) {
      await replyByVoice(config.telegram, payload.lastAssistantMessage, telegramReply?.messageId);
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
