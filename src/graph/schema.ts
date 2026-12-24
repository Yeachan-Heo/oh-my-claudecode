/**
 * Graph Core strict Zod content schemas.
 *
 * Contract-authored from spec `deep-interview-issue-3570-graph-core.md` and the
 * ralplan stage-04 revision (`pending-approval.md`); oracle `99ffe31` used only
 * for behavioral cross-checks, never as import authority or copied structure.
 *
 * Exported parser utilities (`parseGraphDescriptorShape`, `parseGraphNodeResult`,
 * `parseGraphApprovalDecision`, `parseGraphEvidenceReference`) throw `ZodError`
 * BY DOCUMENTED CONTRACT; callers that need a closed error boundary wrap them.
 */

import { z } from "zod";

import { WHEN_MAX_LENGTH } from "./when.js";
import type {
  GraphApprovalDecision,
  GraphDescriptor,
  GraphEvidenceReference,
  GraphNodeResult,
} from "./types.js";

/** Stable identifier: 1–128 chars, ASCII alphanumeric first, then `[A-Za-z0-9._:-]`. */
export const idSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/, "must be a stable identifier");

/** Long-form text bound (goal, instructions, command, prompt). */
export const textSchema = z.string().min(1).max(32_768);

const sideEffectFreeSchema = z
  .object({ policy: z.literal("side_effect_free") })
  .strict();
const idempotentSchema = z
  .object({
    policy: z.literal("idempotent"),
    idempotency_key_template: z.string().min(1).max(512),
  })
  .strict();
const reconcileSchema = z.object({ policy: z.literal("reconcile") }).strict();

const graphEffectPolicySchema = z.discriminatedUnion("policy", [
  sideEffectFreeSchema,
  idempotentSchema,
  reconcileSchema,
]);

const nodeBase = {
  id: idSchema,
  title: z.string().min(1).max(256),
};
const executableNodeBase = {
  ...nodeBase,
  timeout_ms: z.number().int().min(100).max(86_400_000),
  max_attempts: z.number().int().min(1).max(20),
  effect_policy: graphEffectPolicySchema,
  when: z.string().min(1).max(WHEN_MAX_LENGTH).optional(),
  on_unavailable: z.enum(["run", "skip"]).optional(),
  skip_route: idSchema.optional(),
};

export const graphAgentNodeSchema = z
  .object({
    ...executableNodeBase,
    kind: z.literal("agent"),
    instructions: textSchema,
  })
  .strict();
export const graphCommandNodeSchema = z
  .object({
    ...executableNodeBase,
    kind: z.literal("command"),
    command: textSchema,
  })
  .strict();
export const graphHumanApprovalNodeSchema = z
  .object({
    ...nodeBase,
    kind: z.literal("human-approval"),
    prompt: textSchema,
  })
  .strict();
const humanAskFieldSchema = z
  .object({
    name: idSchema,
    type: z.enum(["string", "number", "boolean", "enum", "filepath"]),
    required: z.boolean(),
    values: z.array(z.string().min(1).max(256)).min(1).max(64).optional(),
  })
  .strict();
export const graphHumanAskNodeSchema = z
  .object({
    ...nodeBase,
    kind: z.literal("human-ask"),
    prompt: textSchema,
    fields: z.array(humanAskFieldSchema).min(1).max(32),
    timeout_ms: z.number().int().min(100).max(2_592_000_000).default(604_800_000),
    publish: z.array(idSchema).max(32).optional(),
  })
  .strict();
const gateRepoSchema = z
  .string()
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9._-]+$/, "must be owner/repo");
const GATE_TIMEOUT_DEFAULT_MS = 604_800_000;
export const gateSpecSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("timer"), wait_ms: z.number().int().min(1_000).max(2_592_000_000) }).strict(),
  z
    .object({
      type: z.literal("gh_run"),
      run_id: z.string().regex(/^\d{1,18}$/, "must be a run number"),
      repo: gateRepoSchema.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal("gh_pr"),
      number: z.number().int().min(1).max(2_147_483_647),
      repo: gateRepoSchema.optional(),
    })
    .strict(),
]);
export const graphGateNodeSchema = z
  .object({
    ...nodeBase,
    kind: z.literal("gate"),
    gate: gateSpecSchema,
    timeout_ms: z.number().int().min(100).max(2_592_000_000).default(GATE_TIMEOUT_DEFAULT_MS),
    poll_interval_ms: z.number().int().min(5_000).max(86_400_000).default(30_000),
    escalate: z.boolean().default(false),
  })
  .strict();
export const graphJoinNodeSchema = z
  .object({
    ...nodeBase,
    kind: z.literal("join"),
    fan_out_node_id: idSchema,
    input_branch_ids: z.array(idSchema).min(2).max(64),
  })
  .strict();

export const graphNodeSchema = z.discriminatedUnion("kind", [
  graphAgentNodeSchema,
  graphCommandNodeSchema,
  graphHumanApprovalNodeSchema,
  graphHumanAskNodeSchema,
  graphGateNodeSchema,
  graphJoinNodeSchema,
]);

const edgeBase = { id: idSchema, from: idSchema, to: idSchema };
export const graphFixedEdgeSchema = z
  .object({ ...edgeBase, kind: z.literal("fixed") })
  .strict();
export const graphConditionalEdgeSchema = z
  .object({ ...edgeBase, kind: z.literal("conditional"), route: idSchema })
  .strict();
export const graphFanOutEdgeSchema = z
  .object({
    ...edgeBase,
    kind: z.literal("fan_out"),
    branch_id: idSchema,
    owner_join_id: idSchema,
  })
  .strict();
export const graphBackEdgeSchema = z
  .object({
    ...edgeBase,
    kind: z.literal("back_edge"),
    route: idSchema,
    max_traversals: z.number().int().min(1).max(100),
  })
  .strict();

export const graphEdgeSchema = z.discriminatedUnion("kind", [
  graphFixedEdgeSchema,
  graphConditionalEdgeSchema,
  graphFanOutEdgeSchema,
  graphBackEdgeSchema,
]);

export const graphDescriptorSchema = z
  .object({
    descriptor_version: z.literal(1),
    run_id: idSchema,
    revision_id: idSchema,
    goal: textSchema,
    nodes: z.array(graphNodeSchema).min(1).max(1_000),
    edges: z.array(graphEdgeSchema).max(5_000),
    entry_node_ids: z.array(idSchema).min(1).max(64),
    concurrency_limit: z.number().int().min(1).max(64),
    terminal_verification_node_id: idSchema,
    descriptor_hash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  })
  .strict();

export const graphEvidenceReferenceSchema = z
  .object({
    kind: z.enum(["file", "command", "test", "human", "url"]),
    ref: z.string().min(1).max(2_048),
    summary: z.string().max(2_048).optional(),
  })
  .strict();

export const graphNodeResultSchema = z
  .object({
    outcome: z.enum(["succeeded", "failed"]),
    attempt_id: idSchema,
    route: idSchema.optional(),
    output_summary: z.string().max(8_192).optional(),
    evidence_refs: z.array(graphEvidenceReferenceSchema).max(64),
    external_idempotency_key: z.string().min(1).max(512).optional(),
  })
  .strict();

export const graphApprovalDecisionSchema = z
  .object({
    decision: z.enum(["approved", "denied"]),
    evidence_refs: z.array(graphEvidenceReferenceSchema).max(64),
    output_summary: z.string().max(8_192).optional(),
  })
  .strict();

/** Strict shape parse; throws `ZodError` by documented contract. */
export function parseGraphDescriptorShape(input: unknown): GraphDescriptor {
  return graphDescriptorSchema.parse(withTimerGateTimeouts(input));
}

/**
 * A timer gate node that omits timeout_ms gets the default timeout, raised to its wait when the wait is longer,
 * so that the wait can end before the deadline. An explicit timeout_ms is kept and checked by the validation.
 */
function withTimerGateTimeouts(input: unknown): unknown {
  if (typeof input !== "object" || input === null || !Array.isArray((input as { nodes?: unknown }).nodes)) {
    return input;
  }
  const nodes = (input as { nodes: unknown[] }).nodes.map((node) => {
    if (typeof node !== "object" || node === null) return node;
    const candidate = node as { kind?: unknown; timeout_ms?: unknown; gate?: unknown };
    if (candidate.kind !== "gate" || candidate.timeout_ms !== undefined) return node;
    const gate = candidate.gate as { type?: unknown; wait_ms?: unknown } | null | undefined;
    if (typeof gate !== "object" || gate === null || gate.type !== "timer" || typeof gate.wait_ms !== "number") {
      return node;
    }
    return { ...node, timeout_ms: Math.max(GATE_TIMEOUT_DEFAULT_MS, gate.wait_ms) };
  });
  return { ...(input as object), nodes };
}

/** Strict shape parse; throws `ZodError` by documented contract. */
export function parseGraphNodeResult(input: unknown): GraphNodeResult {
  return graphNodeResultSchema.parse(input);
}

/** Strict shape parse; throws `ZodError` by documented contract. */
export function parseGraphApprovalDecision(
  input: unknown,
): GraphApprovalDecision {
  return graphApprovalDecisionSchema.parse(input);
}

/** Strict shape parse; throws `ZodError` by documented contract. */
export function parseGraphEvidenceReference(
  input: unknown,
): GraphEvidenceReference {
  return graphEvidenceReferenceSchema.parse(input);
}

/**
 * Non-throwing stable-id predicate: `true` iff the value is a string matching
 * `idSchema` (1–128 chars, stable charset). Used by the scheduler for identity
 * values, entry identity keys/values, and identity-map keys.
 */
export function isValidStableId(value: unknown): boolean {
  return typeof value === "string" && idSchema.safeParse(value).success;
}
