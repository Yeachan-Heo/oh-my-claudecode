/**
 * Session-start notice behind OMC_WHATS_NEW_NOTICE=1: one line with the number of switches that
 * wait for a decision. Empty when the switch is off or nothing waits. Read-only: a malformed
 * ledger throws to the caller, which adds no notice.
 */
export declare function whatsNewNotice(): string;
