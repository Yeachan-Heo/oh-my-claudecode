export type TrustLevel = 'unverified' | 'asserted' | 'verified';
/** The part of the optional mailauth package that admission uses. */
export type Mailauth = Pick<typeof import('mailauth'), 'authenticate'>;
/** Loads the optional package. A missing package rejects with the code ERR_MODULE_NOT_FOUND. */
export type MailauthLoader = () => Promise<Mailauth>;
/**
 * The import that admission uses. The startup check of the trigger uses the same import, so both find the package the same
 * way, from a source tree or from the bundled bridge.
 */
export declare const loadMailauth: MailauthLoader;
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
    /** Loads mailauth for the DMARC check. Absent: loadMailauth. */
    mailauth?: MailauthLoader;
}
export type AdmitRejection = 'account-disabled' | 'invalid-from' | 'invalid-date' | 'date-in-future' | 'duplicate-header' | 'message-too-old' | 'sender-not-allowed' | 'level-below-min';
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
/** A DNS failure while checking DMARC or a DKIM key. It is not a refusal: the run throws and the mail is tried again. */
export declare class DmarcTemporaryError extends Error {
    constructor();
}
/**
 * True when the loader gives the package. A missing package is false, found by its code; any other failure is thrown, so a
 * broken install is not mistaken for an absent one.
 */
export declare function mailauthInstalled(load?: MailauthLoader): Promise<boolean>;
