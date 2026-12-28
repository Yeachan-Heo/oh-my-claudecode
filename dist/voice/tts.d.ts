/**
 * Text-to-speech engine for the local voice conversation.
 *
 * OMC_VOICE_TTS_CMD is an argv template (no shell): `{text_path}` and `{voice}`
 * are replaced inside each token after the template is split, so a voice name
 * or a path with spaces stays one argument. Without the template the platform
 * engine is used: `say` on macOS, `espeak-ng` on Linux.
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
export declare function splitArgv(template: string, variable?: string): string[];
/**
 * Stops the speech started by speak(). The runner leads its own process group on POSIX, so the group is signalled.
 * The spoken text file is removed here too: a runner that is signalled or killed never reaches its own cleanup.
 */
export declare function stopSpeaking(): boolean;
/**
 * Speaks the text in a detached process and records its pid and start identity in the state
 * directory. A speech already running is stopped first. Returns the pid, or null when there is
 * nothing to say.
 *
 * Cost: on Windows every start-identity lookup runs powershell, which takes a few hundred milliseconds to 3 seconds;
 * speak() does up to two of them when it stops a running speech, and the first lock operation reads this process's own
 * identity once. A concurrent speak() in another OMC process is waited for through the speaker lock, so a caller can also
 * wait for that process's stop and start. A caller in a hook must not wait for this on the hook's own budget; a failed
 * engine start is not reported (the runner exits and the speech is silent).
 */
export declare function speak(text: string, options?: TtsOptions): number | null;
/**
 * Human-readable engine command for `omc voice status`. `none` when the platform has no default engine or the template
 * cannot be read (an unclosed quote). It does not check that the engine is installed on PATH.
 */
export declare function describeEngine(env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform): string;
/**
 * Renders the text to a WAV file at wavPath with the engine and resolves once the engine has exited 0 and written the
 * file. The engine reads the text from a temporary directory, which is removed when the engine ends. The engine is ended
 * and the promise rejected after ENGINE_TIMEOUT_MS; a template without {audio_path} is rejected before the engine runs.
 */
export declare function synthesizeToFile(text: string, wavPath: string, options?: TtsOptions): Promise<void>;
