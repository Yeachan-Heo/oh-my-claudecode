import { describe, expect, it } from 'vitest';
import { MAILBOX_REASON_TEXT, RETRYABLE_REASONS, mailRetryEnabled } from '../mailbox-reasons.js';

describe('mailbox reason table', () => {
  it('maps each reason code to its sentence', () => {
    expect(MAILBOX_REASON_TEXT).toEqual({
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
    });
  });

  it('retries every table reason except notification_delivery_uncertain', () => {
    const retryable = Object.keys(MAILBOX_REASON_TEXT)
      .filter((reason) => reason !== 'notification_delivery_uncertain')
      .sort();
    expect([...RETRYABLE_REASONS].sort()).toEqual(retryable);
  });

  it('never retries notification_delivery_uncertain', () => {
    expect(RETRYABLE_REASONS.has('notification_delivery_uncertain')).toBe(false);
  });

  it('never retries pending_reason_persist_failed, which is an outcome and is never stored as a reason', () => {
    expect(RETRYABLE_REASONS.has('pending_reason_persist_failed')).toBe(false);
    expect(MAILBOX_REASON_TEXT).not.toHaveProperty('pending_reason_persist_failed');
  });
});

describe('mailRetryEnabled', () => {
  it('is off when OMC_TEAM_MAIL_RETRY is unset', () => {
    expect(mailRetryEnabled({})).toBe(false);
  });

  it('is on when OMC_TEAM_MAIL_RETRY=1', () => {
    expect(mailRetryEnabled({ OMC_TEAM_MAIL_RETRY: '1' })).toBe(true);
  });

  it.each(['0', 'true', 'yes'])('is off when OMC_TEAM_MAIL_RETRY=%s', (value) => {
    expect(mailRetryEnabled({ OMC_TEAM_MAIL_RETRY: value })).toBe(false);
  });
});
