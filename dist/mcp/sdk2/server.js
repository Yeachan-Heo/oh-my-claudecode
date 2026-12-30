/**
 * The standalone MCP server on the SDK 2.x (`@modelcontextprotocol/server`), behind OMC_MCP_SDK=2.
 *
 * The SDK negotiates the protocol revision: a 2025-era client (initialize, 2025-03-26 to 2025-11-25) and a 2026-07-28
 * client (per-request envelope) are served by the same handlers. Tool, resource and instruction answers come from the
 * shared standalone handlers, so the two paths return the same names, order, schemas and instruction bytes. The Tasks
 * extension lets a python `execute` answer at once with a task that the client polls with `tasks/get` and stops with
 * `tasks/cancel`.
 */
import { McpServer, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { declaresTasksExtension, TasksExtension } from '@modelcontextprotocol/server/ext/tasks';
import { SessionResourceError } from '../session-resources.js';
import { FileTaskStore } from './task-store.js';
/** Accepts any params: each handler reads the fields it needs. */
const anySchemas = {
    params: {
        '~standard': {
            version: 1,
            vendor: 'omc',
            validate: (value) => ({ value }),
        },
    },
};
export function createSdk2Server(options) {
    const policy = options.tasks;
    const store = policy ? new FileTaskStore({ dir: policy.stateDir }) : undefined;
    const tasks = store ? new TasksExtension(store) : undefined;
    const mcp = new McpServer({ name: options.name, version: options.version }, {
        capabilities: {
            tools: options.toolListChanged ? { listChanged: true } : {},
            ...(options.sessionResources ? { resources: {} } : {}),
        },
        ...(options.instructions ? { instructions: options.instructions } : {}),
        extensions: tasks ? [tasks] : [],
    });
    const server = mcp.server;
    const onInitialized = options.onInitialized;
    if (onInitialized)
        server.oninitialized = () => onInitialized(server.getClientCapabilities());
    server.setRequestHandler('tools/list', anySchemas, async () => options.listTools());
    server.setRequestHandler('tools/call', anySchemas, async (params, ctx) => {
        const { name, arguments: args } = params;
        if (store && tasks && policy && declaresTasksExtension(ctx)) {
            const context = policy.taskContext(name, args);
            if (context !== undefined) {
                const task = await tasks.create(ctx, { context });
                store.run(task.taskId, (signal) => options.callTool(name, args, signal));
                return task;
            }
        }
        return options.callTool(name, args);
    });
    const resources = options.sessionResources;
    if (resources) {
        server.setRequestHandler('resources/list', anySchemas, async () => ({ resources: await resources.list() }));
        server.setRequestHandler('resources/read', anySchemas, async (params) => {
            const { uri } = params;
            try {
                const text = await resources.read(uri);
                return { contents: [{ uri, mimeType: 'text/plain', text }] };
            }
            catch (error) {
                if (error instanceof SessionResourceError) {
                    throw new ProtocolError(ProtocolErrorCode.InvalidParams, error.message);
                }
                throw error;
            }
        });
    }
    return mcp;
}
/** Serves the SDK 2.x standalone server over stdio (or the given transport). */
export function serveSdk2(options, serveOptions = {}) {
    let current;
    const handle = serveStdio(() => {
        current = createSdk2Server(options);
        return current;
    }, serveOptions);
    return {
        notifyToolListChanged: () => {
            void Promise.resolve()
                .then(() => current?.sendToolListChanged())
                .catch((error) => {
                console.error(`OMC tool list change not sent: ${error instanceof Error ? error.message : String(error)}`);
            });
        },
        close: () => handle.close(),
    };
}
