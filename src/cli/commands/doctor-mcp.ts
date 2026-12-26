/**
 * `omc doctor mcp` - list the MCP servers of the current directory as `claude mcp list` reports them.
 *
 * The list is read now and stored for the current directory, the same record that the SessionStart notice reads there
 * (OMC_MCP_HEALTH=1). Exit code 1 when a server listed in `mcp.required` is not connected, when the config cannot be read,
 * or when the list cannot be read at all; other failed servers are shown as warnings and keep the exit code at 0.
 */

import { join, resolve } from 'path';
import { getClaudeConfigDir } from '../../utils/config-dir.js';
import { readRequiredServers, refreshMcpHealth } from '../../../scripts/lib/mcp-health.mjs';

// Registered by the removed browser skill (user scope). It cannot start, so the check names the command that removes it.
const ORPHAN_BROWSER_SERVER = 'omc-browser';

interface DoctorRow {
  name: string;
  status: string;
  required: boolean;
}

// Server names come from the project's .mcp.json, which may hold terminal control sequences.
function printable(text: string): string {
  return text.replace(/\p{Cc}/gu, '?');
}

/** The rows of the table: each server the list names, then each required server the list does not name. */
function rowsOf(servers: Array<{ name: string; status: string }>, required: string[]): DoctorRow[] {
  const listed = new Set(servers.map((server) => server.name));
  return [
    ...servers.map((server) => ({ name: server.name, status: server.status, required: required.includes(server.name) })),
    ...required.filter((name) => !listed.has(name)).map((name) => ({ name, status: 'not listed', required: true })),
  ];
}

/** Runs the check for cwd and prints the table. Returns the exit code: 0, or 1 for a required server that is not connected or no list. */
export function doctorMcpCommand(cwd: string = process.cwd()): number {
  let required: string[];
  try {
    required = readRequiredServers(join(getClaudeConfigDir(), '.omc-config.json'));
  } catch (error) {
    console.error(`[OMC] cannot read the OMC config (invalid JSON, or mcp.required is not a list of server names): ${(error as Error).message}`);
    return 1;
  }
  let health: ReturnType<typeof refreshMcpHealth> = null;
  try {
    health = refreshMcpHealth(cwd);
  } catch {
    health = null;
  }
  if (health === null) {
    console.error('[OMC] claude mcp list did not return a server list: check that the claude CLI is on PATH, can run in the current directory, and answers before the refresh time limit.');
    return 1;
  }

  const rows = rowsOf(health.servers, required);
  console.log(`MCP servers in ${resolve(cwd)} (checked ${health.checkedAt}):`);
  if (rows.length === 0) {
    console.log('  no MCP servers listed');
    return 0;
  }
  let exitCode = 0;
  for (const row of rows) {
    const connected = row.status === 'connected';
    if (row.required && !connected) exitCode = 1;
    const mark = connected ? 'ok  ' : 'warn';
    console.log(`  ${mark} ${row.status.padEnd(16)} ${printable(row.name)}${row.required ? '  (required)' : ''}`);
  }
  if (health.servers.some((server) => server.name === ORPHAN_BROWSER_SERVER)) {
    console.log(`  ${ORPHAN_BROWSER_SERVER} is left over from the removed browser skill; remove it with: claude mcp remove --scope user ${ORPHAN_BROWSER_SERVER}`);
  }
  return exitCode;
}
