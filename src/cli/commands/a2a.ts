/**
 * `omc a2a`: remote A2A agents. The logic lives in src/a2a/commands.ts; this file
 * only maps the commander arguments onto it. Every command refuses while
 * OMC_A2A is not 1.
 */

import { Command } from 'commander';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import { claudeCore } from '../../a2a/core.js';
import { decideHeldTask, startA2aServer } from '../../a2a/server.js';
import { TaskStore, tasksFileOf } from '../../a2a/tasks.js';
import {
  A2A_PEERS_SWITCH_MESSAGE,
  A2A_SWITCH_MESSAGE,
  a2aPeersSwitchOn,
  a2aSwitchOn,
  addPeerCommand,
  discoverAgent,
  identityCommand,
  knockCommand,
  listAgents,
  listPeersCommand,
  loginAgent,
  setAgentEnabledByName,
  setPeerStatusCommand,
  showAgent,
  type A2aCommandContext,
} from '../../a2a/commands.js';

/**
 * Writes C0 and C1 control characters, ESC and DEL as \xNN, so a held message cannot hide or rewrite what the owner reads before
 * approving it. Newline and tab stay as they are.
 */
function visibleControls(text: string): string {
  let out = '';
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const control = (code < 0x20 && code !== 0x09 && code !== 0x0a) || (code >= 0x7f && code <= 0x9f);
    out += control ? `\\x${code.toString(16).padStart(2, '0')}` : char;
  }
  return out;
}

function commandContext(): A2aCommandContext {
  return {
    cwd: process.cwd(),
    env: process.env,
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  };
}

export function a2aCommand(): Command {
  const cmd = new Command('a2a');
  cmd.description('Remote A2A agents (off unless OMC_A2A=1)');

  const agents = cmd
    .command('agents')
    .description('List, show, enable and disable configured remote agents');

  agents
    .command('list')
    .description('List configured remote agents with their source and state')
    .action(async () => {
      process.exitCode = await listAgents(commandContext());
    });

  agents
    .command('show <name>')
    .description('Show one remote agent; the auth value is never printed')
    .action(async (name: string) => {
      process.exitCode = await showAgent(commandContext(), name);
    });

  agents
    .command('enable <name>')
    .description('Set enabled to true in the file that defines the agent')
    .action(async (name: string) => {
      process.exitCode = await setAgentEnabledByName(commandContext(), name, true);
    });

  agents
    .command('disable <name>')
    .description('Set enabled to false in the file that defines the agent')
    .action(async (name: string) => {
      process.exitCode = await setAgentEnabledByName(commandContext(), name, false);
    });

  cmd
    .command('login <name>')
    .description('Sign in to an oauth remote agent in the browser; the tokens are stored with mode 0600')
    .action(async (name: string) => {
      process.exitCode = await loginAgent(commandContext(), name);
    });

  cmd
    .command('discover <url>')
    .description('Fetch an agent card and print its name and RPC methods; --add stores it in the user file')
    .option('--add <name>', 'store the agent in the user file under this name')
    .addHelpText('after', `
Examples:
  $ omc a2a discover https://example.com/.well-known/agent.json
  $ omc a2a discover https://example.com/.well-known/agent.json --add partner`)
    .action(async (url: string, options: { add?: string }) => {
      process.exitCode = await discoverAgent(commandContext(), url, options.add);
    });

  cmd
    .command('id')
    .description('Print this instance\'s peer card; creates the identity on first use (needs OMC_A2A_PEERS=1)')
    .option('--name <name>', 'peer name, [a-z0-9_-]+ (default omc; set on first use only)')
    .option('--address <url>', 'address other peers reach this instance at (set on first use only)')
    .action(async (options: { name?: string; address?: string }) => {
      process.exitCode = await identityCommand(commandContext(), options);
    });

  const peers = cmd
    .command('peers')
    .description('Peers allowed to reach this instance (needs OMC_A2A_PEERS=1)');

  peers
    .command('add <card>')
    .description('Add a peer from its omc-a2a:// card; it stays pending until accepted')
    .action(async (card: string) => {
      process.exitCode = await addPeerCommand(commandContext(), card);
    });

  peers
    .command('accept <name>')
    .description('Accept a pending or revoked peer')
    .action(async (name: string) => {
      process.exitCode = await setPeerStatusCommand(commandContext(), name, 'accepted');
    });

  peers
    .command('revoke <name>')
    .description('Revoke a peer; the change applies to the next request')
    .action(async (name: string) => {
      process.exitCode = await setPeerStatusCommand(commandContext(), name, 'revoked');
    });

  peers
    .command('list')
    .description('List peers with their status and address')
    .action(async () => {
      process.exitCode = await listPeersCommand(commandContext());
    });

  cmd
    .command('knock <address>')
    .description('Ask another instance to accept this one; prints each answer and waits until its owner decides (needs OMC_A2A_PEERS=1)')
    .action(async (address: string) => {
      process.exitCode = await knockCommand(commandContext(), address);
    });

  const tasks = cmd
    .command('tasks')
    .description('Tasks from remote peers; a message the guard held waits here for the owner (needs OMC_A2A=1)');

  tasks
    .command('list')
    .description('List tasks with their state; the text of a held message is printed under its task')
    .action(() => {
      const ctx = commandContext();
      if (!a2aSwitchOn(ctx.env)) {
        ctx.err(A2A_SWITCH_MESSAGE);
        process.exitCode = 1;
        return;
      }
      for (const task of new TaskStore(tasksFileOf(getGlobalOmcStatePath('a2a'))).list()) {
        ctx.out(`${task.taskId} ${task.state} ${task.peer} ${task.updatedAt}`);
        if (task.message !== undefined) ctx.out(visibleControls(task.message).split('\n').map((line) => `  ${line}`).join('\n'));
      }
    });

  for (const decision of ['approve', 'reject'] as const) {
    tasks
      .command(`${decision} <taskId>`)
      .description(
        decision === 'approve'
          ? 'Run a held message now; its reply goes through the guard before it is kept'
          : 'Cancel a held message; the peer sees the task as canceled',
      )
      .action(async (taskId: string) => {
        const ctx = commandContext();
        if (!a2aSwitchOn(ctx.env)) {
          ctx.err(A2A_SWITCH_MESSAGE);
          process.exitCode = 1;
          return;
        }
        try {
          const task = await decideHeldTask({
            stateDir: getGlobalOmcStatePath('a2a'),
            core: claudeCore(ctx.env),
            env: ctx.env,
            taskId,
            approve: decision === 'approve',
          });
          ctx.out(`task ${task.taskId} is ${task.state}`);
          if (task.state === 'failed') {
            ctx.err(`the run failed: ${task.note ?? 'no reason recorded'}; the held message stays, so approve can run it again`);
            process.exitCode = 1;
          }
        } catch (error) {
          ctx.err(`${decision} failed: ${error instanceof Error ? error.message : String(error)}`);
          process.exitCode = 1;
        }
      });
  }

  cmd
    .command('serve')
    .description('Answer accepted peers on loopback with one isolated claude -p run per message (needs OMC_A2A_PEERS=1)')
    .option('--port <port>', 'port to listen on; 0 picks a free one', '7676')
    .option('--host <host>', 'address to bind; only loopback is accepted', '127.0.0.1')
    .action(async (options: { port: string; host: string }) => {
      const ctx = commandContext();
      if (!a2aPeersSwitchOn(ctx.env)) {
        ctx.err(A2A_PEERS_SWITCH_MESSAGE);
        process.exitCode = 1;
        return;
      }
      const port = Number(options.port);
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        ctx.err('--port must be a whole number from 0 to 65535');
        process.exitCode = 1;
        return;
      }
      try {
        const server = await startA2aServer({
          stateDir: getGlobalOmcStatePath('a2a'),
          core: claudeCore(ctx.env),
          env: ctx.env,
          port,
          host: options.host,
        });
        ctx.out(`omc a2a listening on ${server.url}`);
      } catch (error) {
        ctx.err(`serve failed: ${error instanceof Error ? error.message : String(error)}`);
        process.exitCode = 1;
      }
    });

  return cmd;
}
