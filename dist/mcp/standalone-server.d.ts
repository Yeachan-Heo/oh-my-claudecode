#!/usr/bin/env node
/**
 * Standalone MCP Server for OMC Tools
 *
 * This server exposes LSP, AST, and Python REPL tools via stdio transport
 * for discovery by Claude Code's MCP management system.
 *
 * Usage: node dist/mcp/standalone-server.js
 *
 * The SDK 1.x path is the default. OMC_MCP_SDK=2 serves the same tools on the SDK 2.x (src/mcp/sdk2/server.ts).
 */
export {};
