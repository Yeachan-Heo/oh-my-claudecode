/**
 * `omc connectors` - read-only source routing for content and ops work, behind OMC_CONNECTORS=1.
 *
 * Ported in part from loopx value-connectors (Apache-2.0):
 * loopx/capabilities/value_connectors/docs/agent-reach-ops-source-map.md.
 * Every command returns a CommandResult; the commander action prints it and sets the exit code.
 * Exit codes: 0 done, 1 refused or invalid input, 2 switch off or a required binary is missing.
 */
import { Command } from 'commander';
import { type Boundary } from '../../connectors/routes.js';
export interface CommandResult {
    exitCode: number;
    stdout: string;
    stderr: string;
}
/** The connectors directory under the OMC state root: cards, cursors, audit and consent live here. */
export declare function connectorsRoot(env: NodeJS.ProcessEnv): string;
export interface InstallCheckRoute {
    channel: string;
    status: string;
    ready: boolean;
    boundary: string;
    gate: string | null;
}
export declare function installCheck(options: {
    json?: boolean;
    env?: NodeJS.ProcessEnv;
}): Promise<CommandResult>;
export declare function githubPublicProbe(options: {
    url: string;
    json?: boolean;
    env?: NodeJS.ProcessEnv;
}): Promise<CommandResult>;
/**
 * The replies after the cursor: issue comments, and for a pull request also reviews and review comments, as one stream in the order
 * of their visible time (see ReplyItem.at). The saved cursor wins over --since, except that a later --since replaces it. The cursor
 * moves to the newest reported item and is saved after every run.
 */
export declare function githubReplyMonitor(options: {
    issueUrl: string;
    since?: string;
    json?: boolean;
    env?: NodeJS.ProcessEnv;
}): Promise<CommandResult>;
/** The ops brief of one day's cards, as Markdown. A card that fails the schema stops the brief with its line. */
export declare function brief(options: {
    date?: string;
    env?: NodeJS.ProcessEnv;
}): Promise<CommandResult>;
/**
 * Records the draft in the audit log, when the consent file names the draft's channel and account. Without a consent file
 * nothing is recorded. The consent scope is copied into the audit entry but not checked against the draft, and the gate cannot
 * tell who wrote the consent file. OMC does not publish; the user or the channel tool does.
 */
export declare function publishGate(options: {
    draftPath: string;
    consentPath?: string;
    env?: NodeJS.ProcessEnv;
}): Promise<CommandResult>;
export interface SourceMapRoute {
    channel: string;
    boundary: Boundary;
    decision: 'queried' | 'not_queried';
    note: string;
}
/** The route choice for a query from the boundary table. Only the GitHub route has an adapter in this command. */
export declare function sourceMapRoutes(): SourceMapRoute[];
export declare function sourceMap(options: {
    query: string;
    json?: boolean;
    env?: NodeJS.ProcessEnv;
}): Promise<CommandResult>;
export declare function connectorsCommand(): Command;
