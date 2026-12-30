/**
 * `omc a2a serve`: the A2A server. It answers the JSON-RPC methods SendMessage, GetTask and CancelTask (and the pre-1.0 names
 * message/send, tasks/get and tasks/cancel) at A2A_PATH. A caller is a peer accepted in trust.json; it signs each request with its
 * identity key, addressed to this instance (request-sig.ts), and this instance signs each reply with its own key.
 *
 * SendMessage accepts a message at once: it answers with the task in state working, and the run goes on in the background. The
 * caller reads the outcome with GetTask. A finished task carries its reply; a task the guard held, or that needs an owner
 * decision, carries no reply.
 *
 * With OMC_A2A_GUARD=1 the protected channel is on: the message and the reply travel as sealed envelopes (channel.ts), and the
 * guard (guard.ts) checks each message in both directions. An incoming message the guard does not pass is held for the owner:
 * its text stays in the task until `omc a2a tasks approve` or `reject` decides on it. A reply the guard does not pass fails the
 * task, and the reply is never returned.
 *
 * The server binds to loopback only. Switch: OMC_A2A=1.
 */
import { type TaskRecord } from './tasks.js';
export interface A2aCoreInput {
    text: string;
    contextId: string;
    peer: string;
    /** True when a run already started for this context, so the core resumes its claude session instead of creating it. */
    resume: boolean;
    /** The directory the run starts in: the one the server had when it accepted the task, where the claude session lives. */
    cwd: string;
}
/** Answers one message. `inputRequired` means the core needs an owner decision before it goes on. */
export type A2aCore = (input: A2aCoreInput) => Promise<{
    text: string;
    inputRequired?: boolean;
}>;
export interface A2aServerOptions {
    stateDir: string;
    core: A2aCore;
    env: NodeJS.ProcessEnv;
    port?: number;
    host?: string;
}
export interface A2aRequest {
    path: string;
    headers: Record<string, string | undefined>;
    body: string;
}
export interface A2aHttpReply {
    status: number;
    body: unknown;
}
/**
 * The owner's decision on a held message: approve runs the core on the kept text, reject cancels the task and drops the text. The
 * text stays with the task until a run of it succeeds, so a run that failed can be approved again. The task is read from the store,
 * so the server and the owner's command act on the same file.
 */
export declare function decideHeldTask(options: {
    stateDir: string;
    core: A2aCore;
    env: NodeJS.ProcessEnv;
    taskId: string;
    approve: boolean;
}): Promise<TaskRecord>;
/** The handler of one request: pure, so the tests and the HTTP server share it. */
export declare function createA2aHandler(options: A2aServerOptions): (request: A2aRequest) => Promise<A2aHttpReply>;
/** Starts the server on loopback and returns its URL. Refuses while OMC_A2A is not 1, and for any other host. */
export declare function startA2aServer(options: A2aServerOptions): Promise<{
    url: string;
    close(): Promise<void>;
}>;
