/**
 * The notices of event rules: one line per failed run, sent through the script-message switch of the notification
 * platforms. Nothing is sent when no platform is configured for script messages.
 */

import { getEnabledPlatforms, getNotificationConfig } from '../../notifications/config.js';
import { dispatchNotifications } from '../../notifications/dispatcher.js';
import { redactTokens } from '../../notifications/redact.js';

/** Session id that event-rules notifications carry. */
export const RULE_SESSION_ID = 'event-rules';

/**
 * Sends one notice. Never rejects: a failed send is logged and the watcher goes on.
 */
export async function ruleNotice(text: string, log: (line: string) => void = console.error): Promise<void> {
  try {
    const config = getNotificationConfig();
    if (!config || getEnabledPlatforms(config, 'script-message').length === 0) return;
    await dispatchNotifications(config, 'script-message', {
      event: 'script-message',
      sessionId: RULE_SESSION_ID,
      message: redactTokens(text),
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    log(`[event-rules] notice not sent: ${error instanceof Error ? error.message : String(error)}`);
  }
}
