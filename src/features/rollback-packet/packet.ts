/**
 * Rollback packets on disk: create and check. Packets live in `rollback-packets/` under the OMC state root (`getOmcRoot`):
 * `.omc/` in the repository, or `$OMC_STATE_DIR/<project>/` when OMC_STATE_DIR is set.
 *
 * A packet is a plan. Nothing here reverts, rewrites or pushes anything; the git calls only read refs and objects.
 */

import { execFileSync } from "child_process";
import { randomBytes } from "crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join, resolve } from "path";
import { listCheckpoints } from "../checkpoint/index.js";
import { getOmcRoot } from "../../lib/worktree-paths.js";
import { checkRollbackPacketData, type PacketFinding, type PublicTextOptions, TEXT_FINDING_CODES } from "./check.js";
import {
  CHECKPOINT_REF_PREFIX,
  ROLLBACK_PACKET_SCHEMA_VERSION,
  rollbackPacketSchema,
  TRIGGER_KINDS,
  type PlanStep,
  type RollbackPacket,
  type TriggerKind,
} from "./schema.js";

/** The packets folder under the OMC state root. */
export const PACKETS_DIR = "rollback-packets";
export const LINKAGE_FILE = "linkage.jsonl";

/** What a linked commit does for its goal: undoes it, replaces it, or validates it. */
export const LINK_RELATIONS = ["compensates", "supersedes", "validates"] as const;
export type LinkRelation = (typeof LINK_RELATIONS)[number];

export interface LinkRow {
  readonly commit: string;
  readonly goal_id: string;
  readonly relation: LinkRelation;
  readonly linked_at: string;
}

/** Default validation command of a packet: a label that is safe to store and to repeat. */
const DEFAULT_VALIDATION_COMMAND = "git diff --check";

const GIT_TIMEOUT_MS = 60_000;
const HEX_PREFIX = /^[0-9a-f]{4,40}$/;
const PACKET_ID = /^[A-Za-z0-9_-]+$/;

export class RollbackPacketError extends Error {
  constructor(message: string, readonly exitCode = 1) {
    super(message);
    this.name = "RollbackPacketError";
  }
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

function git(cwd: string, args: readonly string[]): string {
  try {
    return execFileSync("git", [...args], {
      cwd,
      encoding: "utf8",
      timeout: GIT_TIMEOUT_MS,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    throw new RollbackPacketError(`git ${args[0]} failed`);
  }
}

/** Repository top level; failing closed outside git. */
function repoRoot(cwd: string): string {
  try {
    return git(cwd, ["rev-parse", "--show-toplevel"]);
  } catch {
    throw new RollbackPacketError("not inside a git repository");
  }
}

function packetsDir(cwd: string): string {
  return join(getOmcRoot(repoRoot(cwd)), PACKETS_DIR);
}

function resolveCommit(cwd: string, ref: string): string {
  if (!HEX_PREFIX.test(ref)) {
    throw new RollbackPacketError("commit must be a hex sha prefix of 4 to 40 characters");
  }
  try {
    return git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
  } catch {
    throw new RollbackPacketError(`unknown commit ${ref}`);
  }
}

function resolveCheckpoint(cwd: string, ref: string): string {
  if (!HEX_PREFIX.test(ref)) {
    throw new RollbackPacketError("checkpoint id must be a hex prefix of 4 to 40 characters");
  }
  const matches = listCheckpoints(cwd).filter((entry) => entry.id.startsWith(ref));
  if (matches.length === 0) {
    throw new RollbackPacketError(`unknown checkpoint "${ref}" (see: omc checkpoint list)`);
  }
  if (matches.length > 1) {
    throw new RollbackPacketError(`ambiguous checkpoint id "${ref}"; use more characters`);
  }
  return matches[0].id;
}

function packetId(goalId: string): string {
  const slug = goalId.replace(/[^A-Za-z0-9_-]+/g, "_");
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "");
  return `rollback_${slug}_${stamp}_${randomBytes(3).toString("hex")}`;
}

const VALIDATION_STEP: PlanStep = {
  step_id: "validate_compensation",
  kind: "validation",
  action: "run the validation commands and the public boundary scan",
  requires_gate: false,
  destructive: false,
  automatable_by_agent: true,
};

/**
 * Writes `<packet_id>.json` to the packets folder of the state root. Refuses an unknown trigger, a history rewrite without a checkpoint
 * from `omc checkpoint list`, and an unknown commit. A packet without a commit is written with a warning that names
 * the link command.
 */
export function createRollbackPacket(cwd: string, input: CreatePacketInput, publicText?: PublicTextOptions): CreatePacketResult {
  const goalId = input.goalId.trim();
  if (goalId === "") throw new RollbackPacketError("goal id must not be empty");
  if (input.summary.trim() === "") throw new RollbackPacketError("summary must not be empty");
  if (!(TRIGGER_KINDS as readonly string[]).includes(input.trigger)) {
    throw new RollbackPacketError(`unknown trigger "${input.trigger}" (expected one of: ${TRIGGER_KINDS.join(", ")})`);
  }
  const trigger = input.trigger as TriggerKind;
  const kind = input.kind ?? "git_revert";
  if (kind !== "git_revert" && kind !== "history_rewrite") {
    throw new RollbackPacketError(`unknown kind "${kind}" (expected git_revert or history_rewrite)`);
  }
  if (kind === "history_rewrite" && input.checkpoint === undefined) {
    throw new RollbackPacketError("history_rewrite needs a checkpoint id from omc checkpoint list");
  }

  const commitRefs = input.commit === undefined ? [] : [resolveCommit(cwd, input.commit)];
  const localStateRefs = input.checkpoint === undefined
    ? []
    : [`${CHECKPOINT_REF_PREFIX}${resolveCheckpoint(cwd, input.checkpoint)}`];

  const mainStep: PlanStep = kind === "history_rewrite"
    ? {
        step_id: "rewrite_history",
        kind: "history_rewrite",
        action: "rewrite the affected history to an equivalent clean commit set",
        requires_gate: true,
        destructive: true,
        automatable_by_agent: false,
      }
    : {
        step_id: "revert_linked_commits",
        kind: "git_revert",
        action: "create a normal revert commit for the linked commits",
        requires_gate: false,
        destructive: false,
        automatable_by_agent: true,
      };

  const id = packetId(goalId);
  const packet: RollbackPacket = {
    schema_version: ROLLBACK_PACKET_SCHEMA_VERSION,
    packet_id: id,
    goal_id: goalId,
    created_at: new Date().toISOString(),
    trigger: { kind: trigger, summary: input.summary.trim(), todo_ids: [], source_event_ids: [] },
    scope: {
      repository_refs: { commit_refs: commitRefs, pr_refs: [] },
      todo_ids: [],
      external_resource_refs: [],
      user_visible_surfaces: [],
      local_state_refs: localStateRefs,
    },
    decision: {
      owner: "maintainer",
      required: true,
      reason: kind === "history_rewrite"
        ? "history rewrite is protected and needs the owner's approval"
        : "the owner approves the revert before it is made",
      default_safe_action: "pause_and_monitor",
    },
    plan: [mainStep, VALIDATION_STEP],
    todo_compensation: { complete_todo_ids: [], add_todos: [], supersede_todo_ids: [] },
    validation: {
      commands: [DEFAULT_VALIDATION_COMMAND],
      public_boundary_scan_required: true,
      success_criteria: ["the validation commands pass"],
    },
    boundary: {
      raw_task_text_recorded: false,
      raw_logs_recorded: false,
      raw_trajectory_recorded: false,
      raw_session_transcript_recorded: false,
      credential_values_recorded: false,
      absolute_paths_recorded: false,
    },
  };
  rollbackPacketSchema.parse(packet);

  // The text is checked before anything is written. A refused packet names the finding codes only, never the matched text.
  const textCodes = [...new Set(checkRollbackPacketData(packet, { goalLinked: false, publicText }).map((finding) => finding.code))]
    .filter((code) => TEXT_FINDING_CODES.has(code));
  if (textCodes.length > 0) {
    throw new RollbackPacketError(`packet text holds private-looking content (${textCodes.join(", ")}); nothing is written`);
  }

  const warnings: string[] = [];
  if (commitRefs.length === 0) {
    warnings.push(`packet links no commit; once the commit exists run: omc rollback-packet link --commit <sha> --goal-id ${goalId}`);
  }

  const dir = packetsDir(cwd);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${id}.json`);
  writeFileSync(file, `${JSON.stringify(packet, null, 2)}\n`, { flag: "wx" });
  return { packet, file, warnings };
}

function readLinkage(cwd: string): LinkRow[] {
  const file = join(packetsDir(cwd), LINKAGE_FILE);
  if (!existsSync(file)) return [];
  const rows: LinkRow[] = [];
  readFileSync(file, "utf8").split("\n").forEach((line, index) => {
    if (line.trim() === "") return;
    try {
      rows.push(JSON.parse(line) as LinkRow);
    } catch {
      throw new RollbackPacketError(`${LINKAGE_FILE} line ${index + 1} is not valid JSON`);
    }
  });
  return rows;
}

/** Records that a commit compensates, supersedes or validates a goal (appends to `linkage.jsonl`). */
export function linkCommit(cwd: string, commit: string, goalId: string, relation: LinkRelation = "compensates"): LinkRow {
  const goal = goalId.trim();
  if (goal === "") throw new RollbackPacketError("goal id must not be empty");
  if (!(LINK_RELATIONS as readonly string[]).includes(relation)) {
    throw new RollbackPacketError(`unknown relation "${relation}" (expected one of: ${LINK_RELATIONS.join(", ")})`);
  }
  const row: LinkRow = { commit: resolveCommit(cwd, commit), goal_id: goal, relation, linked_at: new Date().toISOString() };
  const dir = packetsDir(cwd);
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, LINKAGE_FILE), `${JSON.stringify(row)}\n`);
  return row;
}

/** Links recorded for a commit (its full sha, or a hex prefix). */
export function showCommitLinks(cwd: string, commit: string): LinkRow[] {
  const full = resolveCommit(cwd, commit);
  return readLinkage(cwd).filter((row) => row.commit === full);
}

/** A packet file path (a path, or a packet id in the packets folder). */
function packetFile(cwd: string, ref: string): string {
  if (ref.endsWith(".json") || ref.includes("/")) return resolve(cwd, ref);
  if (!PACKET_ID.test(ref)) throw new RollbackPacketError(`invalid packet id "${ref}"`);
  return join(packetsDir(cwd), `${ref}.json`);
}

/** Checks a packet by path or packet id. An empty array means the packet passes. */
export function checkRollbackPacket(cwd: string, ref: string, publicText?: PublicTextOptions): PacketFinding[] {
  const file = packetFile(cwd, ref);
  if (!existsSync(file)) throw new RollbackPacketError(`no packet file ${ref}`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new RollbackPacketError(`packet ${ref} is not valid JSON`);
  }
  const goalId = typeof raw === "object" && raw !== null ? (raw as { goal_id?: unknown }).goal_id : undefined;
  const goalLinked = typeof goalId === "string" && readLinkage(cwd).some((row) => row.goal_id === goalId);
  return checkRollbackPacketData(raw, { goalLinked, publicText });
}
