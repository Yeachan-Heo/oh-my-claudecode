/**
 * The `voice` section of .omc-config.json in the Claude config directory.
 * An existing file is replaced with atomicReplaceUserFileSync, so a symbolic link to the file (a dotfiles repo, for
 * example) and its mode survive the write. Other keys are kept as they are.
 */
export declare function voiceConfigPath(): string;
/**
 * The `voice` section; an absent file or section reads as empty. A section that is not an object, or a voiceId that is
 * not a string, is an error: a misspelt setting must not fall back to the default voice without a word.
 */
export declare function readVoiceConfig(): Record<string, unknown>;
/**
 * Applies `update` to the `voice` section and writes the file. An existing file is replaced only if it still has the
 * identity it had when it was read; a file that was changed or replaced meanwhile makes the write refuse, so nothing is
 * overwritten silently.
 */
export declare function updateVoiceConfig(update: (voice: Record<string, unknown>) => Record<string, unknown>): void;
