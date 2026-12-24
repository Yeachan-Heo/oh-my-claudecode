/**
 * Auto Slash Command Constants
 *
 * Configuration values for slash command detection.
 *
 * Adapted from oh-my-opencode's auto-slash-command hook.
 */
/** @deprecated No replacement; removal in the next major. */
export const HOOK_NAME = 'auto-slash-command';
/**
 * XML tags to mark auto-expanded slash commands
 *
 * @deprecated No replacement; removal in the next major.
 */
export const AUTO_SLASH_COMMAND_TAG_OPEN = '<auto-slash-command>';
/** @deprecated No replacement; removal in the next major. */
export const AUTO_SLASH_COMMAND_TAG_CLOSE = '</auto-slash-command>';
/**
 * Pattern to detect slash commands at start of message
 *
 * @deprecated No replacement; removal in the next major.
 */
export const SLASH_COMMAND_PATTERN = /^\/([a-zA-Z][\w-]*(?::[a-zA-Z][\w-]*)*)\s*(.*)/;
/**
 * Commands that should NOT be auto-expanded
 * (they have special handling elsewhere or are now skills with oh-my-claudecode: prefix)
 *
 * @deprecated No replacement; removal in the next major.
 */
export const EXCLUDED_COMMANDS = new Set([
    // ralph / ultraqa / learner were retired in 5.0.0; execute and verify cover them.
    'oh-my-claudecode:ralplan',
    'oh-my-claudecode:execute',
    'oh-my-claudecode:verify',
    'oh-my-claudecode:skillify',
    'oh-my-claudecode:plan',
    'oh-my-claudecode:cancel',
    // Claude Code built-in commands that shouldn't be expanded
    'help',
    'clear',
    'compact',
    'history',
    'exit',
    'quit',
]);
