/**
 * The session-registry mapping of a notification, shared by the direct send (index.ts) and the chat queue
 * (chat-outbox.ts), so a reply reaches the session that sent the message whichever of the two sent it.
 */
import { isEventWatchEvent } from "./config.js";
import type { SessionMapping } from "./session-registry.js";
import type { NotificationPayload } from "./types.js";

/** What a registered reply needs from the session registry; the send adds platform, messageId, threadId and createdAt. */
export type ReplyMapping = Omit<SessionMapping, "platform" | "messageId" | "threadId" | "createdAt">;

/**
 * The mapping for replies to a message sent for this payload, or undefined when no reply may reach a session. A cron
 * output and an event-watch event take no reply: a chat reply to them would be typed into that shell.
 */
export function replyMappingOf(payload: NotificationPayload): ReplyMapping | undefined {
  if (payload.event === "cron-output" || isEventWatchEvent(payload.event)) return undefined;
  if (!payload.tmuxPaneId && payload.event !== "approval-request") return undefined;
  return {
    sessionId: payload.sessionId,
    tmuxPaneId: payload.tmuxPaneId ?? "",
    tmuxSessionName: payload.tmuxSession || "",
    event: payload.event,
    projectPath: payload.projectPath,
    ...(payload.approval ? { approvalRef: payload.approval } : {}),
    ...(payload.event === "ask-user-question" && payload.askUserQuestionPrompts?.[0]
      ? {
          askUserQuestionOptionCount: payload.askUserQuestionPrompts[0].options.length,
          askUserQuestionAllowOther: payload.askUserQuestionPrompts[0].allowOther !== false,
        }
      : {}),
  };
}
