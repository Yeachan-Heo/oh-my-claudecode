/**
 * Group persona for chat adapters: one session per chat (the route key has no sender), every turn prefixed with the
 * sender's name, and chat commands. A command is answered without a run. The turns of a chat run one at a time, and
 * the scheduled runs of the chat wait in the same queue. Each chat keeps its own state directory: its session records
 * and a fixed work directory, so a restart from another project resumes the same sessions in the same place.
 * The runs go through a TurnRunner; production runs `claude --print` per chat with headlessTurnRunner.
 *
 * Switches: OMC_CHANNEL_GROUP_PERSONA=1 turns the layer on; OMC_CHANNEL_GROUP_ADMINS lists the logins that may
 * clear the session, manage the schedules and send files.
 */
import type { InboundMessage } from "./inbound-router.js";
import type { ChatAdapter } from "./platforms/registry.js";
/** Turns one chat may run per local day, unless the owner sets otherwise. */
export declare const DEFAULT_MAX_RUNS_PER_DAY = 50;
export declare function groupPersonaEnabled(env?: NodeJS.ProcessEnv): boolean;
/** Logins allowed to clear a session and to manage the schedules: a comma list, blanks ignored. */
export declare function groupAdmins(env?: NodeJS.ProcessEnv): string[];
export interface TurnInput {
    /** Names the session of the chat: the same key for every sender of the chat and generation. */
    sessionKey: string;
    /** The state directory of the chat: its session records and work directory live here. */
    chatDir: string;
    /** The text of the turn. A chat turn starts with `[<sender>] `; a scheduled run starts with `[schedule] `. */
    prompt: string;
    /** Text added to the system prompt of the run; empty when there is none. */
    context: string;
}
/** Runs one turn and returns the answer. Throws when the run failed. */
export type TurnRunner = (input: TurnInput) => Promise<string>;
export interface PersonaOptions {
    stateRoot: string;
    adapter: ChatAdapter;
    /** Logins that may run admin commands (`/clear confirm`, `/schedule`, `/unschedule`, `/send`). */
    admins: readonly string[];
    maxRunsPerDay: number;
    runTurn: TurnRunner;
    now: () => Date;
    /** Receives a line for each reply the adapter refused. The line never contains the text of the reply. */
    log: (message: string) => void;
}
/**
 * Handles one message of a chat: a command is answered from the chat state, a text is run as a turn and its answer is
 * sent back to the chat. Returns "delivered" when the answer was sent, "dropped" when it was refused or failed.
 */
export declare function handleChatMessage(message: InboundMessage, options: PersonaOptions): Promise<"delivered" | "dropped">;
export interface PersonaWiring {
    /** The environment the switches and the admin list are read from. */
    env: NodeJS.ProcessEnv;
    /** Provider credentials for the `claude` runs only (see takeProviderAuthEnv). */
    providerEnv: Record<string, string>;
    log: (message: string) => void;
}
/** The persona options of one adapter in production: the state root, the admins, the budget and a headless runner. */
export declare function personaOptionsFor(adapter: ChatAdapter, stateRoot: string, wiring: PersonaWiring): PersonaOptions;
export interface HeadlessTurnOptions {
    /** The Claude Code command: `claude` in production, a stub in tests */
    claudeCommand: string;
    /** Added to the environment of each run: the provider login, when the daemon has one */
    providerEnv: Record<string, string>;
}
/**
 * A TurnRunner that runs `claude --print` once per turn. The session is the one named by the turn, its records are in
 * the chat's state directory, and the run starts in the chat's work directory.
 */
export declare function headlessTurnRunner(options: HeadlessTurnOptions): TurnRunner;
