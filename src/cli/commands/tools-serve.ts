/**
 * `omc tools` - the HTTP tool invoke endpoint from the command line. `call` runs one tool through the same policy as
 * POST /tools/invoke and prints the response envelope; `serve` starts that endpoint on 127.0.0.1 until interrupted.
 * The tool registry and the policy are built from the same environment. They load only when a command runs, so the other
 * omc commands do not pay for every tool module.
 */
import type { Server } from 'node:http';
import { Command } from 'commander';
import type { ToolDef } from '../../mcp/tool-registry.js';
import { integerOption } from '../utils/integer-option.js';

const DEFAULT_PORT = 8765;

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
      const { buildAllTools } = await import('../../mcp/tool-registry.js');
      const { invokeTool, policyFromEnv } = await import('../../tools/http-invoke.js');
      const { disconnectAll } = await import('../../tools/lsp/client.js');
      try {
        const tools = options.tools ?? buildAllTools(env);
        const outcome = await invokeTool({ tool: name, args }, policyFromEnv(env, tools));
        console.log(JSON.stringify(outcome.body, null, 2));
        // A tool that ran and answered an error result is a failed call too.
        const failed = outcome.status !== 200 || (outcome.body.ok && outcome.body.result.isError === true);
        process.exitCode = failed ? 1 : 0;
      } finally {
        // A language server that a tool started keeps the event loop busy until its idle timeout: close them so the call returns.
        await disconnectAll();
      }
    });

  cmd
    .command('serve')
    .description('Serve POST /tools/invoke on 127.0.0.1; the token comes from OMC_TOOLS_HTTP_TOKEN (at least 24 characters)')
    .option('--port <n>', 'port to listen on (0 picks a free port)', integerOption(0, 65535), DEFAULT_PORT)
    .action(async (serveOptions: { port: number }) => {
      const env = options.env ?? process.env;
      const { buildAllTools } = await import('../../mcp/tool-registry.js');
      const { policyFromEnv, startToolsHttpServer, tokenFromEnv } = await import('../../tools/http-invoke.js');
      const tools = options.tools ?? buildAllTools(env);
      let server: Server;
      try {
        server = await startToolsHttpServer({
          port: serveOptions.port,
          token: tokenFromEnv(env),
          policy: policyFromEnv(env, tools),
        });
      } catch (error) {
        console.error(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
        return;
      }
      const address = server.address();
      const port = typeof address === 'object' && address !== null ? address.port : serveOptions.port;
      console.log(`omc tools: serving tool invoke on 127.0.0.1:${port}`);
      await new Promise<void>((resolve) => {
        const stop = (): void => {
          server.close(() => resolve());
        };
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
    });

  return cmd;
}
