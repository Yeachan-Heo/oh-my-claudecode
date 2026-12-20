/**
 * rollback_packet_v0: a plan and evidence packet for compensating a delivery step.
 *
 * Field names, trigger kinds and plan step kinds follow the protocol document of loopx
 * (Apache-2.0, docs/reference/protocols/rollback-packet-v0.md). The text is written here
 * from the protocol, not copied. A packet is a plan, not permission to act.
 */

import { z } from "zod";

export const ROLLBACK_PACKET_SCHEMA_VERSION = "rollback_packet_v0";

export const TRIGGER_KINDS = [
  "validation_regression",
  "public_boundary_leak",
  "operator_request",
  "external_setup_partial_failure",
  "wrong_owner_or_lane",
  "bad_state_projection",
  "release_or_publish_mistake",
] as const;

export const STEP_KINDS = [
  "git_revert",
  "fix_forward",
  "history_rewrite",
  "state_compensation",
  "external_cleanup",
  "support_request",
  "todo_supersede",
  "validation",
] as const;

/** Steps that act on a provider's side; they need a gate even when the step is not marked destructive. */
export const PROVIDER_STEP_KINDS: ReadonlySet<string> = new Set(["external_cleanup", "support_request"]);

/** Prefix of the `local_state_refs` entry that names a recovery point from `omc checkpoint list`. */
export const CHECKPOINT_REF_PREFIX = "checkpoint:";

const text = z.string().min(1);
const textList = z.array(text);

export const rollbackPacketSchema = z.object({
  schema_version: z.literal(ROLLBACK_PACKET_SCHEMA_VERSION),
  packet_id: text,
  goal_id: text,
  created_at: text,
  trigger: z.object({
    kind: z.enum(TRIGGER_KINDS),
    summary: text,
    todo_ids: textList,
    source_event_ids: textList,
  }),
  scope: z.object({
    repository_refs: z.object({
      commit_refs: textList,
      pr_refs: textList,
    }),
    todo_ids: textList,
    external_resource_refs: textList,
    user_visible_surfaces: textList,
    local_state_refs: textList,
  }),
  decision: z.object({
    owner: text,
    required: z.boolean(),
    reason: text,
    default_safe_action: text,
  }),
  plan: z.array(
    z.object({
      step_id: text,
      kind: z.enum(STEP_KINDS),
      action: text,
      requires_gate: z.boolean(),
      destructive: z.boolean(),
      automatable_by_agent: z.boolean(),
    }),
  ).min(1),
  todo_compensation: z.object({
    complete_todo_ids: textList,
    add_todos: z.array(
      z.object({
        role: text,
        task_class: text,
        title: text,
      }),
    ),
    supersede_todo_ids: textList,
  }),
  validation: z.object({
    commands: textList,
    public_boundary_scan_required: z.boolean(),
    success_criteria: textList,
  }),
  boundary: z.object({
    raw_task_text_recorded: z.boolean(),
    raw_logs_recorded: z.boolean(),
    raw_trajectory_recorded: z.boolean(),
    raw_session_transcript_recorded: z.boolean(),
    credential_values_recorded: z.boolean(),
    absolute_paths_recorded: z.boolean(),
  }),
});

export type RollbackPacket = z.infer<typeof rollbackPacketSchema>;
export type PlanStep = RollbackPacket["plan"][number];
export type TriggerKind = (typeof TRIGGER_KINDS)[number];
export type StepKind = (typeof STEP_KINDS)[number];
