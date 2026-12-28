/**
 * rollback_packet_v0: a plan and evidence packet for compensating a delivery step.
 *
 * Field names, trigger kinds and plan step kinds follow the protocol document of loopx
 * (Apache-2.0, docs/reference/protocols/rollback-packet-v0.md). The text is written here
 * from the protocol, not copied. A packet is a plan, not permission to act.
 */
import { z } from "zod";
export declare const ROLLBACK_PACKET_SCHEMA_VERSION = "rollback_packet_v0";
export declare const TRIGGER_KINDS: readonly ["validation_regression", "public_boundary_leak", "operator_request", "external_setup_partial_failure", "wrong_owner_or_lane", "bad_state_projection", "release_or_publish_mistake"];
export declare const STEP_KINDS: readonly ["git_revert", "fix_forward", "history_rewrite", "state_compensation", "external_cleanup", "support_request", "todo_supersede", "validation"];
/** Steps that act on a provider's side; they need a gate even when the step is not marked destructive. */
export declare const PROVIDER_STEP_KINDS: ReadonlySet<string>;
/** Prefix of the `local_state_refs` entry that names a recovery point from `omc checkpoint list`. */
export declare const CHECKPOINT_REF_PREFIX = "checkpoint:";
export declare const rollbackPacketSchema: z.ZodObject<{
    schema_version: z.ZodLiteral<"rollback_packet_v0">;
    packet_id: z.ZodString;
    goal_id: z.ZodString;
    created_at: z.ZodString;
    trigger: z.ZodObject<{
        kind: z.ZodEnum<["validation_regression", "public_boundary_leak", "operator_request", "external_setup_partial_failure", "wrong_owner_or_lane", "bad_state_projection", "release_or_publish_mistake"]>;
        summary: z.ZodString;
        todo_ids: z.ZodArray<z.ZodString, "many">;
        source_event_ids: z.ZodArray<z.ZodString, "many">;
    }, "strip", z.ZodTypeAny, {
        kind: "validation_regression" | "public_boundary_leak" | "operator_request" | "external_setup_partial_failure" | "wrong_owner_or_lane" | "bad_state_projection" | "release_or_publish_mistake";
        summary: string;
        todo_ids: string[];
        source_event_ids: string[];
    }, {
        kind: "validation_regression" | "public_boundary_leak" | "operator_request" | "external_setup_partial_failure" | "wrong_owner_or_lane" | "bad_state_projection" | "release_or_publish_mistake";
        summary: string;
        todo_ids: string[];
        source_event_ids: string[];
    }>;
    scope: z.ZodObject<{
        repository_refs: z.ZodObject<{
            commit_refs: z.ZodArray<z.ZodString, "many">;
            pr_refs: z.ZodArray<z.ZodString, "many">;
        }, "strip", z.ZodTypeAny, {
            commit_refs: string[];
            pr_refs: string[];
        }, {
            commit_refs: string[];
            pr_refs: string[];
        }>;
        todo_ids: z.ZodArray<z.ZodString, "many">;
        external_resource_refs: z.ZodArray<z.ZodString, "many">;
        user_visible_surfaces: z.ZodArray<z.ZodString, "many">;
        local_state_refs: z.ZodArray<z.ZodString, "many">;
    }, "strip", z.ZodTypeAny, {
        todo_ids: string[];
        repository_refs: {
            commit_refs: string[];
            pr_refs: string[];
        };
        external_resource_refs: string[];
        user_visible_surfaces: string[];
        local_state_refs: string[];
    }, {
        todo_ids: string[];
        repository_refs: {
            commit_refs: string[];
            pr_refs: string[];
        };
        external_resource_refs: string[];
        user_visible_surfaces: string[];
        local_state_refs: string[];
    }>;
    decision: z.ZodObject<{
        owner: z.ZodString;
        required: z.ZodBoolean;
        reason: z.ZodString;
        default_safe_action: z.ZodString;
    }, "strip", z.ZodTypeAny, {
        reason: string;
        required: boolean;
        owner: string;
        default_safe_action: string;
    }, {
        reason: string;
        required: boolean;
        owner: string;
        default_safe_action: string;
    }>;
    plan: z.ZodArray<z.ZodObject<{
        step_id: z.ZodString;
        kind: z.ZodEnum<["git_revert", "fix_forward", "history_rewrite", "state_compensation", "external_cleanup", "support_request", "todo_supersede", "validation"]>;
        action: z.ZodString;
        requires_gate: z.ZodBoolean;
        destructive: z.ZodBoolean;
        automatable_by_agent: z.ZodBoolean;
    }, "strip", z.ZodTypeAny, {
        kind: "validation" | "git_revert" | "fix_forward" | "history_rewrite" | "state_compensation" | "external_cleanup" | "support_request" | "todo_supersede";
        action: string;
        step_id: string;
        requires_gate: boolean;
        destructive: boolean;
        automatable_by_agent: boolean;
    }, {
        kind: "validation" | "git_revert" | "fix_forward" | "history_rewrite" | "state_compensation" | "external_cleanup" | "support_request" | "todo_supersede";
        action: string;
        step_id: string;
        requires_gate: boolean;
        destructive: boolean;
        automatable_by_agent: boolean;
    }>, "many">;
    todo_compensation: z.ZodObject<{
        complete_todo_ids: z.ZodArray<z.ZodString, "many">;
        add_todos: z.ZodArray<z.ZodObject<{
            role: z.ZodString;
            task_class: z.ZodString;
            title: z.ZodString;
        }, "strip", z.ZodTypeAny, {
            role: string;
            title: string;
            task_class: string;
        }, {
            role: string;
            title: string;
            task_class: string;
        }>, "many">;
        supersede_todo_ids: z.ZodArray<z.ZodString, "many">;
    }, "strip", z.ZodTypeAny, {
        complete_todo_ids: string[];
        add_todos: {
            role: string;
            title: string;
            task_class: string;
        }[];
        supersede_todo_ids: string[];
    }, {
        complete_todo_ids: string[];
        add_todos: {
            role: string;
            title: string;
            task_class: string;
        }[];
        supersede_todo_ids: string[];
    }>;
    validation: z.ZodObject<{
        commands: z.ZodArray<z.ZodString, "many">;
        public_boundary_scan_required: z.ZodBoolean;
        success_criteria: z.ZodArray<z.ZodString, "many">;
    }, "strip", z.ZodTypeAny, {
        commands: string[];
        public_boundary_scan_required: boolean;
        success_criteria: string[];
    }, {
        commands: string[];
        public_boundary_scan_required: boolean;
        success_criteria: string[];
    }>;
    boundary: z.ZodObject<{
        raw_task_text_recorded: z.ZodBoolean;
        raw_logs_recorded: z.ZodBoolean;
        raw_trajectory_recorded: z.ZodBoolean;
        raw_session_transcript_recorded: z.ZodBoolean;
        credential_values_recorded: z.ZodBoolean;
        absolute_paths_recorded: z.ZodBoolean;
    }, "strip", z.ZodTypeAny, {
        raw_task_text_recorded: boolean;
        raw_logs_recorded: boolean;
        raw_trajectory_recorded: boolean;
        raw_session_transcript_recorded: boolean;
        credential_values_recorded: boolean;
        absolute_paths_recorded: boolean;
    }, {
        raw_task_text_recorded: boolean;
        raw_logs_recorded: boolean;
        raw_trajectory_recorded: boolean;
        raw_session_transcript_recorded: boolean;
        credential_values_recorded: boolean;
        absolute_paths_recorded: boolean;
    }>;
}, "strip", z.ZodTypeAny, {
    plan: {
        kind: "validation" | "git_revert" | "fix_forward" | "history_rewrite" | "state_compensation" | "external_cleanup" | "support_request" | "todo_supersede";
        action: string;
        step_id: string;
        requires_gate: boolean;
        destructive: boolean;
        automatable_by_agent: boolean;
    }[];
    created_at: string;
    schema_version: "rollback_packet_v0";
    validation: {
        commands: string[];
        public_boundary_scan_required: boolean;
        success_criteria: string[];
    };
    scope: {
        todo_ids: string[];
        repository_refs: {
            commit_refs: string[];
            pr_refs: string[];
        };
        external_resource_refs: string[];
        user_visible_surfaces: string[];
        local_state_refs: string[];
    };
    decision: {
        reason: string;
        required: boolean;
        owner: string;
        default_safe_action: string;
    };
    trigger: {
        kind: "validation_regression" | "public_boundary_leak" | "operator_request" | "external_setup_partial_failure" | "wrong_owner_or_lane" | "bad_state_projection" | "release_or_publish_mistake";
        summary: string;
        todo_ids: string[];
        source_event_ids: string[];
    };
    boundary: {
        raw_task_text_recorded: boolean;
        raw_logs_recorded: boolean;
        raw_trajectory_recorded: boolean;
        raw_session_transcript_recorded: boolean;
        credential_values_recorded: boolean;
        absolute_paths_recorded: boolean;
    };
    goal_id: string;
    packet_id: string;
    todo_compensation: {
        complete_todo_ids: string[];
        add_todos: {
            role: string;
            title: string;
            task_class: string;
        }[];
        supersede_todo_ids: string[];
    };
}, {
    plan: {
        kind: "validation" | "git_revert" | "fix_forward" | "history_rewrite" | "state_compensation" | "external_cleanup" | "support_request" | "todo_supersede";
        action: string;
        step_id: string;
        requires_gate: boolean;
        destructive: boolean;
        automatable_by_agent: boolean;
    }[];
    created_at: string;
    schema_version: "rollback_packet_v0";
    validation: {
        commands: string[];
        public_boundary_scan_required: boolean;
        success_criteria: string[];
    };
    scope: {
        todo_ids: string[];
        repository_refs: {
            commit_refs: string[];
            pr_refs: string[];
        };
        external_resource_refs: string[];
        user_visible_surfaces: string[];
        local_state_refs: string[];
    };
    decision: {
        reason: string;
        required: boolean;
        owner: string;
        default_safe_action: string;
    };
    trigger: {
        kind: "validation_regression" | "public_boundary_leak" | "operator_request" | "external_setup_partial_failure" | "wrong_owner_or_lane" | "bad_state_projection" | "release_or_publish_mistake";
        summary: string;
        todo_ids: string[];
        source_event_ids: string[];
    };
    boundary: {
        raw_task_text_recorded: boolean;
        raw_logs_recorded: boolean;
        raw_trajectory_recorded: boolean;
        raw_session_transcript_recorded: boolean;
        credential_values_recorded: boolean;
        absolute_paths_recorded: boolean;
    };
    goal_id: string;
    packet_id: string;
    todo_compensation: {
        complete_todo_ids: string[];
        add_todos: {
            role: string;
            title: string;
            task_class: string;
        }[];
        supersede_todo_ids: string[];
    };
}>;
export type RollbackPacket = z.infer<typeof rollbackPacketSchema>;
export type PlanStep = RollbackPacket["plan"][number];
export type TriggerKind = (typeof TRIGGER_KINDS)[number];
export type StepKind = (typeof STEP_KINDS)[number];
