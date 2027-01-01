import { createSwallowedErrorLogger } from '../lib/swallowed-error.js';
import type { NotificationConfig, NotificationPayload } from '../notifications/types.js';

const logAlertFailure = createSwallowedErrorLogger('team.leader-wait-alert alertBlockedLeader failed');

export type LeaderBlockReason = 'leader_draft_pending' | 'pane_in_copy_mode';

const ALERT_TEXT: Record<LeaderBlockReason, string> = {
  leader_draft_pending: 'A team message is waiting: the leader panel has unsent text. Send it or clear it.',
  pane_in_copy_mode: 'A team message is waiting: the leader panel is in copy mode. Press q to leave it.',
};

/**
 * Sends one notification to the human when a team message waits because the leader panel is blocked. Sends nothing when
 * notifications are off, unconfigured, off-record, or have no enabled platform. Failures are logged and never thrown.
 * Notification modules load on demand so the team runtime does not pull them in at import.
 */
export async function alertBlockedLeader(reason: LeaderBlockReason): Promise<void> {
  try {
    if (process.env.OMC_NOTIFY === '0') return;

    const { getEnabledPlatforms, getNotificationConfig } = await import('../notifications/config.js');
    const config: NotificationConfig | null = getNotificationConfig();
    if (config === null) return;

    const { isOffRecordEgress } = await import('../../scripts/lib/off-record-gate.mjs');
    if (isOffRecordEgress({ sessionId: process.env.CLAUDE_CODE_SESSION_ID })) return;
    if (getEnabledPlatforms(config, 'script-message').length === 0) return;

    const payload: NotificationPayload = {
      event: 'script-message',
      sessionId: 'omc-team',
      message: ALERT_TEXT[reason],
      timestamp: new Date().toISOString(),
    };
    const { dispatchNotifications } = await import('../notifications/dispatcher.js');
    const dispatch = await dispatchNotifications(config, 'script-message', payload);

    const { chatOutboxEnabled, ensureChatWorker, queueFailedChats } = await import('../notifications/chat-outbox.js');
    if (chatOutboxEnabled()) {
      queueFailedChats(config, 'script-message', payload, undefined, dispatch.results);
      ensureChatWorker();
    }
  } catch (error) {
    logAlertFailure(error);
  }
}
