/**
 * `omc mobile` - runs the mobile MCP server for device QA: enable, disable, doctor.
 *
 * The server is not copied. Claude Code starts a pinned npm package through npx,
 * and the entry is written by the same functions as `omc mcp add`
 * (src/cli/commands/mcp-registry.ts). Package source: qwen-code
 * packages/mobile-mcp, Apache-2.0.
 */

import { Command, Option } from 'commander';
import chalk from 'chalk';
import type { UnifiedMcpRegistryEntry } from '../../installer/mcp-registry.js';
import { hasMcpServer, removeMcpServer, writeMcpServer, type McpServerScope } from './mcp-registry.js';

const MOBILE_PACKAGE = '@qwen-code/mobile-mcp';
const MOBILE_PACKAGE_VERSION = '0.20.1';
const MOBILE_SERVER_NAME = 'mobile';
const COORDINATE_SPACE_ENV = 'MOBILE_MCP_COORDINATE_SPACE';

export interface MobileEnableOptions {
  scope?: McpServerScope;
  normalized?: boolean;
  force?: boolean;
}

export interface MobileDisableOptions {
  scope?: McpServerScope;
}

export type MobilePlatform = 'android' | 'ios';

export interface MobileDoctorOptions {
  platform?: MobilePlatform;
}

function mobileServerConfig(normalized: boolean): UnifiedMcpRegistryEntry {
  const config: UnifiedMcpRegistryEntry = {
    command: 'npx',
    args: ['-y', `${MOBILE_PACKAGE}@${MOBILE_PACKAGE_VERSION}`],
  };
  if (normalized) {
    config.env = { [COORDINATE_SPACE_ENV]: '1' };
  }
  return config;
}

function printFailure(error: unknown): number {
  console.error(chalk.red(`Error: ${error instanceof Error ? error.message : String(error)}`));
  return 1;
}

/** Adds the server to the scope; an existing entry is replaced only with --force. Returns the exit code. */
export async function runMobileEnable(options: MobileEnableOptions): Promise<number> {
  const scope = options.scope ?? 'project';
  try {
    if (hasMcpServer(scope, MOBILE_SERVER_NAME)) {
      if (!options.force) {
        throw new Error(`${MOBILE_SERVER_NAME} is already configured in the ${scope} scope; pass --force to replace it. Nothing was changed.`);
      }
      await removeMcpServer(scope, MOBILE_SERVER_NAME);
    }
    console.log(await writeMcpServer(scope, MOBILE_SERVER_NAME, mobileServerConfig(options.normalized ?? false)));
    if (scope === 'project') {
      console.log('Claude Code asks you to approve project servers from .mcp.json the first time it starts them.');
    }
    return 0;
  } catch (error) {
    return printFailure(error);
  }
}

/** Removes only the mobile entry from the scope; nothing to remove is not an error. Returns the exit code. */
export async function runMobileDisable(options: MobileDisableOptions): Promise<number> {
  const scope = options.scope ?? 'project';
  try {
    if (!hasMcpServer(scope, MOBILE_SERVER_NAME)) {
      console.log(`${MOBILE_SERVER_NAME} is not configured in the ${scope} scope; nothing to remove.`);
      return 0;
    }
    console.log(await removeMcpServer(scope, MOBILE_SERVER_NAME));
    return 0;
  } catch (error) {
    return printFailure(error);
  }
}

export function mobileCommand(): Command {
  const mobile = new Command('mobile').description('Device QA through the mobile MCP server (Android, iOS simulators)');

  mobile
    .command('enable')
    .description(`Add the mobile MCP server (${MOBILE_PACKAGE}@${MOBILE_PACKAGE_VERSION}, started with npx)`)
    .addOption(new Option('--scope <scope>', 'project: this project (.mcp.json, default); user: OMC MCP registry, synced to Claude and Codex').choices(['project', 'user']).default('project'))
    .option('--normalized', 'Use 0-1000 relative coordinates instead of device pixels')
    .option('--force', 'Replace an existing mobile entry in this scope')
    .action(async (options: MobileEnableOptions) => {
      process.exitCode = await runMobileEnable(options);
    });

  mobile
    .command('disable')
    .description('Remove the mobile MCP server from the scope')
    .addOption(new Option('--scope <scope>', 'project: this project (default); user: OMC MCP registry').choices(['project', 'user']).default('project'))
    .action(async (options: MobileDisableOptions) => {
      process.exitCode = await runMobileDisable(options);
    });

  return mobile;
}
