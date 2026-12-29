/**
 * Rollback packet command - writes and checks rollback_packet_v0 plans.
 *
 * Thin CLI adapter only: all packet logic lives in src/features/rollback-packet/.
 */
import { Command } from "commander";
/**
 *   omc rollback-packet create --goal-id <id> --trigger <kind> --summary <text>
 *       [--commit <sha>] [--kind git_revert|history_rewrite] [--checkpoint <id>]
 *   omc rollback-packet check <packet id or path>
 *   omc rollback-packet link --commit <sha> --goal-id <id> [--relation <relation>]
 *   omc rollback-packet show --commit <sha>
 */
export declare function rollbackPacketCommand(): Command;
