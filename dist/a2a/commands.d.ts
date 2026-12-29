/**
 * Logic behind `omc a2a agents list|show|enable|disable` and `omc a2a discover`.
 * Every function returns an exit code and writes through the context, so the
 * CLI wiring in src/cli/commands/a2a.ts stays a thin layer.
 *
 * Discovery is a person's command: the URL comes from the command line, never
 * from a model's tool call.
 */
import { type PeerStatus } from './trust.js';
export interface A2aCommandContext {
    cwd: string;
    /** Directory holding the user file; defaults to the OMC config dir. */
    userConfigDir?: string;
    /** Directory holding identity.json and trust.json; defaults to the global OMC state dir's a2a folder. */
    stateDir?: string;
    env: NodeJS.ProcessEnv;
    out: (line: string) => void;
    err: (line: string) => void;
}
export declare const A2A_SWITCH_MESSAGE = "omc a2a is off. Set OMC_A2A=1 to use it.";
export declare const A2A_PEERS_SWITCH_MESSAGE = "omc a2a peers is off. Set OMC_A2A=1 and OMC_A2A_PEERS=1 to use it.";
export declare function a2aSwitchOn(env: NodeJS.ProcessEnv): boolean;
export declare function a2aPeersSwitchOn(env: NodeJS.ProcessEnv): boolean;
export declare function listAgents(ctx: A2aCommandContext): Promise<number>;
export declare function showAgent(ctx: A2aCommandContext, name: string): Promise<number>;
/** `omc a2a login <name>`: sign in through the browser and store the tokens. */
export declare function loginAgent(ctx: A2aCommandContext, name: string): Promise<number>;
export declare function setAgentEnabledByName(ctx: A2aCommandContext, name: string, enabled: boolean): Promise<number>;
export declare function discoverAgent(ctx: A2aCommandContext, url: string, addName: string | undefined): Promise<number>;
/** Prints this instance's card. The identity is created on first use; its name and address are fixed after that. */
export declare function identityCommand(ctx: A2aCommandContext, options: {
    name?: string;
    address?: string;
}): Promise<number>;
/** Adds a peer from its card. The peer stays pending until `peers accept`. */
export declare function addPeerCommand(ctx: A2aCommandContext, cardText: string): Promise<number>;
/** Sets a peer to accepted or revoked. */
export declare function setPeerStatusCommand(ctx: A2aCommandContext, name: string, status: PeerStatus): Promise<number>;
/**
 * Knocks at the address of another instance until its owner accepts or revokes this one. Each answer is printed: the first knock
 * goes now, and the next one every 30 seconds while the answer is pending. Exits 0 when accepted; 1 when revoked, when the peer
 * refuses the knock (the reason is printed), or when no decision comes within 30 minutes.
 */
export declare function knockCommand(ctx: A2aCommandContext, address: string): Promise<number>;
/** Lists peers as name, status and address. */
export declare function listPeersCommand(ctx: A2aCommandContext): Promise<number>;
