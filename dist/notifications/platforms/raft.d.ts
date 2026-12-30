/**
 * Raft adapter: a loopback endpoint that receives content-free wake hints from the Raft agent bridge. Each accepted
 * wake is handed to the listener as a notice, which the route of the "wake" chat delivers into a pane. The bridge
 * and the agent read and reply to messages through the raft CLI; this adapter holds no Raft credentials.
 *
 * Settings come from the environment: OMC_RAFT_PROFILE (the agent profile slug, required), and the switch OMC_RAFT=1.
 * Wakes arrive as the sender "raft-bridge", which the sender gate refuses by default: the owner allows it with
 * OMC_RAFT_ALLOWED_USERS=raft-bridge. A wake reaches a pane only through a reply route for platform "raft", chat "wake"
 * and allowFrom "raft-bridge", and only when the reply listener runs with OMC_REPLY_ROUTES=1.
 * The wake protocol and the bridge invocation follow plugins/platforms/raft/adapter.py in hermes-agent (MIT).
 */
import type { InboundHandler, PlatformAdapter } from "./registry.js";
export declare const RAFT_TOKEN_HEADER = "x-raft-bridge-token";
export declare const RAFT_WAKE_PATH = "/wake";
/** The notice injected for every accepted wake; the agent reads the messages through the raft CLI. */
export declare const RAFT_WAKE_NOTICE = "Raft: nowe wiadomo\u015Bci, uruchom raft message check";
export interface RaftWakeEndpoint {
    url: string;
    token: string;
    close(): Promise<void>;
}
export declare function raftProfile(env?: NodeJS.ProcessEnv): string | undefined;
/**
 * Listen on a loopback port chosen by the system. Every request must carry the token, generated here for this
 * session, in the RAFT_TOKEN_HEADER header; the token is never logged.
 */
export declare function startRaftWakeEndpoint(onWake: InboundHandler): Promise<RaftWakeEndpoint>;
/** The environment of the bridge process: allow-listed variables plus its profile and its channel token. */
export declare function bridgeEnvironment(env: NodeJS.ProcessEnv, profile: string, token: string): NodeJS.ProcessEnv;
export interface RaftInboundOptions {
    profile: string;
    env: NodeJS.ProcessEnv;
    onMessage: InboundHandler;
    signal: AbortSignal;
    log: (message: string) => void;
}
/**
 * Serve the wake endpoint and run `raft agent bridge` against it until the signal aborts. A bridge that exits on its
 * own is logged once and not restarted; the endpoint keeps serving.
 */
export declare function runRaftInbound(options: RaftInboundOptions): Promise<void>;
export declare const raftAdapter: PlatformAdapter;
