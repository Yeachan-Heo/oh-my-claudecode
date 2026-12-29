/**
 * mcp-filter command - stdio proxy that applies the MCP payload filter to one
 * MCP server. Filtering needs OMC_MCP_PAYLOAD_FILTER=1 and a non-empty term list
 * in the config file; otherwise the proxy forwards traffic unchanged.
 *
 *   omc mcp-filter [--config <file>] -- <server command> [args...]
 */
import { Command } from 'commander';
export declare function mcpFilterCommand(): Command;
