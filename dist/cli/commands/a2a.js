/**
 * `omc a2a`: remote A2A agents. The logic lives in src/a2a/commands.ts; this file
 * only maps the commander arguments onto it. Every command refuses while
 * OMC_A2A is not 1.
 */
import { Command } from 'commander';
import { discoverAgent, listAgents, loginAgent, setAgentEnabledByName, showAgent, } from '../../a2a/commands.js';
function commandContext() {
    return {
        cwd: process.cwd(),
        env: process.env,
        out: (line) => console.log(line),
        err: (line) => console.error(line),
    };
}
export function a2aCommand() {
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
        .action(async (name) => {
        process.exitCode = await showAgent(commandContext(), name);
    });
    agents
        .command('enable <name>')
        .description('Set enabled to true in the file that defines the agent')
        .action(async (name) => {
        process.exitCode = await setAgentEnabledByName(commandContext(), name, true);
    });
    agents
        .command('disable <name>')
        .description('Set enabled to false in the file that defines the agent')
        .action(async (name) => {
        process.exitCode = await setAgentEnabledByName(commandContext(), name, false);
    });
    cmd
        .command('login <name>')
        .description('Sign in to an oauth remote agent in the browser; the tokens are stored with mode 0600')
        .action(async (name) => {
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
        .action(async (url, options) => {
        process.exitCode = await discoverAgent(commandContext(), url, options.add);
    });
    return cmd;
}
