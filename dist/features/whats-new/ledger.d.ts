/**
 * Decision ledger for `omc whats-new`: `<global OMC state root>/features-ledger.json`.
 *
 * `answered` holds the user's answer per switch id. `seenVersion` is the release at which the
 * user last recorded a decision; an entry whose `since` is newer than it is marked as new.
 * A missing ledger reads as no answers at version 0.0.0. A malformed ledger is an error,
 * never silently treated as empty, so a corrupt file cannot re-ask or drop decisions unnoticed.
 */
import type { WhatsNewLedger } from './types.js';
export declare function ledgerPath(): string;
export declare function readLedger(path: string): WhatsNewLedger;
export declare function writeLedger(path: string, ledger: WhatsNewLedger): void;
