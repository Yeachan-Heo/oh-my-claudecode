/**
 * `omc acp` - ACP client for external coding agents (off unless OMC_ACP=1), and `omc acp agent`,
 * which serves OMC to an editor (off unless OMC_ACP_AGENT=1).
 *
 * Thin CLI adapter: the protocol lives in src/acp/.
 */
import { resolve } from 'node:path';
import { Command } from 'commander';
import type { AcpAgentCommandOptions } from '../../acp/agent/command.js';
import { getRuntimePackageVersion } from '../../lib/version.js';
import { assertAcpEnabled, assertAgentAllowed, externalAliasBlocked, loadAcpConfig, resolveAgentSpec } from '../../acp/config.js';
import { permissionContext } from '../../acp/permissions.js';
import { sendControl } from '../../acp/control.js';
import { runAcpTurn } from '../../acp/turn.js';
import { probeAdapter, reapOrphans } from '../../acp/doctor.js';
import { loginReport } from '../../acp/credentials.js';
import { isTurnOwnerAlive, listSessions, resolveSessionTarget, saveSessionIn, touch } from '../../acp/registry.js';
import { AcpError } from '../../acp/jsonrpc.js';

/** Exit code of a turn that was cancelled (SIGINT convention). */
const EXIT_CANCELLED = 130;

/**
 * Prints an ACP failure as one line on stderr and sets exit code 1. Returns false for any other error, which the caller keeps.
 * Every async `omc acp` action rejects with AcpError on a failure; the CLI entry hands those rejections here.
 */
export function reportAcpError(error: unknown): boolean {
  if (!(error instanceof AcpError)) return false;
  console.error(`${error.code}: ${error.message}`);
  process.exitCode = 1;
  return true;
}

interface SpawnOptions {
  cwd: string;
  task: string;
  mode: string;
  label?: string;
  resume?: string;
  model?: string;
  timeout?: string;
}

/** --timeout in seconds: a positive number, otherwise ACP_CONFIG_INVALID (a typo must not mean no limit). */
function turnTimeoutMs(timeout: string | undefined): number | undefined {
  if (timeout === undefined) return undefined;
  const seconds = Number(timeout);
  if (timeout.trim() === '' || !Number.isFinite(seconds) || seconds <= 0) {
    throw new AcpError('ACP_CONFIG_INVALID', `--timeout must be a positive number of seconds, got "${timeout}"`);
  }
  return Math.round(seconds * 1000);
}

async function spawnTurn(alias: string | undefined, options: SpawnOptions): Promise<void> {
  assertAcpEnabled();
  if (options.mode !== 'run' && options.mode !== 'session') {
    throw new AcpError('ACP_CONFIG_INVALID', `--mode must be run or session, got "${options.mode}"`);
  }
  const cwd = resolve(options.cwd);
  const config = loadAcpConfig(cwd);
  const resumed = options.resume === undefined ? undefined : resolveSessionTarget(cwd, options.resume);
  const agentAlias = alias ?? resumed?.alias;
  if (agentAlias === undefined) throw new AcpError('ACP_UNKNOWN_AGENT', 'name an agent alias, or resume a session that has one');
  assertAgentAllowed(agentAlias, cwd);
  const timeoutMs = turnTimeoutMs(options.timeout);
  const result = await runAcpTurn({
    alias: agentAlias,
    spec: resolveAgentSpec(config, agentAlias),
    cwd,
    task: options.task,
    permission: permissionContext(config, resumed !== undefined || options.mode === 'session'),
    mode: resumed ? 'session' : (options.mode as 'run' | 'session'),
    ...(options.label ? { label: options.label } : {}),
    ...(resumed ? { resume: resumed } : {}),
    ...(options.model ? { model: options.model } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  });
  console.log(result.text);
  if (result.stopReason === 'cancelled') process.exitCode = EXIT_CANCELLED;
}

export function acpCommand(): Command {
  const command = new Command('acp');
  command.description('ACP client for external coding agents (OMC_ACP=1); `agent` serves OMC to an editor (OMC_ACP_AGENT=1)');

  command
    .command('run <alias>')
    .description('Run one prompt on a configured ACP agent and print the reply')
    .requiredOption('--cwd <dir>', 'Working directory for the agent session')
    .requiredOption('--task <text>', 'Prompt text')
    .option('--model <id>', 'Model to select on the agent')
    .option('--timeout <seconds>', 'Cancel the turn after this many seconds')
    .action((alias: string, options: SpawnOptions) => spawnTurn(alias, { ...options, mode: 'run' }));

  command
    .command('spawn [alias]')
    .description('Start a turn: --mode run is one-shot, --mode session keeps a session that --resume continues')
    .option('--cwd <dir>', 'Working directory for the agent session', process.cwd())
    .requiredOption('--task <text>', 'Prompt text')
    .option('--mode <mode>', 'run (one-shot) or session (persistent)', 'run')
    .option('--label <label>', 'Name of a new session, usable as a target')
    .option('--resume <target>', 'Continue this session: its id, its label, or the last session of the project')
    .option('--model <id>', 'Model to select on the agent')
    .option('--timeout <seconds>', 'Cancel the turn after this many seconds')
    .action((alias: string | undefined, options: SpawnOptions) => spawnTurn(alias, options));

  command
    .command('status [target]')
    .description('Print the record of a run or session')
    .option('--cwd <dir>', 'Project directory', process.cwd())
    .action((target: string | undefined, options: { cwd: string }) => {
      assertAcpEnabled();
      console.log(JSON.stringify(resolveSessionTarget(options.cwd, target), null, 2));
    });

  command
    .command('agent')
    .description('Serve OMC to an editor over ACP on stdio (requires OMC_ACP_AGENT=1)')
    .option('--status', 'Print the ACP status envelope and exit')
    .option('--check', 'Check the SDK, the claude binary on PATH and the login, then exit')
    .option('--json', 'Print --status or --check as JSON')
    .option('--profile <name>', 'Model profile of the sessions: its main model, permissionMode and role')
    .option('--graph <file>', 'Graph descriptor (JSON): each prompt runs it once and answers with the output of its last node')
    .version(getRuntimePackageVersion(), '-V, --version', 'Print the OMC version and exit')
    .action(async (options: AcpAgentCommandOptions) => {
      // Loaded here, not at the top: the SDK and the session factory must not load for every omc command.
      const { runAcpAgentCommand } = await import('../../acp/agent/command.js');
      await runAcpAgentCommand(options);
    });

  command
    .command('sessions')
    .description('List the runs and sessions of the project, most recent first')
    .option('--cwd <dir>', 'Project directory', process.cwd())
    .action((options: { cwd: string }) => {
      assertAcpEnabled();
      for (const record of listSessions(options.cwd)) {
        console.log([record.id, record.status, record.label ?? '-', record.alias, record.updatedAt].join('\t'));
      }
    });

  command
    .command('steer [target]')
    .description('Queue an instruction for the next prompt of a running session turn')
    .requiredOption('--message <text>', 'Instruction text')
    .option('--cwd <dir>', 'Project directory', process.cwd())
    .action(async (target: string | undefined, options: { cwd: string; message: string }) => {
      assertAcpEnabled();
      const record = resolveSessionTarget(options.cwd, target);
      await sendControl(record.controlEndpoint, { op: 'steer', text: options.message }, record.id);
      console.log(`queued for ${record.id}`);
    });

  command
    .command('cancel [target]')
    .description('Cancel the running turn of a session')
    .option('--cwd <dir>', 'Project directory', process.cwd())
    .action(async (target: string | undefined, options: { cwd: string }) => {
      assertAcpEnabled();
      const record = resolveSessionTarget(options.cwd, target);
      await sendControl(record.controlEndpoint, { op: 'cancel' }, record.id);
      console.log(`cancel sent to ${record.id}`);
    });

  command
    .command('close [target]')
    .description('Close a session: a running turn is cancelled and the session cannot be resumed')
    .option('--cwd <dir>', 'Project directory', process.cwd())
    .option('--strict', 'Exit with code 1 instead of warning when a one-shot run is still going')
    .action(async (target: string | undefined, options: { cwd: string; strict?: boolean }) => {
      assertAcpEnabled();
      const record = resolveSessionTarget(options.cwd, target);
      const cwd = resolve(options.cwd);
      // A one-shot run takes no cancel: a record closed here would hide a run that still works, also from `doctor --reap`.
      // A run record that `spawn --resume` continues has a control endpoint and takes the cancel as a session does.
      const takesCancel = record.mode === 'session' || record.controlEndpoint !== undefined;
      if (!takesCancel && record.status === 'running' && isTurnOwnerAlive(cwd, record)) {
        const howToStop = record.team_worker !== undefined
          ? `It is the team worker ${record.team_worker}: Ctrl-C in its pane ends its turn, and Ctrl-C without a turn ends the worker. ` +
            'If the pane is gone, check that the pid still belongs to omc: it may be another process by now.'
          : 'Ctrl-C in its terminal stops it; ' +
            'a run in the background stops when that process gets SIGTERM: check first that the pid still belongs to omc. ' +
            'On Windows wait for its end instead: there the signal ends omc only, and the agent can go on. ' +
            'A run of the acp_run tool has no terminal: that process is the MCP server, and the run ends by itself or at its timeout.';
        console.error(`${record.id} is not closed: its run is still going (pid ${record.ownerPid}). ${howToStop}`);
        if (options.strict) process.exitCode = 1;
        return;
      }
      // Closed first: the turn that ends after the cancel keeps the record closed. It is saved in this project's directory, the one it was found in.
      saveSessionIn(cwd, touch({ ...record, cwd, status: 'closed' }));
      if (record.status === 'running' && takesCancel) {
        try {
          await sendControl(record.controlEndpoint, { op: 'cancel' }, record.id);
        } catch (error) {
          // No endpoint (a turn started by an older omc) or no listener: if the owner still runs, the turn is still running.
          if (isTurnOwnerAlive(cwd, record)) {
            const reason = error instanceof Error ? error.message : String(error);
            console.error(`${record.id} is closed, but its running turn (pid ${record.ownerPid}) did not take the cancel: ${reason}`);
            process.exitCode = 1;
            return;
          }
        }
      }
      console.log(`closed ${record.id}`);
    });

  command
    .command('doctor [alias]')
    .description('Show the adapter command of each agent alias, its --version, and which session a target resolves to')
    .option('--cwd <dir>', 'Project directory', process.cwd())
    .option('--reap', 'Only stop the adapters of orphaned records (owner gone, not updated for 15 minutes); works without OMC_ACP')
    .action(async (alias: string | undefined, options: { cwd: string; reap?: boolean }) => {
      // Reaping only stops the adapters of records already saved and starts nothing, so it runs without the switch.
      if (options.reap) {
        const { reaped, unstopped } = await reapOrphans(options.cwd);
        console.log(`reaped: ${reaped.length > 0 ? reaped.join(', ') : 'none'}`);
        for (const entry of unstopped) {
          console.log(`closed, adapter not stopped (pid ${entry.pid}): ${entry.id}`);
        }
        return;
      }
      assertAcpEnabled();
      const config = loadAcpConfig(options.cwd);
      // Without a name, doctor probes the defaults and the user config only: a project alias runs only when it is named.
      const aliases = alias === undefined ? Object.keys(config.agents).filter((name) => !config.projectAliases.includes(name)) : [alias];
      if (alias === undefined) {
        for (const name of config.projectAliases) console.log(`${name}: from the project .omc/config.json, not probed without its name`);
      }
      for (const name of aliases) {
        if (externalAliasBlocked(name, resolve(options.cwd))) {
          console.log(`${name}: blocked by security policy (disableExternalLLM); not probed`);
          continue;
        }
        const spec = resolveAgentSpec(config, name);
        console.log(`${name}: ${[spec.command, ...spec.args].join(' ')}`);
        console.log(`  --version: ${await probeAdapter(spec)}`);
        for (const line of loginReport({ alias: name })) console.log(line);
      }
      try {
        const record = resolveSessionTarget(options.cwd);
        console.log(`target: ${record.id} (${record.status})`);
      } catch (error) {
        console.log(`target: ${error instanceof Error ? error.message : String(error)}`);
      }
    });

  return command;
}
