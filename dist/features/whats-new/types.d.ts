/**
 * Public types for the whats-new decision ledger, report and notice.
 */
export type WhatsNewDecision = 'required' | 'optional';
export type WhatsNewRequirement = 'telegram-token';
export interface WhatsNewEntry {
    readonly id: string;
    readonly env: string;
    readonly value: string;
    readonly since: string;
    readonly summary: string;
    readonly decision: WhatsNewDecision;
    readonly requires?: WhatsNewRequirement;
}
export type WhatsNewAnswer = 'on' | 'off' | 'later';
export interface WhatsNewLedger {
    seenVersion: string;
    answered: Record<string, WhatsNewAnswer>;
}
export interface WhatsNewOffer {
    id: string;
    env: string;
    value: string;
    summary: string;
    new: boolean;
}
export interface WhatsNewBlocked {
    id: string;
    env: string;
    summary: string;
    requires: WhatsNewRequirement;
}
export interface WhatsNewReport {
    currentVersion: string;
    seenVersion: string;
    offer: WhatsNewOffer[];
    blocked: WhatsNewBlocked[];
}
export interface WhatsNewReportInput {
    manifest: readonly WhatsNewEntry[];
    ledger: WhatsNewLedger;
    currentVersion: string;
    requirementMet: (requirement: WhatsNewRequirement) => boolean;
}
