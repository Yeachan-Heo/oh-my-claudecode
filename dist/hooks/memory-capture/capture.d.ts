/**
 * Memory capture (OMC_MEMORY_CAPTURE=1): reads the user's words of the turns since the last run and writes the lines
 * that match a trigger to the memory inbox as candidates. Nothing is written to a trusted store here.
 *
 * The run state is .omc/state/sessions/<session>/memory-capture.json: the transcript offset read so far, the turn count and
 * the switch of the transcript at that offset. A candidate already waiting in the inbox (same normalized text) is not added again.
 *
 * The inbox idea follows the candidate review of oh-my-pi (docs/mnemosyne-memory-backend.md) and openclaw
 * (docs/plugins/memory-lancedb.md), both MIT. No text or code was copied from them.
 */
export interface CaptureInput {
    cwd: string;
    sessionId: string;
    transcriptPath: string | undefined;
}
export interface CaptureResult {
    /** Candidates written to the inbox by this run. */
    added: number;
}
/** True when memory capture is on: OMC_MEMORY_CAPTURE=1. */
export declare function memoryCaptureEnabled(): boolean;
/** OMC_MEMORY_CAPTURE_EVERY_N: a run every N turns, a whole number from 1. Default 1. */
export declare function captureEveryTurns(): number;
/**
 * Captures the candidates of the new turns of one session. Returns the number written; 0 when the switch is off,
 * the session id is not a plain identifier, the transcript is missing, or this turn is not one of every N.
 */
export declare function captureMemoryCandidates(input: CaptureInput): Promise<CaptureResult>;
