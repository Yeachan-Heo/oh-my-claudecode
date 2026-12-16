import type { SkillPipelineMetadata } from '../../utils/skill-pipeline.js';
/**
 * Auto Slash Command Types
 *
 * Type definitions for slash command detection and execution.
 *
 * Adapted from oh-my-opencode's auto-slash-command hook.
 */
/**
 * Input for auto slash command hook
 *
 * @deprecated No replacement; removal in the next major.
 */
export interface AutoSlashCommandHookInput {
    sessionId?: string;
    messageId?: string;
    agent?: string;
}
/**
 * Output for auto slash command hook
 *
 * @deprecated No replacement; removal in the next major.
 */
export interface AutoSlashCommandHookOutput {
    parts: Array<{
        type: string;
        text?: string;
        [key: string]: unknown;
    }>;
}
/**
 * Parsed slash command from user input
 *
 * @deprecated No replacement; removal in the next major.
 */
export interface ParsedSlashCommand {
    /** The command name without the leading slash */
    command: string;
    /** Arguments passed to the command */
    args: string;
    /** Raw matched text */
    raw: string;
}
/**
 * Result of auto slash command detection
 *
 * @deprecated No replacement; removal in the next major.
 */
export interface AutoSlashCommandResult {
    detected: boolean;
    parsedCommand?: ParsedSlashCommand;
    injectedMessage?: string;
}
/**
 * Command scope indicating where it was discovered
 *
 * @deprecated No replacement; removal in the next major.
 */
export type CommandScope = 'user' | 'project' | 'skill';
/**
 * Command metadata from frontmatter
 *
 * @deprecated No replacement; removal in the next major.
 */
export interface CommandMetadata {
    name: string;
    description: string;
    argumentHint?: string;
    model?: string;
    agent?: string;
    pipeline?: SkillPipelineMetadata;
    aliases?: string[];
    aliasOf?: string;
    deprecatedAlias?: boolean;
    deprecationMessage?: string;
}
/**
 * Discovered command information
 *
 * @deprecated No replacement; removal in the next major.
 */
export interface CommandInfo {
    name: string;
    path?: string;
    metadata: CommandMetadata;
    content?: string;
    scope: CommandScope;
    /** Set only by discovery of the package's bundled skills, never by frontmatter. */
    bundled?: true;
}
/**
 * Result of executing a slash command
 *
 * @deprecated No replacement; removal in the next major.
 */
export interface ExecuteResult {
    success: boolean;
    replacementText?: string;
    error?: string;
}
