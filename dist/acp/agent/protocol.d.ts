import type { Readable, Writable } from 'node:stream';
import type { McpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import type { GraphDescriptor } from '../../graph/types.js';
import type { SessionProfile } from './profile.js';
export interface AcpAgentIo {
    input: Readable;
    output: Writable;
    env?: NodeJS.ProcessEnv;
    /** Model, permission mode and role of every session (`omc acp agent --profile`). */
    profile?: SessionProfile;
    /** Graph mode (`omc acp agent --graph`): each prompt runs this graph once, with the prompt as its goal. */
    graph?: GraphDescriptor;
}
/**
 * Serves one editor connection until its input ends. Resolves on a normal end; rejects with an
 * AcpError on a fatal protocol error (for example ACP_MESSAGE_TOO_LARGE).
 */
export declare function runAcpAgent(io: AcpAgentIo): Promise<void>;
/** ACP mcpServers (stdio, http or sse) mapped to the SDK's server configs. */
export declare function toSdkMcpServers(list: unknown): Record<string, McpServerConfig>;
