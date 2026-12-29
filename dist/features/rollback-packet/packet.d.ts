/**
 * Rollback packets on disk: create and check. Packets live in `rollback-packets/` under the OMC state root (`getOmcRoot`):
 * `.omc/` in the repository, or `$OMC_STATE_DIR/<project>/` when OMC_STATE_DIR is set.
 *
 * A packet is a plan. Nothing here reverts, rewrites or pushes anything; the git calls only read refs and objects.
 */
import { type PacketFinding, type PublicTextOptions } from "./check.js";
import { type RollbackPacket } from "./schema.js";
/** The packets folder under the OMC state root. */
export declare const PACKETS_DIR = "rollback-packets";
export declare const LINKAGE_FILE = "linkage.jsonl";
/** What a linked commit does for its goal: undoes it, replaces it, or validates it. */
export declare const LINK_RELATIONS: readonly ["compensates", "supersedes", "validates"];
export type LinkRelation = (typeof LINK_RELATIONS)[number];
export interface LinkRow {
    readonly commit: string;
    readonly goal_id: string;
    readonly relation: LinkRelation;
    readonly linked_at: string;
}
export declare class RollbackPacketError extends Error {
    readonly exitCode: number;
    constructor(message: string, exitCode?: number);
}
export interface CreatePacketInput {
    readonly goalId: string;
    readonly trigger: string;
    readonly summary: string;
    /** Commit the packet compensates; a hex prefix of 4 to 40 characters. */
    readonly commit?: string;
    /** Plan kind: `git_revert` (default) or `history_rewrite`, which needs `checkpoint`. */
    readonly kind?: string;
    /** Recovery point from `omc checkpoint list`; required for `history_rewrite`. */
    readonly checkpoint?: string;
}
export interface CreatePacketResult {
    readonly packet: RollbackPacket;
    readonly file: string;
    readonly warnings: readonly string[];
}
/**
 * Writes `<packet_id>.json` to the packets folder of the state root. Refuses an unknown trigger, a history rewrite without a checkpoint
 * from `omc checkpoint list`, and an unknown commit. A packet without a commit is written with a warning that names
 * the link command.
 */
export declare function createRollbackPacket(cwd: string, input: CreatePacketInput, publicText?: PublicTextOptions): CreatePacketResult;
/** Records that a commit compensates, supersedes or validates a goal (appends to `linkage.jsonl`). */
export declare function linkCommit(cwd: string, commit: string, goalId: string, relation?: LinkRelation): LinkRow;
/** Links recorded for a commit (its full sha, or a hex prefix). */
export declare function showCommitLinks(cwd: string, commit: string): LinkRow[];
/** Checks a packet by path or packet id. An empty array means the packet passes. */
export declare function checkRollbackPacket(cwd: string, ref: string, publicText?: PublicTextOptions): PacketFinding[];
