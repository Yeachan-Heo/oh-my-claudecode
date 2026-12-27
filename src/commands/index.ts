/**
 * Command Expansion Utilities
 *
 * Provides SDK-compatible access to slash commands by reading
 * command templates and expanding them with arguments.
 */

import { readFileSync, existsSync, readdirSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { getClaudeConfigDir } from '../utils/config-dir.js';
import { parseFrontmatter } from '../utils/frontmatter.js';

const PACKAGED_COMMANDS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'commands');
export interface CommandInfo {
  name: string;
  description: string;
  template: string;
  filePath: string;
}

/** @deprecated Commands module exports are deprecated. Removed in the next major; see docs/MIGRATION.md. */
export interface ExpandedCommand {
  name: string;
  prompt: string;
  description: string;
}

/**
 * Get the commands directory path
 * @deprecated Commands module exports are deprecated. Removed in the next major; see docs/MIGRATION.md.
 */
export function getCommandsDir(): string {
  return join(getClaudeConfigDir(), 'commands');
}

/**
 * Parse command frontmatter and content
 */
function parseCommandFile(content: string): { description: string; template: string } {
  const { metadata, body } = parseFrontmatter(content);
  return { description: metadata.description ?? '', template: body };
}

function getCommandFilePath(name: string): string | null {
  const configPath = join(getCommandsDir(), `${name}.md`);
  if (existsSync(configPath)) {
    return configPath;
  }

  const packagedPath = join(PACKAGED_COMMANDS_DIR, `${name}.md`);
  return existsSync(packagedPath) ? packagedPath : null;
}

/**
 * Get a specific command by name
 * @deprecated Commands module exports are deprecated. Removed in the next major; see docs/MIGRATION.md.
 */
export function getCommand(name: string): CommandInfo | null {
  const filePath = getCommandFilePath(name);

  if (!filePath) {
    return null;
  }

  try {
    const content = readFileSync(filePath, 'utf-8');
    const { description, template } = parseCommandFile(content);

    return {
      name,
      description,
      template,
      filePath
    };
  } catch (error) {
    console.error(`Error reading command ${name}:`, error);
    return null;
  }
}

/**
 * Get all available commands
 * @deprecated Commands module exports are deprecated. Removed in the next major; see docs/MIGRATION.md.
 */
export function getAllCommands(): CommandInfo[] {
  const commandNames = new Set<string>();

  for (const commandsDir of [PACKAGED_COMMANDS_DIR, getCommandsDir()]) {
    if (!existsSync(commandsDir)) {
      continue;
    }

    try {
      for (const file of readdirSync(commandsDir).filter(f => f.endsWith('.md'))) {
        commandNames.add(file.replace('.md', ''));
      }
    } catch (error) {
      console.error(`Error listing commands in ${commandsDir}:`, error);
    }
  }

  return Array.from(commandNames)
    .map(name => getCommand(name))
    .filter((c): c is CommandInfo => c !== null);
}

/**
 * List available command names
 * @deprecated Commands module exports are deprecated. Removed in the next major; see docs/MIGRATION.md.
 */
export function listCommands(): string[] {
  return getAllCommands().map(c => c.name);
}

/**
 * Expand a command template with arguments
 *
 * @param name - Command name (without leading slash)
 * @param args - Arguments to substitute for $ARGUMENTS
 * @returns Expanded command ready for SDK query
 *
 * @example
 * ```typescript
 * import { expandCommand } from 'oh-my-claudecode';
 *
 * const prompt = expandCommand('ralph', 'Build a REST API');
 * // Returns the full ralph template with "Build a REST API" substituted
 * ```
 * @deprecated Commands module exports are deprecated. Removed in the next major; see docs/MIGRATION.md.
 */
export function expandCommand(name: string, args: string = ''): ExpandedCommand | null {
  const command = getCommand(name);

  if (!command) {
    return null;
  }

  // Replace $ARGUMENTS placeholder with actual arguments
  const prompt = command.template.replace(/\$ARGUMENTS/g, () => args);

  return {
    name,
    prompt: prompt.trim(),
    description: command.description
  };
}

/**
 * Expand a command and return just the prompt string
 * Convenience function for direct use with SDK query
 * This is a Node.js library helper for programmatic Agent SDK usage;
 * it does not invoke Claude Code slash commands or require the VS Code extension.
 *
 * @example
 * ```typescript
 * import { expandCommandPrompt } from 'oh-my-claudecode';
 * import { query } from '@anthropic-ai/claude-agent-sdk';
 *
 * const prompt = expandCommandPrompt('team', 'Refactor the auth module');
 *
 * for await (const msg of query({ prompt })) {
 *   console.log(msg);
 * }
 * ```
 * @deprecated Commands module exports are deprecated. Removed in the next major; see docs/MIGRATION.md.
 */
export function expandCommandPrompt(name: string, args: string = ''): string | null {
  const expanded = expandCommand(name, args);
  return expanded ? expanded.prompt : null;
}

/**
 * Check if a command exists
 * @deprecated Commands module exports are deprecated. Removed in the next major; see docs/MIGRATION.md.
 */
export function commandExists(name: string): boolean {
  return getCommand(name) !== null;
}

/**
 * Batch expand multiple commands
 * @deprecated Commands module exports are deprecated. Removed in the next major; see docs/MIGRATION.md.
 */
export function expandCommands(commands: Array<{ name: string; args?: string }>): ExpandedCommand[] {
  return commands
    .map(({ name, args }) => expandCommand(name, args))
    .filter((c): c is ExpandedCommand => c !== null);
}
