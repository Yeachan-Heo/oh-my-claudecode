import { Command } from 'commander';
import { integerOption } from '../utils/integer-option.js';
const DEFAULT_PORT = 8765;
export function toolsCommand(options = {}) {
    const cmd = new Command('tools');
    cmd.description('Run registry tools through the HTTP invoke policy (call) or serve that policy on loopback (serve)');
    cmd
        .command('call <name>')
        .description('Run one tool through the invoke policy and print the response envelope')
        .option('--args <json>', 'tool arguments as a JSON object', '{}')
        .action(async (name, callOptions) => {
        const env = options.env ?? process.env;
        let args;
        try {
            args = JSON.parse(callOptions.args);
        }
        catch {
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
        }
        finally {
            // A language server that a tool started keeps the event loop busy until its idle timeout: close them so the call returns.
            await disconnectAll();
        }
    });
    cmd
        .command('serve')
        .description('Serve POST /tools/invoke on 127.0.0.1; the token comes from OMC_TOOLS_HTTP_TOKEN (at least 24 characters)')
        .option('--port <n>', 'port to listen on (0 picks a free port)', integerOption(0, 65535), DEFAULT_PORT)
        .action(async (serveOptions) => {
        const env = options.env ?? process.env;
        const { buildAllTools } = await import('../../mcp/tool-registry.js');
        const { policyFromEnv, startToolsHttpServer, tokenFromEnv } = await import('../../tools/http-invoke.js');
        const tools = options.tools ?? buildAllTools(env);
        let server;
        try {
            server = await startToolsHttpServer({
                port: serveOptions.port,
                token: tokenFromEnv(env),
                policy: policyFromEnv(env, tools),
            });
        }
        catch (error) {
            console.error(error instanceof Error ? error.message : String(error));
            process.exitCode = 1;
            return;
        }
        const address = server.address();
        const port = typeof address === 'object' && address !== null ? address.port : serveOptions.port;
        console.log(`omc tools: serving tool invoke on 127.0.0.1:${port}`);
        await new Promise((resolve) => {
            const stop = () => {
                server.close(() => resolve());
            };
            process.once('SIGINT', stop);
            process.once('SIGTERM', stop);
        });
    });
    return cmd;
}
