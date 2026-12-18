/**
 * mcp-filter command - stdio proxy that applies the MCP payload filter to one
 * MCP server. Filtering needs OMC_MCP_PAYLOAD_FILTER=1 and a non-empty term list
 * in the config file; otherwise the proxy forwards traffic unchanged.
 *
 *   omc mcp-filter [--config <file>] -- <server command> [args...]
 */

import { Command } from 'commander';
import {
  defaultMcpPayloadFilterCandidates,
  loadMcpPayloadFilterMatcher,
} from '../features/mcp-payload-filter/config.js';
import { runMcpPayloadFilterProxy } from '../features/mcp-payload-filter/proxy.js';

export function mcpFilterCommand(): Command {
  return new Command('mcp-filter')
    .description('Run an MCP stdio server behind the payload filter (opt-in via OMC_MCP_PAYLOAD_FILTER=1)')
    .option('--config <file>', 'filter config file (default: mcp-payload-filter.json in the OMC config directory)')
    .argument('<command...>', 'MCP server command and its arguments, after --')
    .action(async (command: string[], options: { config?: string }) => {
      let matcher;
      try {
        matcher = loadMcpPayloadFilterMatcher({
          candidates: options.config !== undefined ? [options.config] : defaultMcpPayloadFilterCandidates(),
          env: process.env,
        });
      } catch (error) {
        console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 2;
        return;
      }
      process.exitCode = await runMcpPayloadFilterProxy({
        command: command[0],
        args: command.slice(1),
        matcher,
        input: process.stdin,
        output: process.stdout,
        errorOutput: process.stderr,
      });
    });
}
