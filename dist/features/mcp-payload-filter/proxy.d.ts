import { type TermMatcher } from './codec.js';
/**
 * stdio proxy between an MCP client and a real MCP server.
 *
 * Server to client, every payload field is encoded: `result` and `error` of a
 * response, and `params` of a request or notification. Client to server, the same
 * fields are decoded, so a tool name, a schema key, a resource uri or an argument
 * that the client sends back is restored. JSON-RPC ids and methods are never
 * changed. A JSON-RPC batch is filtered message by message. A line that is not JSON is not an MCP message and is
 * forwarded unchanged, in both directions. Without a matcher the proxy forwards every line unchanged, and so does a line
 * that no term changes. A line that a term changes is written again, and its numbers beyond 2^53 may lose digits.
 */
export interface McpPayloadFilterProxyOptions {
    command: string;
    args: string[];
    matcher: TermMatcher | null;
    input: NodeJS.ReadableStream;
    output: NodeJS.WritableStream;
    errorOutput: NodeJS.WritableStream;
}
/**
 * The line that reports a server command which could not be started. On Windows a bare name such as npx can resolve only
 * to a .cmd or .bat shim, and Node does not start a shim without cmd.exe: the line then names that shim and asks for the
 * full path of the executable it runs. Every server keeps the full-path requirement; no command goes through cmd.exe.
 */
export declare function startFailureNotice(command: string, error: NodeJS.ErrnoException, platform: NodeJS.Platform, env?: NodeJS.ProcessEnv): string;
/**
 * Runs the server command behind the proxy and resolves with the exit code:
 * the server's own code, 128 + signal number when it died from a signal, 127 or
 * 126 when it could not be started.
 */
export declare function runMcpPayloadFilterProxy(options: McpPayloadFilterProxyOptions): Promise<number>;
