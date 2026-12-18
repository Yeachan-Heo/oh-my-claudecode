/**
 * `omc connectors` - read-only source routing for content and ops work, behind OMC_CONNECTORS=1.
 *
 * Ported in part from loopx value-connectors (Apache-2.0):
 * loopx/capabilities/value_connectors/docs/agent-reach-ops-source-map.md.
 * Every command returns a CommandResult; the commander action prints it and sets the exit code.
 * Exit codes: 0 done, 1 refused or invalid input, 2 switch off or a required binary is missing.
 */

import { Command } from 'commander';
import { join } from 'node:path';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { runAgentReachDoctor } from '../../connectors/agent-reach.js';
import { routeBoundary, routeGate } from '../../connectors/routes.js';

export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

const SWITCH = 'OMC_CONNECTORS';

function ok(stdout: string): CommandResult {
  return { exitCode: 0, stdout, stderr: '' };
}

function fail(stderr: string, exitCode = 1): CommandResult {
  return { exitCode, stdout: '', stderr: `${stderr}\n` };
}

/** The switch check every command runs first: nothing is read or written while the switch is off. */
function switchOffResult(env: NodeJS.ProcessEnv): CommandResult | null {
  if (env[SWITCH] === '1') return null;
  return fail(`omc connectors is off: set ${SWITCH}=1 to use it.`, 2);
}

/** The connectors directory under the OMC state root: cards, cursors, audit and consent live here. */
export function connectorsRoot(env: NodeJS.ProcessEnv): string {
  return join(getOmcRoot(undefined, env), 'connectors');
}

const READY_STATUSES = new Set(['ready', 'search_ready']);

export interface InstallCheckRoute {
  channel: string;
  status: string;
  ready: boolean;
  boundary: string;
  gate: string | null;
}

export async function installCheck(options: { json?: boolean; env?: NodeJS.ProcessEnv }): Promise<CommandResult> {
  const env = options.env ?? process.env;
  const off = switchOffResult(env);
  if (off) return off;
  const doctor = await runAgentReachDoctor(env);
  if (doctor.kind === 'missing') {
    return fail(
      'agent-reach is not on PATH. Install Agent-Reach, then run `agent-reach doctor --json` to see its routes.',
      2,
    );
  }
  if (doctor.kind === 'error') return fail(doctor.message);
  const routes: InstallCheckRoute[] = doctor.channels.map((row) => {
    const boundary = routeBoundary(row.channel);
    return {
      channel: row.channel,
      status: row.status,
      ready: READY_STATUSES.has(row.status) && boundary !== 'forbidden',
      boundary,
      gate: routeGate(boundary, row.status),
    };
  });
  if (options.json) return ok(`${JSON.stringify({ ok: true, routes }, null, 2)}\n`);
  const lines = routes.map(
    (route) => `${route.channel.padEnd(12)} ${route.status.padEnd(14)} ${route.boundary.padEnd(20)} ${route.ready ? 'ready' : 'not ready'}${route.gate ? `  gate: ${route.gate}` : ''}`,
  );
  return ok(`${lines.join('\n')}\n`);
}

export function connectorsCommand(): Command {
  const cmd = new Command('connectors').description(
    `Read-only source routing for ops work (requires ${SWITCH}=1)`,
  );
  cmd
    .command('install-check')
    .description('Show Agent-Reach routes, their readiness and gates')
    .option('--json', 'Output as JSON')
    .action(async (options: { json?: boolean }) => {
      const result = await installCheck(options);
      process.stdout.write(result.stdout);
      process.stderr.write(result.stderr);
      process.exitCode = result.exitCode;
    });
  return cmd;
}
