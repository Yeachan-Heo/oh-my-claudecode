import type { Readable, Writable } from 'node:stream';
export interface AcpAgentCommandOptions {
    status?: boolean;
    check?: boolean;
    json?: boolean;
    /** Name of a model profile whose model, permission mode and role apply to the sessions. */
    profile?: string;
    /** Path of a graph descriptor (JSON): each prompt runs it once. */
    graph?: string;
}
export interface AcpAgentCommandIo {
    input?: Readable;
    output?: Writable;
    env?: NodeJS.ProcessEnv;
    /** Working directory for the profile lookup and the graph path. Default: the process directory. */
    cwd?: string;
}
export declare function runAcpAgentCommand(options: AcpAgentCommandOptions, io?: AcpAgentCommandIo): Promise<void>;
