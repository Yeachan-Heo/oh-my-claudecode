import type { OperateState } from './state.js';
export interface RestartReceipt {
    operateId: string;
    paneId: string;
    sessionId: string;
    transcriptPath: string | null;
    transcriptSize: number | null;
    transcriptTailSha256: string | null;
    gitHead: string | null;
    /** Tracked files with uncommitted changes; null when git did not answer. */
    gitChangedFiles: number | null;
    at: string;
}
export declare function restartReceiptsDir(omcRoot: string): string;
export declare function buildRestartReceipt(state: OperateState, cwd: string, at?: Date): RestartReceipt;
export declare function readRestartReceipt(path: string): RestartReceipt | null;
export type ReceiptResult = {
    ok: true;
    path: string;
} | {
    ok: false;
    reason: string;
};
/** Writes the receipt and reads it back. Only a receipt that reads back as written counts as written. */
export declare function writeRestartReceipt(omcRoot: string, receipt: RestartReceipt): ReceiptResult;
