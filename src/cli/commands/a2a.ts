/**
 * `omc a2a`: remote A2A agents. The logic lives in src/a2a/commands.ts; this file
 * only maps the commander arguments onto it. Every command refuses while
 * OMC_A2A is not 1.
 */

import { Command } from 'commander';
import {
  addPeerCommand,
  discoverAgent,
  identityCommand,
  listAgents,
  listPeersCommand,
  loginAgent,
  setAgentEnabledByName,
  setPeerStatusCommand,
  showAgent,
  type A2aCommandContext,
} from '../../a2a/commands.js';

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
    .option('--name <name>', 'peer name, [a-z0-9_-]+ (default omc-<12 hex digits of the key>; set on first use only)')
    .option('--address <url>', 'address other peers reach this instance at (set on first use only)')
    .action(async (options: { name?: string; address?: string }) => {
      process.exitCode = await identityCommand(commandContext(), options);
    });

  const peers = cmd
    .command('peers')
    .description('Peer trust records (needs OMC_A2A_PEERS=1); recorded only, no request path enforces them yet');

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
    .description('Revoke a peer; records the state only, no request path reads it yet')
    .action(async (name: string) => {
      process.exitCode = await setPeerStatusCommand(commandContext(), name, 'revoked');
    });

  peers
    .command('list')
    .description('List peers with their status and address')
    .action(async () => {
      process.exitCode = await listPeersCommand(commandContext());
    });

  return cmd;
}
