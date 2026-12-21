import type { AcpAgentSpec } from './config.js';
import type { PermissionContext } from './permissions.js';
import { type SessionRecord } from './registry.js';
export interface TurnOptions {
    alias: string;
    spec: AcpAgentSpec;
    cwd: string;
    task: string;
    model?: string;
    /** Cancels the prompt after this many milliseconds and fails the turn with ACP_TURN_TIMEOUT. Also bounds the start (spawn, initialize, session). */
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
    permission: PermissionContext;
    mode: 'run' | 'session';
    label?: string;
    /** Session mode: the record of an earlier turn to continue. */
    resume?: SessionRecord;
}
export interface TurnResult {
    text: string;
    stopReason: string;
    record: SessionRecord;
    eventsPath: string;
}
export declare function newRunId(): string;
/** Path of the JSON-lines stream for one run or session: .omc/state/acp/<id>.jsonl. */
export declare function eventsPathFor(cwd: string, id: string): string;
/** Runs one turn and returns its reply. The adapter is stopped when the turn ends. */
export declare function runAcpTurn(options: TurnOptions): Promise<TurnResult>;
/**
 * One liveness beat: rewrites the record's updatedAt. It runs from a timer, where a throw would end the MCP server process, so a failed
 * beat (a disk error, a record cut short by a concurrent write) is ignored; the turn's end writes the record again.
 */
export declare function beatSession(cwd: string, id: string): void;
