/**
 * Rollback packet command - writes and checks rollback_packet_v0 plans.
 *
 * Thin CLI adapter only: all packet logic lives in src/features/rollback-packet/.
 */

import { Command } from "commander";
import chalk from "chalk";
import { join } from "path";
import { readPublicBoundarySettings } from "../../scripts/lib/public-boundary.mjs";
import { TRIGGER_KINDS } from "../features/rollback-packet/schema.js";
import type { PublicTextOptions } from "../features/rollback-packet/check.js";
import { getClaudeConfigDir } from "../utils/config-dir.js";
import {
  checkRollbackPacket,
  createRollbackPacket,
  LINK_RELATIONS,
  linkCommit,
  type LinkRelation,
  RollbackPacketError,
  showCommitLinks,
} from "../features/rollback-packet/packet.js";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The organization markers and allowed URLs of the public boundary configuration (the user config only). */
function publicTextSettings(): PublicTextOptions {
  const settings = readPublicBoundarySettings(join(getClaudeConfigDir(), ".omc-config.json"));
  return { orgMarkers: settings.orgMarkers, allowedUrls: settings.allowPrivateDocUrls };
}

function fail(error: unknown): void {
  console.error(chalk.red(`Error: ${errorMessage(error)}`));
  const exitCode = (error as { exitCode?: unknown }).exitCode;
  process.exitCode = typeof exitCode === "number" ? exitCode : 1;
}

/**
 *   omc rollback-packet create --goal-id <id> --trigger <kind> --summary <text>
 *       [--commit <sha>] [--kind git_revert|history_rewrite] [--checkpoint <id>]
 *   omc rollback-packet check <packet id or path>
 *   omc rollback-packet link --commit <sha> --goal-id <id> [--relation <relation>]
 *   omc rollback-packet show --commit <sha>
 */
export function rollbackPacketCommand(): Command {
  const command = new Command("rollback-packet");
  command.description("Write and check rollback_packet_v0 compensation plans (a plan, not permission to act)");

  command
    .command("create")
    .description("Write a packet to the rollback-packets folder of the state root (plan only; nothing is reverted)")
    .requiredOption("--goal-id <id>", "Goal the packet compensates")
    .requiredOption("--trigger <kind>", `Trigger kind: ${TRIGGER_KINDS.join(", ")}`)
    .requiredOption("--summary <text>", "One-line summary of what went wrong")
    .option("--commit <sha>", "Commit the packet compensates (hex prefix, 4 to 40 characters)")
    .option("--kind <kind>", "Plan kind: git_revert or history_rewrite", "git_revert")
    .option("--checkpoint <id>", "Recovery point from omc checkpoint list (required for history_rewrite)")
    .action((options: { goalId: string; trigger: string; summary: string; commit?: string; kind: string; checkpoint?: string }) => {
      try {
        const { packet, file, warnings } = createRollbackPacket(process.cwd(), {
          goalId: options.goalId,
          trigger: options.trigger,
          summary: options.summary,
          commit: options.commit,
          kind: options.kind,
          checkpoint: options.checkpoint,
        }, publicTextSettings());
        console.log(`Packet ${chalk.bold(packet.packet_id)} written to ${file}.`);
        for (const warning of warnings) console.log(chalk.yellow(`Warning: ${warning}`));
      } catch (error) {
        fail(error);
      }
    });

  command
    .command("check <packet>")
    .description("Check a packet by packet id or path; exits 1 with one line per finding")
    .action((packet: string) => {
      try {
        const findings = checkRollbackPacket(process.cwd(), packet, publicTextSettings());
        if (findings.length === 0) {
          console.log(`ok ${packet}`);
          return;
        }
        for (const finding of findings) {
          console.log(`${finding.code}  ${finding.path || "-"}  ${finding.message}`);
        }
        process.exitCode = 1;
      } catch (error) {
        fail(error);
      }
    });

  command
    .command("link")
    .description("Link a commit to a goal (appends to linkage.jsonl in the rollback-packets folder of the state root)")
    .requiredOption("--commit <sha>", "Commit (hex prefix, 4 to 40 characters)")
    .requiredOption("--goal-id <id>", "Goal the commit compensates, supersedes or validates")
    .option("--relation <relation>", `Relation: ${LINK_RELATIONS.join(", ")}`, "compensates")
    .action((options: { commit: string; goalId: string; relation: string }) => {
      try {
        const row = linkCommit(process.cwd(), options.commit, options.goalId, options.relation as LinkRelation);
        console.log(`Linked ${row.commit} to ${row.goal_id} (${row.relation}).`);
      } catch (error) {
        fail(error);
      }
    });

  command
    .command("show")
    .description("Show which goal a commit compensates, supersedes or validates")
    .requiredOption("--commit <sha>", "Commit (hex prefix, 4 to 40 characters)")
    .action((options: { commit: string }) => {
      try {
        const rows = showCommitLinks(process.cwd(), options.commit);
        if (rows.length === 0) {
          throw new RollbackPacketError(`no link for commit ${options.commit} (see: omc rollback-packet link)`);
        }
        for (const row of rows) {
          console.log(`${row.goal_id}  ${row.relation}  ${row.commit}`);
        }
      } catch (error) {
        fail(error);
      }
    });

  return command;
}
