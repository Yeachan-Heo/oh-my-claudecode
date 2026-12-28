/**
 * Speaks an assistant reply: speech text (speech-text.ts) then the engine (tts.ts), in the voice
 * saved by `omc voice set`. Called from the Stop hook only while OMC_VOICE=1, in the detached
 * process that scripts/lib/voice-speak.mjs starts.
 */
/** Returns true when a speech process was started. Empty speech text starts nothing. */
export declare function speakReply(message: string, env?: NodeJS.ProcessEnv): Promise<boolean>;
