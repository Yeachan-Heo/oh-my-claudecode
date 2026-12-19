/**
 * PostCompact Hook - Compaction End Notification
 *
 * Runs after a context compaction. It only reports that the compaction finished
 * and the length of the compaction summary. The summary text is never read
 * into the notification, and PostCompact cannot influence the host's decision.
 */

import { dispatchNotificationInBackground } from "../background-notifications.js";

export interface PostCompactInput {
  session_id: string;
  cwd: string;
  hook_event_name: "PostCompact";
  trigger?: "manual" | "auto";
  compact_summary?: string;
}

/**
 * Main handler for the PostCompact hook.
 * Returns nothing: PostCompact stdout is not used by the host.
 */
export async function processPostCompact(input: PostCompactInput): Promise<void> {
  dispatchNotificationInBackground("compact-end", {
    sessionId: input.session_id,
    projectPath: input.cwd,
    profileName: process.env.OMC_NOTIFY_PROFILE,
    compactSummaryChars: typeof input.compact_summary === "string" ? input.compact_summary.length : 0,
  });
}

export default processPostCompact;
