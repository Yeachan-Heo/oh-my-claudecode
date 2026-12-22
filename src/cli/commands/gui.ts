/**
 * `omc gui` - desktop control through the qwen-cua-driver MCP server (opt-in OMC_COMPUTER=1).
 *
 * `omc gui install` adds the driver to the OMC MCP registry, which syncs it to Claude and Codex.
 * The driver starts with its promptless `standard` permission mode, the default described in
 * qwen-code packages/cua-driver/README.md ("Permission modes").
 */

import { Command } from 'commander';
import chalk from 'chalk';
import { addUnifiedMcpRegistryEntry } from '../../installer/mcp-registry.js';

const DRIVER_SERVER_NAME = 'qwen-cua-driver';

/** Adds the driver to the OMC registry; returns the exit code. Refuses unless OMC_COMPUTER is exactly 1. */
export function runGuiInstall(): number {
  if (process.env.OMC_COMPUTER !== '1') {
    console.error(chalk.red('Error: computer use is off. Set OMC_COMPUTER=1 to add the qwen-cua-driver MCP server; nothing was added.'));
    return 1;
  }
  try {
    const sync = addUnifiedMcpRegistryEntry(DRIVER_SERVER_NAME, {
      command: 'qwen-cua-driver',
      args: ['mcp'],
      env: { CUA_DRIVER_PERMISSION_MODE: 'standard' },
    });
    if (sync.unreadablePaths.length > 0) {
      console.error(chalk.red(`Error: ${DRIVER_SERVER_NAME} is in the OMC MCP registry (${sync.registryPath}), but these config files are not readable JSON and were left unchanged: ${sync.unreadablePaths.join(', ')}`));
      return 1;
    }
    // A manual Codex table of the same name is kept, so the driver is not synced to Codex: reported as in mcp add.
    if (sync.codexSkippedNames.includes(DRIVER_SERVER_NAME)) {
      console.log(`Added ${DRIVER_SERVER_NAME} to the OMC MCP registry (${sync.registryPath}), but NOT synced to:`);
      console.error(chalk.red(`  ${sync.codexConfigPath}: manual [mcp_servers.${DRIVER_SERVER_NAME}] table kept, no entry written`));
      return 1;
    }
    console.log(`Added ${DRIVER_SERVER_NAME} to the OMC MCP registry (${sync.registryPath}) and synced Claude and Codex config.`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(chalk.red(`Error: ${message}`));
    return 1;
  }
}

export function guiCommand(): Command {
  const gui = new Command('gui').description('Desktop control through the qwen-cua-driver MCP server (needs OMC_COMPUTER=1)');

  gui
    .command('install')
    .description('Add the qwen-cua-driver MCP server to the OMC MCP registry')
    .addHelpText('after', `
Environment:
  OMC_COMPUTER   Must be 1; computer use is off by default`)
    .action(() => {
      process.exitCode = runGuiInstall();
    });

  return gui;
}
