/**
 * Lists the voices of the speech engine and matches one by id, name or part of a name.
 *
 * OMC_VOICE_LIST_CMD prints one voice per line: `<id><TAB><name>`, or a single
 * word for both. Without it the platform engine is asked: `say -v ?` on macOS,
 * `espeak-ng --voices` on Linux. The matching order follows
 * openclaw docs/plugins/reference/talk-voice.md (MIT).
 */
export interface VoiceEntry {
    id: string;
    name: string;
}
export declare const DEFAULT_VOICE_LIST_LIMIT = 12;
export declare const MAX_VOICE_LIST_LIMIT = 50;
/** `say -v ?` prints `Name   locale   # sample`. */
export declare function parseSayLine(line: string): VoiceEntry | null;
/** `espeak-ng --voices` prints columns: Pty Language Age/Gender VoiceName File ... */
export declare function parseEspeakLine(line: string): VoiceEntry | null;
/** All voices of the engine, in the order the engine reports them. */
export declare function listVoices(env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform): Promise<VoiceEntry[]>;
/**
 * Picks one voice: an exact id, else an exact name, else the only voice whose
 * id or name contains the query. Throws when nothing or several match.
 */
export declare function matchVoice(voices: VoiceEntry[], query: string): VoiceEntry;
