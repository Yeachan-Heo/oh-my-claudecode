/**
 * Trigger patterns of the memory capture: a user line that matches one of them becomes a candidate.
 * The English directive patterns come first; the word triggers (Polish, and their English equivalents) and memory.captureTriggers follow.
 */
/** The patterns that make a user line a candidate. `configured` is the memory.captureTriggers value of .omc-config.json, if any. */
export declare function captureTriggerPatterns(configured: unknown): RegExp[];
