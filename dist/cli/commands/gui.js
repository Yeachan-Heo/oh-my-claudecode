/**
 * `omc gui` - desktop control through the qwen-cua-driver MCP server (opt-in OMC_COMPUTER=1).
 *
 * `omc gui install` adds the driver to the OMC MCP registry, which syncs it to Claude and Codex.
 * The driver starts with its promptless `standard` permission mode, the default described in
 * qwen-code packages/cua-driver/README.md ("Permission modes").
 */
import { Command } from 'commander';
import chalk from 'chalk';
import { isDeepStrictEqual } from 'util';
import { addUnifiedMcpRegistryEntry, getUnifiedMcpRegistryEntry, getUnifiedMcpTargetMismatches } from '../../installer/mcp-registry.js';
const DRIVER_SERVER_NAME = 'qwen-cua-driver';
function driverEntry() {
    return {
        command: 'qwen-cua-driver',
        args: ['mcp'],
        env: { CUA_DRIVER_PERMISSION_MODE: 'standard' },
    };
}
/**
 * Adds the driver to the OMC registry; returns the exit code. Refuses unless OMC_COMPUTER is exactly 1.
 * An entry already under this name that differs from the default, in the OMC registry or in the Claude or Codex MCP config,
 * is kept, and the command refuses. An identical entry does not refuse.
 */
export function runGuiInstall() {
    if (process.env.OMC_COMPUTER !== '1') {
        console.error(chalk.red('Error: computer use is off. Set OMC_COMPUTER=1 to add the qwen-cua-driver MCP server; nothing was added.'));
        return 1;
    }
    try {
        const existing = getUnifiedMcpRegistryEntry(DRIVER_SERVER_NAME);
        if (existing !== undefined && !isDeepStrictEqual(existing, driverEntry())) {
            console.error(chalk.red(`Error: ${DRIVER_SERVER_NAME} already has a different entry in the OMC MCP registry; nothing was changed. Edit the registry file to replace it.`));
            return 1;
        }
        const differing = getUnifiedMcpTargetMismatches(DRIVER_SERVER_NAME, driverEntry());
        if (differing.length > 0) {
            console.error(chalk.red(`Error: ${DRIVER_SERVER_NAME} already has a different entry in the ${differing.join(' and ')} MCP config; nothing was changed. Edit or remove that entry to install the driver.`));
            return 1;
        }
        const sync = addUnifiedMcpRegistryEntry(DRIVER_SERVER_NAME, driverEntry());
        if (sync.unreadablePaths.length > 0) {
            console.error(chalk.red(`Error: ${DRIVER_SERVER_NAME} is in the OMC MCP registry (${sync.registryPath}), but these config files are not readable JSON and were left unchanged: ${sync.unreadablePaths.join(', ')}`));
            return 1;
        }
        // A manual [mcp_servers.<name>] table in Codex that the registry entry does not match is kept and not synced: reported here, exit 1.
        // A table whose entry differs, or that holds a key the registry does not model, is refused earlier as a different entry.
        if (sync.codexSkippedNames.includes(DRIVER_SERVER_NAME)) {
            console.log(`Added ${DRIVER_SERVER_NAME} to the OMC MCP registry (${sync.registryPath}), but NOT synced to:`);
            console.error(chalk.red(`  ${sync.codexConfigPath}: manual [mcp_servers.${DRIVER_SERVER_NAME}] table kept, no entry written`));
            return 1;
        }
        console.log(`Added ${DRIVER_SERVER_NAME} to the OMC MCP registry (${sync.registryPath}) and synced Claude and Codex config.`);
        return 0;
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(chalk.red(`Error: ${message}`));
        return 1;
    }
}
export function guiCommand() {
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
