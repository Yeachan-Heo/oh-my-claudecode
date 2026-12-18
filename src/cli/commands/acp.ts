/**
 * `omc acp` - ACP client for external coding agents. Off unless OMC_ACP=1.
 *
 * Thin CLI adapter: the protocol lives in src/acp/.
 */
import { Command } from 'commander';
import { assertAcpEnabled, loadAcpConfig, resolveAgentSpec } from '../../acp/config.js';
import { runAcpTurn } from '../../acp/client.js';
import { permissionContext } from '../../acp/permissions.js';

export function acpCommand(): Command {
  const command = new Command('acp');
  command.description('ACP client for external coding agents (requires OMC_ACP=1)');

  command
    .command('run <alias>')
    .description('Run one prompt on a configured ACP agent and print the reply')
    .requiredOption('--cwd <dir>', 'Working directory for the agent session')
    .requiredOption('--task <text>', 'Prompt text')
    .option('--model <id>', 'Model to select on the agent (session/set_model)')
    .option('--timeout <seconds>', 'Cancel the turn after this many seconds')
    .action(async (alias: string, options: { cwd: string; task: string; model?: string; timeout?: string }) => {
      assertAcpEnabled();
      const config = loadAcpConfig(options.cwd);
      const result = await runAcpTurn({
        spec: resolveAgentSpec(config, alias),
        cwd: options.cwd,
        task: options.task,
        permission: permissionContext(config, false),
        ...(options.model ? { model: options.model } : {}),
        ...(options.timeout ? { timeoutMs: Number(options.timeout) * 1000 } : {}),
      });
      console.log(result.text);
    });

  return command;
}
