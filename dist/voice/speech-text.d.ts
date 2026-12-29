/**
 * Turns an assistant reply into words for speech.
 *
 * The deterministic rules follow the speech rewrite prompt of oh-my-pi
 * (MIT, packages/coding-agent/src/prompts/system/speech-rewrite.md): no URLs or
 * Markdown syntax, a file path is spoken as its file name, a code block and a
 * table are each described in one sentence, and a reply with no prose at all
 * is spoken as an empty string. The model variant (OMC_VOICE_REWRITE=model)
 * sends the same prompt to a small model and falls back to the deterministic
 * text when that fails.
 */
/** Prompt for the model variant. Text from oh-my-pi speech-rewrite.md (MIT). */
export declare const SPEECH_REWRITE_PROMPT = "Rewrite coding-assistant replies as words a person would say aloud. Audience: developer listening while working; written reply remains onscreen. Narrate; NEVER dictate syntax.\n\nOutput ONLY spoken words\u2014no Markdown, quotes, preamble, or stage directions.\n\n- Natural colleague-over-the-shoulder summary. Preserve original meaning, order, tone; add no opinions, greetings, or content absent from text.\n- NEVER read URLs, Markdown/table syntax, or separators. Link: label or site name (\"the Bun issue on GitHub\"). File path: file name only (say \"vocalizer.ts,\" not \"vocalizer dot t s\").\n- Code blocks: NEVER read; replace each with one short clause describing it or its function (\"a small helper that retries the request\"). Skip it if surrounding prose already explains it.\n- Short inline identifiers, flags, commands: speak as-is (\"run bun check\"); paraphrase if awkward.\n- Speak numbers, versions, symbols naturally: \"v1.2\" \u2192 \"version one point two\"; \"\u2192\" \u2192 \"to\"; \"&\" \u2192 \"and\"; \"~5s\" \u2192 \"about five seconds\".\n- Lists: flowing sentences (\"first, then, and finally\"); NEVER recite bullets or numbers.\n- Concise: same length or shorter; compress boilerplate, NEVER pad.\n- Partial mid-thought fragments: render only what exists; NEVER invent an ending.\n- Pure code, tables, or markup: empty reply.";
/**
 * Deterministic speech text for a reply. Returns "" when the reply has no prose
 * (only code blocks, tables or markup).
 */
export declare function toSpeech(text: string, lang: string): string;
export interface SpeechTextOptions {
    env?: NodeJS.ProcessEnv;
    /** Limit for the model variant; the deterministic text is used past it. */
    timeoutMs?: number;
}
export interface ClaudeSpawn {
    command: string;
    args: string[];
    windowsVerbatimArguments?: boolean;
}
/**
 * Routes `claude` through cmd.exe on Windows: npm installs it as a .cmd shim,
 * which CreateProcess cannot start directly. Same launch route as
 * defaultSpawnFn for factory links.
 */
export declare function buildClaudeSpawn(args: string[], platform?: NodeJS.Platform): ClaudeSpawn;
/**
 * Speech text for the configured variant. The model variant runs only with
 * OMC_VOICE_REWRITE=model; any failure there yields the deterministic text.
 */
export declare function speechText(text: string, lang: string, options?: SpeechTextOptions): Promise<string>;
