/**
 * mcp-filter command - stdio proxy that applies the MCP payload filter to one
 * MCP server. Filtering needs OMC_MCP_PAYLOAD_FILTER=1 and a non-empty term list
 * in the config file; otherwise the proxy forwards traffic unchanged.
 *
 *   omc mcp-filter [--config <file>] -- <server command> [args...]
 */
import { existsSync } from 'fs';
import { Command } from 'commander';
import { defaultMcpPayloadFilterCandidates, loadMcpPayloadFilterMatcher, } from '../features/mcp-payload-filter/config.js';
import { runMcpPayloadFilterProxy } from '../features/mcp-payload-filter/proxy.js';
export function mcpFilterCommand() {
    return new Command('mcp-filter')
        .description('Run an MCP stdio server behind the payload filter (opt-in via OMC_MCP_PAYLOAD_FILTER=1)')
        .option('--config <file>', 'filter config file (default: mcp-payload-filter.json in the OMC config directory)')
        .argument('<command...>', 'MCP server command and its arguments, after --')
        .action(async (command, options) => {
        const candidates = options.config !== undefined ? [options.config] : defaultMcpPayloadFilterCandidates();
        if (!candidates.some((candidate) => existsSync(candidate))) {
            if (options.config !== undefined) {
                console.error(`Error: config file not found: ${options.config}`);
                process.exitCode = 2;
                return;
            }
            if (process.env.OMC_MCP_PAYLOAD_FILTER === '1') {
                console.error('mcp-filter: OMC_MCP_PAYLOAD_FILTER=1 but no filter config file exists; forwarding traffic unfiltered.');
            }
        }
        let matcher;
        try {
            matcher = loadMcpPayloadFilterMatcher({
                candidates,
                env: process.env,
                onNotice: (message) => console.error(`mcp-filter: ${message}`),
            });
        }
        catch (error) {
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
