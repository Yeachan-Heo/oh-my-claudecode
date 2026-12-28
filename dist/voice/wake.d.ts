/**
 * Wake words. The detector is the user's own process (OMC_VOICE_WAKE_CMD, for
 * example openWakeWord). It receives the trigger list as JSON in
 * OMC_VOICE_WAKE_TRIGGERS and prints one line per detection. A line starts one
 * voice turn only when it contains a trigger; a line that arrives while a turn
 * runs is dropped, so one utterance is recorded once.
 */
export declare const DEFAULT_WAKE_TRIGGERS: string[];
export declare const MAX_WAKE_TRIGGERS = 32;
export declare const MAX_WAKE_TRIGGER_LENGTH = 64;
/** Lower case, single spaces, outer spaces removed. The rule follows openclaw docs/nodes/voicewake.md (MIT). */
export declare function normalizeTrigger(text: string): string;
/** Normalized, de-duplicated triggers; throws when the limits are broken. */
export declare function normalizeTriggers(words: string[]): string[];
/**
 * The triggers saved by `wake set`, normalized the same way. A hand-edited list that is not an array of strings, that
 * is empty after normalization, or that breaks the limits of `wake set` gives the default list: an empty trigger would
 * match every detector line.
 */
export declare function readWakeTriggers(): string[];
export declare function writeWakeTriggers(triggers: string[]): void;
/** A detector line wakes the assistant when it contains one trigger. */
export declare function lineWakes(line: string, triggers: string[]): boolean;
/**
 * Runs the detector and calls onWake for each wake line that contains a trigger.
 * At most one turn runs: a wake line that arrives during a turn is dropped. A
 * turn that fails goes to onTurnError at once, and the detector keeps running.
 * Rejects when OMC_VOICE_WAKE_CMD is missing, the detector exits non-zero, or it
 * is ended by a signal (named in the message). SIGINT, SIGTERM and SIGHUP to this
 * process end the detector, so it does not keep the microphone after omc stops.
 * The detector's stderr goes to this process's stderr.
 */
export declare function runWakeDetector(env: NodeJS.ProcessEnv, triggers: string[], onWake: () => Promise<void>, onTurnError: (error: Error) => void): Promise<void>;
