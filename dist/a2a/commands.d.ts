/**
 * Logic behind `omc a2a agents list|show|enable|disable` and `omc a2a discover`.
 * Every function returns an exit code and writes through the context, so the
 * CLI wiring in src/cli/commands/a2a.ts stays a thin layer.
 *
 * Discovery is a person's command: the URL comes from the command line, never
 * from a model's tool call.
 */
export interface A2aCommandContext {
    cwd: string;
    /** Directory holding the user file; defaults to the OMC config dir. */
    userConfigDir?: string;
    env: NodeJS.ProcessEnv;
    out: (line: string) => void;
    err: (line: string) => void;
}
export declare const A2A_SWITCH_MESSAGE = "omc a2a is off. Set OMC_A2A=1 to use it.";
export declare function a2aSwitchOn(env: NodeJS.ProcessEnv): boolean;
export declare function listAgents(ctx: A2aCommandContext): Promise<number>;
export declare function showAgent(ctx: A2aCommandContext, name: string): Promise<number>;
/** `omc a2a login <name>`: sign in through the browser and store the tokens. */
export declare function loginAgent(ctx: A2aCommandContext, name: string): Promise<number>;
export declare function setAgentEnabledByName(ctx: A2aCommandContext, name: string, enabled: boolean): Promise<number>;
export declare function discoverAgent(ctx: A2aCommandContext, url: string, addName: string | undefined): Promise<number>;
