/**
 * The standalone MCP server on the SDK 2.x (`@modelcontextprotocol/server`), behind OMC_MCP_SDK=2.
 *
 * The SDK negotiates the protocol revision: a 2025-era client (initialize, 2025-03-26 to 2025-11-25) and a 2026-07-28
 * client (per-request envelope) are served by the same handlers. Tool, resource and instruction answers come from the
 * shared standalone handlers, so the two paths return the same names, order, schemas and instruction bytes. The Tasks
 * extension lets a python `execute` answer at once with a task that the client polls with `tasks/get` and stops with
 * `tasks/cancel`.
 */

import { McpServer, ProtocolError, ProtocolErrorCode, type StandardSchemaV1 } from '@modelcontextprotocol/server';
import { serveStdio, type ServeStdioOptions } from '@modelcontextprotocol/server/stdio';
import { declaresTasksExtension, TasksExtension } from '@modelcontextprotocol/server/ext/tasks';
import { SessionResourceError } from '../session-resources.js';
import { connectClientRoots, listsRootsAt, type ClientRoots } from '../client-project.js';
import { getMemoryPrompt, listMemoryPrompts, MemoryPromptError, type MemoryPromptContext } from '../memory-prompts.js';
import type { StandaloneToolResult } from '../standalone-handlers.js';
import { FileTaskStore } from './task-store.js';

/** The task policy: which calls run as tasks. The work of a cancelled task receives an aborted signal. */
export interface Sdk2TaskPolicy {
  /** Directory of the task files. */
  stateDir: string;
  /** The task context of a call that runs as a task, or undefined for a plain call. */
  taskContext(name: string, args: unknown): Record<string, unknown> | undefined;
}

export interface Sdk2SessionResources {
  list(): Promise<unknown[]>;
  read(uri: string): Promise<string>;
}

export interface Sdk2ServerOptions {
  name: string;
  version: string;
  instructions?: string;
  toolListChanged: boolean;
  /** The client's roots for the calls of the memory group, connected to each connection this server accepts. */
  clientRoots?: ClientRoots;
  listTools(): { tools: unknown[] };
  callTool(name: string, args: unknown, signal?: AbortSignal): Promise<StandaloneToolResult>;
  sessionResources?: Sdk2SessionResources;
  /** The memory prompts and their context, present only when the server serves them (OMC_MEMORY=1). */
  memoryPrompts?: MemoryPromptContext;
  tasks?: Sdk2TaskPolicy;
  /** Called once the client has sent notifications/initialized, with the capabilities it declared at initialize. */
  onInitialized?: (clientCapabilities: unknown) => void;
}

/** Accepts any params: each handler reads the fields it needs. */
const anySchemas = {
  params: {
    '~standard': {
      version: 1,
      vendor: 'omc',
      validate: (value: unknown) => ({ value }),
    },
  } as unknown as StandardSchemaV1,
};

export function createSdk2Server(options: Sdk2ServerOptions): McpServer {
  const policy = options.tasks;
  const store = policy ? new FileTaskStore({ dir: policy.stateDir }) : undefined;
  const tasks = store ? new TasksExtension(store) : undefined;

  const mcp = new McpServer(
    { name: options.name, version: options.version },
    {
      capabilities: {
        tools: options.toolListChanged ? { listChanged: true } : {},
        ...(options.sessionResources ? { resources: {} } : {}),
        ...(options.memoryPrompts ? { prompts: {} } : {}),
      },
      ...(options.instructions ? { instructions: options.instructions } : {}),
      extensions: tasks ? [tasks] : [],
    },
  );
  const server = mcp.server;
  const clientRoots = options.clientRoots;
  if (clientRoots) {
    // A 2025-era client lists its roots; a 2026-07-28 client has none and its calls use the start directory.
    connectClientRoots(clientRoots, server, () => {
      const version = server.getNegotiatedProtocolVersion();
      return version !== undefined && listsRootsAt(version);
    });
    server.setNotificationHandler('notifications/roots/list_changed', () => {
      clientRoots.changed();
    });
  }
  const onInitialized = options.onInitialized;
  if (onInitialized) server.oninitialized = () => onInitialized(server.getClientCapabilities());

  server.setRequestHandler('tools/list', anySchemas, async () => options.listTools());

  server.setRequestHandler('tools/call', anySchemas, async (params, ctx) => {
    const { name, arguments: args } = params as { name: string; arguments?: unknown };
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
      const { uri } = params as { uri: string };
      try {
        const text = await resources.read(uri);
        return { contents: [{ uri, mimeType: 'text/plain', text }] };
      } catch (error) {
        if (error instanceof SessionResourceError) {
          throw new ProtocolError(ProtocolErrorCode.InvalidParams, error.message);
        }
        throw error;
      }
    });
  }

  const prompts = options.memoryPrompts;
  if (prompts) {
    server.setRequestHandler('prompts/list', anySchemas, async () => listMemoryPrompts());
    server.setRequestHandler('prompts/get', anySchemas, async (params) => {
      const { name, arguments: args } = params as { name: unknown; arguments?: unknown };
      try {
        return await getMemoryPrompt(name, args, prompts);
      } catch (error) {
        if (error instanceof MemoryPromptError) throw new ProtocolError(ProtocolErrorCode.InvalidParams, error.message);
        throw error;
      }
    });
  }

  return mcp;
}

export interface Sdk2Connection {
  /** Sends the host the new tool list. Does nothing before a client connects. */
  notifyToolListChanged(): void;
  close(): Promise<void>;
}

/** Serves the SDK 2.x standalone server over stdio (or the given transport). */
export function serveSdk2(options: Sdk2ServerOptions, serveOptions: ServeStdioOptions = {}): Sdk2Connection {
  let current: McpServer | undefined;
  const handle = serveStdio(() => {
    current = createSdk2Server(options);
    return current;
  }, serveOptions);
  return {
    notifyToolListChanged: () => {
      void Promise.resolve()
        .then(() => current?.sendToolListChanged())
        .catch((error: unknown) => {
          console.error(`OMC tool list change not sent: ${error instanceof Error ? error.message : String(error)}`);
        });
    },
    close: () => handle.close(),
  };
}
