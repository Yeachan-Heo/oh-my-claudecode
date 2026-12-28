import { type Server } from 'node:http';
import { type CoordinatorResult } from '../coordinator/envelope.js';
/**
 * HTTP side of the browser hub. It maps a few routes onto the session coordinator's tools (through `call`, which is the
 * coordinator in production and a fake in tests) and adds the hub's own rules: a shared secret, a Host and Origin check
 * against DNS rebinding and cross-site posts, and the mutation switch. The hub adds no permission of its own; a session
 * can still start only where the coordinator allows.
 */
export type HubCall = (name: string, args: Record<string, unknown>) => Promise<CoordinatorResult>;
export interface HubServerOptions {
    env: NodeJS.ProcessEnv;
    /** The shared secret (OMC_HUB_SECRET). Without it reads are served on loopback only and every change is refused. */
    secret?: string;
    /** The address the hub is reached at from outside loopback (--public-url). Its host is accepted in the Host header. */
    publicUrl?: URL;
    call?: HubCall;
}
export declare const SECRET_MIN_LENGTH = 24;
export declare const COOKIE_NAME = "omc_hub";
/** Loopback addresses in the forms a host argument and a Host header use. */
export declare function isLoopbackHost(host: string): boolean;
/** The environment the coordinator's processes get. The hub secret stays out: an agent that can run commands could read it and approve its own requests. */
export declare function coordinatorEnvOf(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
export declare function createHubServer(options: HubServerOptions): Server;
