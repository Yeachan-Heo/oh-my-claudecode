/**
 * Reasons a mailbox dispatch request can carry in `last_reason`, the text shown
 * for each of them, and the closed list of reasons that are retried later.
 */

/** Reason to readable sentence. Reasons missing here are shown by code only. */
export const MAILBOX_REASON_TEXT: Readonly<Record<string, string>> = {
  notification_not_started: 'the notification was not sent yet',
  leader_pane_missing_deferred: 'the leader has no pane',
  mailbox_target_missing: 'the recipient has no pane',
  mailbox_target_metadata_mismatch: 'the recipient pane changed',
  mailbox_membership_unresolvable: 'the pane could not be checked',
  mailbox_provider_exited: 'the agent in the pane has exited',
  mailbox_security_tuple_changed: 'the pane changed during the check',
  trust_prompt_pending: 'the pane waits for a trust decision',
  codex_workspace_untrusted: 'Codex waits for trust in this folder',
  cursor_workspace_untrusted: 'Cursor waits for trust in this folder',
  agent_not_running: 'the pane shows a shell, not an agent',
  choice_dialog_open: 'a choice dialog is open in the pane',
  pane_in_copy_mode: 'the pane is in copy mode',
  pane_input_busy: 'the input field of the pane is busy',
  shell_mode_open: 'the agent is in shell mode',
  leader_draft_pending: 'the leader pane holds an unsent draft',
  notification_not_submitted: 'the text is in the input field but was not submitted',
  notification_delivery_uncertain: 'it is not known whether the notification was typed; check the pane',
};

/**
 * Reasons whose pending request is retried. `notification_delivery_uncertain`
 * is deliberately absent: the text may already be in the pane, so a retry could type it twice.
 */
export const RETRYABLE_REASONS: ReadonlySet<string> = new Set([
  'notification_not_started',
  'leader_pane_missing_deferred',
  'mailbox_target_missing',
  'mailbox_target_metadata_mismatch',
  'mailbox_membership_unresolvable',
  'mailbox_provider_exited',
  'mailbox_security_tuple_changed',
  'trust_prompt_pending',
  'codex_workspace_untrusted',
  'cursor_workspace_untrusted',
  'agent_not_running',
  'choice_dialog_open',
  'pane_in_copy_mode',
  'pane_input_busy',
  'shell_mode_open',
  'leader_draft_pending',
  'notification_not_submitted',
]);

/** Mailbox retry is off unless OMC_TEAM_MAIL_RETRY is exactly `1`. */
export function mailRetryEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OMC_TEAM_MAIL_RETRY === '1';
}
