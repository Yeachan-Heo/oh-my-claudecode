/**
 * The `voice` section of .omc-config.json in the Claude config directory.
 */
/**
 * The `voice` section; an absent file or section reads as empty. A section that is not an object, or a voiceId that is
 * not a string, is an error: a misspelt setting must not fall back to the default voice without a word.
 */
export declare function readVoiceConfig(): Record<string, unknown>;
