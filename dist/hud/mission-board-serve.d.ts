import { type MissionBoardConfig, type MissionBoardState } from './mission-board.js';
/** Config of the snapshot that `omc mission-board` prints and the live board serves. */
export declare const MISSION_BOARD_SNAPSHOT_CONFIG: MissionBoardConfig;
/** Newest sessions whose persisted mission state feeds a snapshot. */
export declare function listSnapshotSessionIds(directory: string): string[];
/**
 * Snapshot of the given sessions, each read with the team missions and merged. With no session ids, the team missions
 * alone. Nothing is written. Every string of the snapshot passes through redactTokens, so the snapshot that
 * `omc mission-board` prints and the one the live board serves carry no tokens.
 */
export declare function collectMissionBoardSnapshot(directory: string, sessionIds: string[]): MissionBoardState;
export interface MissionBoardServeOptions {
    /** Address to listen on. Only loopback runs without a token. */
    host?: string;
    /** Port to listen on; 0 picks a free port. */
    port?: number;
    /** Required on every request, as `Authorization: Bearer <token>` or the `token` query parameter. */
    token?: string;
    /** Restrict the initial snapshot and every poll to this one session id. */
    session?: string;
    /** How often the workspace is read for changes. */
    pollIntervalMs?: number;
    /** Called once per distinct failure of a poll; the board keeps serving the last good snapshot. */
    onError?: (error: unknown) => void;
}
export interface MissionBoardServer {
    /** Base URL of the board, ending in a slash. */
    readonly url: string;
    close(): Promise<void>;
}
/**
 * Read-only HTTP view of the mission board: `/` (HTML), `/snapshot` (JSON) and `/events` (SSE).
 * One poller reads the workspace; it bumps the event id and pushes a `change` event when the
 * hash of any mission changes. The poller only reads; every served string passes through redactTokens.
 */
export declare function startMissionBoardServer(directory: string, options?: MissionBoardServeOptions): Promise<MissionBoardServer>;
