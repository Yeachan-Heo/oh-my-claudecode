export type TrustLevel = 'unverified' | 'asserted' | 'verified';
export interface AdmitConfig {
    /** Addresses (`szef@firma.pl`) and whole domains (`@firma.pl`). An empty list disables the account. */
    allowedSenders: readonly string[];
    /** The lowest level that is admitted. Default `verified`. */
    min?: TrustLevel;
    /** Mail sent earlier than this many minutes before now is refused. */
    maxAgeMinutes: number;
    /** Authserv-id whose Authentication-Results header gives `asserted`. */
    authservId?: string;
    /** Address token to the one sender it admits. The token sits in the To address as `local+token@domain`. */
    tokens?: Readonly<Record<string, string>>;
}
export type AdmitRejection = 'account-disabled' | 'invalid-from' | 'invalid-date' | 'message-too-old' | 'sender-not-allowed' | 'level-below-min';
export type AdmitResult = {
    admitted: true;
    sender: string;
    level: TrustLevel;
    gate: 'list' | 'token';
} | {
    admitted: false;
    reason: AdmitRejection;
    level?: TrustLevel;
};
/**
 * Decides whether one raw message may start a run. Checks run from the cheap ones to the network one: a message that
 * fails the sender gate never reaches mailauth.
 */
export declare function admitMail(raw: string, cfg: AdmitConfig, nowMs: number): Promise<AdmitResult>;
