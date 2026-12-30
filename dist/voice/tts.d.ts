/**
 * Text-to-speech engine for the Telegram voice notes.
 *
 * OMC_VOICE_TTS_WAV_CMD is the argv template for a file render (a Telegram voice note): it must contain
 * `{audio_path}`, the WAV file it writes, and `{text_path}` gets the text. `{voice}` is replaced inside each token
 * after the template is split, so a voice name or a path with spaces stays one argument (no shell). Without a template
 * the platform engine is used: `say` on macOS, `espeak-ng` on Linux.
 *
 * The engine runs with an environment that has no OMC variables and no
 * credentials (a name with a credential word such as KEY, TOKEN, SECRET or
 * PASSWORD as an underscore-delimited segment).
 * The argv template and the environment rules follow hermes-agent
 * apps/docs/content/en/user-guide/features/tts.md (MIT).
 */
export interface TtsOptions {
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    /** Voice id or name passed to the engine; empty means the engine default. */
    voice?: string;
}
/** Environment for the engine: no OMC_* variables and no credential-looking names. */
export declare function engineEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
/** Splits an argv template on whitespace; single and double quotes group a token. */
export declare function splitArgv(template: string, variable: string): string[];
/**
 * Renders the text to a WAV file at wavPath with the engine and resolves once the engine has exited 0 and written the
 * file. The engine reads the text from a temporary directory, which is removed when the engine ends. The engine is ended
 * and the promise rejected after ENGINE_TIMEOUT_MS; a template without {audio_path} is rejected before the engine runs.
 */
export declare function synthesizeToFile(text: string, wavPath: string, options?: TtsOptions): Promise<void>;
