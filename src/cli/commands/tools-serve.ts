/**
 * `omc tools` - the HTTP tool invoke endpoint from the command line. `call` runs one tool through the same policy as
 * POST /tools/invoke and prints the response envelope; the tool registry is built from the same environment.
 */
import { Command } from 'commander';
import { buildAllTools, type ToolDef } from '../../mcp/tool-registry.js';
import { invokeTool, policyFromEnv } from '../../tools/http-invoke.js';

export interface ToolsCommandOptions {
  /** Environment the policy and the registry read; defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Registry to serve; defaults to the registry built from `env`. */
  tools?: readonly ToolDef[];
}

export function toolsCommand(options: ToolsCommandOptions = {}): Command {
  const cmd = new Command('tools');
  cmd.description('Run registry tools through the HTTP invoke policy (call) or serve that policy on loopback (serve)');

  cmd
    .command('call <name>')
    .description('Run one tool through the invoke policy and print the response envelope')
    .option('--args <json>', 'tool arguments as a JSON object', '{}')
    .action(async (name: string, callOptions: { args: string }) => {
      const env = options.env ?? process.env;
      let args: unknown;
      try {
        args = JSON.parse(callOptions.args);
      } catch {
        console.error('--args must be a JSON object');
        process.exitCode = 1;
        return;
      }
      const tools = options.tools ?? buildAllTools(env);
      const outcome = await invokeTool({ tool: name, args }, policyFromEnv(env, tools));
      console.log(JSON.stringify(outcome.body, null, 2));
      process.exitCode = outcome.status === 200 ? 0 : 1;
    });

  return cmd;
}
