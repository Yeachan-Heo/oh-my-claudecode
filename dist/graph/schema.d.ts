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
import type { GraphApprovalDecision, GraphDescriptor, GraphEvidenceReference, GraphNodeResult } from "./types.js";
/** Stable identifier: 1–128 chars, ASCII alphanumeric first, then `[A-Za-z0-9._:-]`. */
export declare const idSchema: z.ZodString;
/** Long-form text bound (goal, instructions, command, prompt). */
export declare const textSchema: z.ZodString;
export declare const graphAgentNodeSchema: z.ZodObject<{
    kind: z.ZodLiteral<"agent">;
    instructions: z.ZodString;
    timeout_ms: z.ZodNumber;
    max_attempts: z.ZodNumber;
    effect_policy: z.ZodDiscriminatedUnion<"policy", [z.ZodObject<{
        policy: z.ZodLiteral<"side_effect_free">;
    }, "strict", z.ZodTypeAny, {
        policy: "side_effect_free";
    }, {
        policy: "side_effect_free";
    }>, z.ZodObject<{
        policy: z.ZodLiteral<"idempotent">;
        idempotency_key_template: z.ZodString;
    }, "strict", z.ZodTypeAny, {
        policy: "idempotent";
        idempotency_key_template: string;
    }, {
        policy: "idempotent";
        idempotency_key_template: string;
    }>, z.ZodObject<{
        policy: z.ZodLiteral<"reconcile">;
    }, "strict", z.ZodTypeAny, {
        policy: "reconcile";
    }, {
        policy: "reconcile";
    }>]>;
    when: z.ZodOptional<z.ZodString>;
    on_unavailable: z.ZodOptional<z.ZodEnum<["run", "skip"]>>;
    skip_route: z.ZodOptional<z.ZodString>;
    id: z.ZodString;
    title: z.ZodString;
}, "strict", z.ZodTypeAny, {
    id: string;
    kind: "agent";
    title: string;
    instructions: string;
    timeout_ms: number;
    max_attempts: number;
    effect_policy: {
        policy: "side_effect_free";
    } | {
        policy: "idempotent";
        idempotency_key_template: string;
    } | {
        policy: "reconcile";
    };
    when?: string | undefined;
    on_unavailable?: "run" | "skip" | undefined;
    skip_route?: string | undefined;
}, {
    id: string;
    kind: "agent";
    title: string;
    instructions: string;
    timeout_ms: number;
    max_attempts: number;
    effect_policy: {
        policy: "side_effect_free";
    } | {
        policy: "idempotent";
        idempotency_key_template: string;
    } | {
        policy: "reconcile";
    };
    when?: string | undefined;
    on_unavailable?: "run" | "skip" | undefined;
    skip_route?: string | undefined;
}>;
export declare const graphCommandNodeSchema: z.ZodObject<{
    kind: z.ZodLiteral<"command">;
    command: z.ZodString;
    timeout_ms: z.ZodNumber;
    max_attempts: z.ZodNumber;
    effect_policy: z.ZodDiscriminatedUnion<"policy", [z.ZodObject<{
        policy: z.ZodLiteral<"side_effect_free">;
    }, "strict", z.ZodTypeAny, {
        policy: "side_effect_free";
    }, {
        policy: "side_effect_free";
    }>, z.ZodObject<{
        policy: z.ZodLiteral<"idempotent">;
        idempotency_key_template: z.ZodString;
    }, "strict", z.ZodTypeAny, {
        policy: "idempotent";
        idempotency_key_template: string;
    }, {
        policy: "idempotent";
        idempotency_key_template: string;
    }>, z.ZodObject<{
        policy: z.ZodLiteral<"reconcile">;
    }, "strict", z.ZodTypeAny, {
        policy: "reconcile";
    }, {
        policy: "reconcile";
    }>]>;
    when: z.ZodOptional<z.ZodString>;
    on_unavailable: z.ZodOptional<z.ZodEnum<["run", "skip"]>>;
    skip_route: z.ZodOptional<z.ZodString>;
    id: z.ZodString;
    title: z.ZodString;
}, "strict", z.ZodTypeAny, {
    command: string;
    id: string;
    kind: "command";
    title: string;
    timeout_ms: number;
    max_attempts: number;
    effect_policy: {
        policy: "side_effect_free";
    } | {
        policy: "idempotent";
        idempotency_key_template: string;
    } | {
        policy: "reconcile";
    };
    when?: string | undefined;
    on_unavailable?: "run" | "skip" | undefined;
    skip_route?: string | undefined;
}, {
    command: string;
    id: string;
    kind: "command";
    title: string;
    timeout_ms: number;
    max_attempts: number;
    effect_policy: {
        policy: "side_effect_free";
    } | {
        policy: "idempotent";
        idempotency_key_template: string;
    } | {
        policy: "reconcile";
    };
    when?: string | undefined;
    on_unavailable?: "run" | "skip" | undefined;
    skip_route?: string | undefined;
}>;
export declare const graphHumanApprovalNodeSchema: z.ZodObject<{
    kind: z.ZodLiteral<"human-approval">;
    prompt: z.ZodString;
    id: z.ZodString;
    title: z.ZodString;
}, "strict", z.ZodTypeAny, {
    prompt: string;
    id: string;
    kind: "human-approval";
    title: string;
}, {
    prompt: string;
    id: string;
    kind: "human-approval";
    title: string;
}>;
export declare const graphHumanAskNodeSchema: z.ZodObject<{
    kind: z.ZodLiteral<"human-ask">;
    prompt: z.ZodString;
    fields: z.ZodArray<z.ZodObject<{
        name: z.ZodString;
        type: z.ZodEnum<["string", "number", "boolean", "enum", "filepath"]>;
        required: z.ZodBoolean;
        values: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    }, "strict", z.ZodTypeAny, {
        name: string;
        type: "string" | "number" | "boolean" | "enum" | "filepath";
        required: boolean;
        values?: string[] | undefined;
    }, {
        name: string;
        type: "string" | "number" | "boolean" | "enum" | "filepath";
        required: boolean;
        values?: string[] | undefined;
    }>, "many">;
    timeout_ms: z.ZodDefault<z.ZodNumber>;
    publish: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    id: z.ZodString;
    title: z.ZodString;
}, "strict", z.ZodTypeAny, {
    prompt: string;
    id: string;
    kind: "human-ask";
    title: string;
    fields: {
        name: string;
        type: "string" | "number" | "boolean" | "enum" | "filepath";
        required: boolean;
        values?: string[] | undefined;
    }[];
    timeout_ms: number;
    publish?: string[] | undefined;
}, {
    prompt: string;
    id: string;
    kind: "human-ask";
    title: string;
    fields: {
        name: string;
        type: "string" | "number" | "boolean" | "enum" | "filepath";
        required: boolean;
        values?: string[] | undefined;
    }[];
    publish?: string[] | undefined;
    timeout_ms?: number | undefined;
}>;
export declare const gateSpecSchema: z.ZodDiscriminatedUnion<"type", [z.ZodObject<{
    type: z.ZodLiteral<"timer">;
    wait_ms: z.ZodNumber;
}, "strict", z.ZodTypeAny, {
    type: "timer";
    wait_ms: number;
}, {
    type: "timer";
    wait_ms: number;
}>, z.ZodObject<{
    type: z.ZodLiteral<"gh_run">;
    run_id: z.ZodString;
    repo: z.ZodOptional<z.ZodString>;
}, "strict", z.ZodTypeAny, {
    type: "gh_run";
    run_id: string;
    repo?: string | undefined;
}, {
    type: "gh_run";
    run_id: string;
    repo?: string | undefined;
}>, z.ZodObject<{
    type: z.ZodLiteral<"gh_pr">;
    number: z.ZodNumber;
    repo: z.ZodOptional<z.ZodString>;
}, "strict", z.ZodTypeAny, {
    number: number;
    type: "gh_pr";
    repo?: string | undefined;
}, {
    number: number;
    type: "gh_pr";
    repo?: string | undefined;
}>]>;
export declare const graphGateNodeSchema: z.ZodObject<{
    kind: z.ZodLiteral<"gate">;
    gate: z.ZodDiscriminatedUnion<"type", [z.ZodObject<{
        type: z.ZodLiteral<"timer">;
        wait_ms: z.ZodNumber;
    }, "strict", z.ZodTypeAny, {
        type: "timer";
        wait_ms: number;
    }, {
        type: "timer";
        wait_ms: number;
    }>, z.ZodObject<{
        type: z.ZodLiteral<"gh_run">;
        run_id: z.ZodString;
        repo: z.ZodOptional<z.ZodString>;
    }, "strict", z.ZodTypeAny, {
        type: "gh_run";
        run_id: string;
        repo?: string | undefined;
    }, {
        type: "gh_run";
        run_id: string;
        repo?: string | undefined;
    }>, z.ZodObject<{
        type: z.ZodLiteral<"gh_pr">;
        number: z.ZodNumber;
        repo: z.ZodOptional<z.ZodString>;
    }, "strict", z.ZodTypeAny, {
        number: number;
        type: "gh_pr";
        repo?: string | undefined;
    }, {
        number: number;
        type: "gh_pr";
        repo?: string | undefined;
    }>]>;
    timeout_ms: z.ZodDefault<z.ZodNumber>;
    poll_interval_ms: z.ZodDefault<z.ZodNumber>;
    escalate: z.ZodDefault<z.ZodBoolean>;
    id: z.ZodString;
    title: z.ZodString;
}, "strict", z.ZodTypeAny, {
    id: string;
    kind: "gate";
    title: string;
    escalate: boolean;
    gate: {
        type: "timer";
        wait_ms: number;
    } | {
        type: "gh_run";
        run_id: string;
        repo?: string | undefined;
    } | {
        number: number;
        type: "gh_pr";
        repo?: string | undefined;
    };
    timeout_ms: number;
    poll_interval_ms: number;
}, {
    id: string;
    kind: "gate";
    title: string;
    gate: {
        type: "timer";
        wait_ms: number;
    } | {
        type: "gh_run";
        run_id: string;
        repo?: string | undefined;
    } | {
        number: number;
        type: "gh_pr";
        repo?: string | undefined;
    };
    escalate?: boolean | undefined;
    timeout_ms?: number | undefined;
    poll_interval_ms?: number | undefined;
}>;
export declare const graphJoinNodeSchema: z.ZodObject<{
    kind: z.ZodLiteral<"join">;
    fan_out_node_id: z.ZodString;
    input_branch_ids: z.ZodArray<z.ZodString, "many">;
    id: z.ZodString;
    title: z.ZodString;
}, "strict", z.ZodTypeAny, {
    id: string;
    kind: "join";
    title: string;
    fan_out_node_id: string;
    input_branch_ids: string[];
}, {
    id: string;
    kind: "join";
    title: string;
    fan_out_node_id: string;
    input_branch_ids: string[];
}>;
export declare const graphNodeSchema: z.ZodDiscriminatedUnion<"kind", [z.ZodObject<{
    kind: z.ZodLiteral<"agent">;
    instructions: z.ZodString;
    timeout_ms: z.ZodNumber;
    max_attempts: z.ZodNumber;
    effect_policy: z.ZodDiscriminatedUnion<"policy", [z.ZodObject<{
        policy: z.ZodLiteral<"side_effect_free">;
    }, "strict", z.ZodTypeAny, {
        policy: "side_effect_free";
    }, {
        policy: "side_effect_free";
    }>, z.ZodObject<{
        policy: z.ZodLiteral<"idempotent">;
        idempotency_key_template: z.ZodString;
    }, "strict", z.ZodTypeAny, {
        policy: "idempotent";
        idempotency_key_template: string;
    }, {
        policy: "idempotent";
        idempotency_key_template: string;
    }>, z.ZodObject<{
        policy: z.ZodLiteral<"reconcile">;
    }, "strict", z.ZodTypeAny, {
        policy: "reconcile";
    }, {
        policy: "reconcile";
    }>]>;
    when: z.ZodOptional<z.ZodString>;
    on_unavailable: z.ZodOptional<z.ZodEnum<["run", "skip"]>>;
    skip_route: z.ZodOptional<z.ZodString>;
    id: z.ZodString;
    title: z.ZodString;
}, "strict", z.ZodTypeAny, {
    id: string;
    kind: "agent";
    title: string;
    instructions: string;
    timeout_ms: number;
    max_attempts: number;
    effect_policy: {
        policy: "side_effect_free";
    } | {
        policy: "idempotent";
        idempotency_key_template: string;
    } | {
        policy: "reconcile";
    };
    when?: string | undefined;
    on_unavailable?: "run" | "skip" | undefined;
    skip_route?: string | undefined;
}, {
    id: string;
    kind: "agent";
    title: string;
    instructions: string;
    timeout_ms: number;
    max_attempts: number;
    effect_policy: {
        policy: "side_effect_free";
    } | {
        policy: "idempotent";
        idempotency_key_template: string;
    } | {
        policy: "reconcile";
    };
    when?: string | undefined;
    on_unavailable?: "run" | "skip" | undefined;
    skip_route?: string | undefined;
}>, z.ZodObject<{
    kind: z.ZodLiteral<"command">;
    command: z.ZodString;
    timeout_ms: z.ZodNumber;
    max_attempts: z.ZodNumber;
    effect_policy: z.ZodDiscriminatedUnion<"policy", [z.ZodObject<{
        policy: z.ZodLiteral<"side_effect_free">;
    }, "strict", z.ZodTypeAny, {
        policy: "side_effect_free";
    }, {
        policy: "side_effect_free";
    }>, z.ZodObject<{
        policy: z.ZodLiteral<"idempotent">;
        idempotency_key_template: z.ZodString;
    }, "strict", z.ZodTypeAny, {
        policy: "idempotent";
        idempotency_key_template: string;
    }, {
        policy: "idempotent";
        idempotency_key_template: string;
    }>, z.ZodObject<{
        policy: z.ZodLiteral<"reconcile">;
    }, "strict", z.ZodTypeAny, {
        policy: "reconcile";
    }, {
        policy: "reconcile";
    }>]>;
    when: z.ZodOptional<z.ZodString>;
    on_unavailable: z.ZodOptional<z.ZodEnum<["run", "skip"]>>;
    skip_route: z.ZodOptional<z.ZodString>;
    id: z.ZodString;
    title: z.ZodString;
}, "strict", z.ZodTypeAny, {
    command: string;
    id: string;
    kind: "command";
    title: string;
    timeout_ms: number;
    max_attempts: number;
    effect_policy: {
        policy: "side_effect_free";
    } | {
        policy: "idempotent";
        idempotency_key_template: string;
    } | {
        policy: "reconcile";
    };
    when?: string | undefined;
    on_unavailable?: "run" | "skip" | undefined;
    skip_route?: string | undefined;
}, {
    command: string;
    id: string;
    kind: "command";
    title: string;
    timeout_ms: number;
    max_attempts: number;
    effect_policy: {
        policy: "side_effect_free";
    } | {
        policy: "idempotent";
        idempotency_key_template: string;
    } | {
        policy: "reconcile";
    };
    when?: string | undefined;
    on_unavailable?: "run" | "skip" | undefined;
    skip_route?: string | undefined;
}>, z.ZodObject<{
    kind: z.ZodLiteral<"human-approval">;
    prompt: z.ZodString;
    id: z.ZodString;
    title: z.ZodString;
}, "strict", z.ZodTypeAny, {
    prompt: string;
    id: string;
    kind: "human-approval";
    title: string;
}, {
    prompt: string;
    id: string;
    kind: "human-approval";
    title: string;
}>, z.ZodObject<{
    kind: z.ZodLiteral<"human-ask">;
    prompt: z.ZodString;
    fields: z.ZodArray<z.ZodObject<{
        name: z.ZodString;
        type: z.ZodEnum<["string", "number", "boolean", "enum", "filepath"]>;
        required: z.ZodBoolean;
        values: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    }, "strict", z.ZodTypeAny, {
        name: string;
        type: "string" | "number" | "boolean" | "enum" | "filepath";
        required: boolean;
        values?: string[] | undefined;
    }, {
        name: string;
        type: "string" | "number" | "boolean" | "enum" | "filepath";
        required: boolean;
        values?: string[] | undefined;
    }>, "many">;
    timeout_ms: z.ZodDefault<z.ZodNumber>;
    publish: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
    id: z.ZodString;
    title: z.ZodString;
}, "strict", z.ZodTypeAny, {
    prompt: string;
    id: string;
    kind: "human-ask";
    title: string;
    fields: {
        name: string;
        type: "string" | "number" | "boolean" | "enum" | "filepath";
        required: boolean;
        values?: string[] | undefined;
    }[];
    timeout_ms: number;
    publish?: string[] | undefined;
}, {
    prompt: string;
    id: string;
    kind: "human-ask";
    title: string;
    fields: {
        name: string;
        type: "string" | "number" | "boolean" | "enum" | "filepath";
        required: boolean;
        values?: string[] | undefined;
    }[];
    publish?: string[] | undefined;
    timeout_ms?: number | undefined;
}>, z.ZodObject<{
    kind: z.ZodLiteral<"gate">;
    gate: z.ZodDiscriminatedUnion<"type", [z.ZodObject<{
        type: z.ZodLiteral<"timer">;
        wait_ms: z.ZodNumber;
    }, "strict", z.ZodTypeAny, {
        type: "timer";
        wait_ms: number;
    }, {
        type: "timer";
        wait_ms: number;
    }>, z.ZodObject<{
        type: z.ZodLiteral<"gh_run">;
        run_id: z.ZodString;
        repo: z.ZodOptional<z.ZodString>;
    }, "strict", z.ZodTypeAny, {
        type: "gh_run";
        run_id: string;
        repo?: string | undefined;
    }, {
        type: "gh_run";
        run_id: string;
        repo?: string | undefined;
    }>, z.ZodObject<{
        type: z.ZodLiteral<"gh_pr">;
        number: z.ZodNumber;
        repo: z.ZodOptional<z.ZodString>;
    }, "strict", z.ZodTypeAny, {
        number: number;
        type: "gh_pr";
        repo?: string | undefined;
    }, {
        number: number;
        type: "gh_pr";
        repo?: string | undefined;
    }>]>;
    timeout_ms: z.ZodDefault<z.ZodNumber>;
    poll_interval_ms: z.ZodDefault<z.ZodNumber>;
    escalate: z.ZodDefault<z.ZodBoolean>;
    id: z.ZodString;
    title: z.ZodString;
}, "strict", z.ZodTypeAny, {
    id: string;
    kind: "gate";
    title: string;
    escalate: boolean;
    gate: {
        type: "timer";
        wait_ms: number;
    } | {
        type: "gh_run";
        run_id: string;
        repo?: string | undefined;
    } | {
        number: number;
        type: "gh_pr";
        repo?: string | undefined;
    };
    timeout_ms: number;
    poll_interval_ms: number;
}, {
    id: string;
    kind: "gate";
    title: string;
    gate: {
        type: "timer";
        wait_ms: number;
    } | {
        type: "gh_run";
        run_id: string;
        repo?: string | undefined;
    } | {
        number: number;
        type: "gh_pr";
        repo?: string | undefined;
    };
    escalate?: boolean | undefined;
    timeout_ms?: number | undefined;
    poll_interval_ms?: number | undefined;
}>, z.ZodObject<{
    kind: z.ZodLiteral<"join">;
    fan_out_node_id: z.ZodString;
    input_branch_ids: z.ZodArray<z.ZodString, "many">;
    id: z.ZodString;
    title: z.ZodString;
}, "strict", z.ZodTypeAny, {
    id: string;
    kind: "join";
    title: string;
    fan_out_node_id: string;
    input_branch_ids: string[];
}, {
    id: string;
    kind: "join";
    title: string;
    fan_out_node_id: string;
    input_branch_ids: string[];
}>]>;
export declare const graphFixedEdgeSchema: z.ZodObject<{
    kind: z.ZodLiteral<"fixed">;
    id: z.ZodString;
    from: z.ZodString;
    to: z.ZodString;
}, "strict", z.ZodTypeAny, {
    id: string;
    kind: "fixed";
    to: string;
    from: string;
}, {
    id: string;
    kind: "fixed";
    to: string;
    from: string;
}>;
export declare const graphConditionalEdgeSchema: z.ZodObject<{
    kind: z.ZodLiteral<"conditional">;
    route: z.ZodString;
    id: z.ZodString;
    from: z.ZodString;
    to: z.ZodString;
}, "strict", z.ZodTypeAny, {
    id: string;
    kind: "conditional";
    to: string;
    from: string;
    route: string;
}, {
    id: string;
    kind: "conditional";
    to: string;
    from: string;
    route: string;
}>;
export declare const graphFanOutEdgeSchema: z.ZodObject<{
    kind: z.ZodLiteral<"fan_out">;
    branch_id: z.ZodString;
    owner_join_id: z.ZodString;
    id: z.ZodString;
    from: z.ZodString;
    to: z.ZodString;
}, "strict", z.ZodTypeAny, {
    id: string;
    kind: "fan_out";
    to: string;
    from: string;
    branch_id: string;
    owner_join_id: string;
}, {
    id: string;
    kind: "fan_out";
    to: string;
    from: string;
    branch_id: string;
    owner_join_id: string;
}>;
export declare const graphBackEdgeSchema: z.ZodObject<{
    kind: z.ZodLiteral<"back_edge">;
    route: z.ZodString;
    max_traversals: z.ZodNumber;
    id: z.ZodString;
    from: z.ZodString;
    to: z.ZodString;
}, "strict", z.ZodTypeAny, {
    id: string;
    kind: "back_edge";
    to: string;
    from: string;
    route: string;
    max_traversals: number;
}, {
    id: string;
    kind: "back_edge";
    to: string;
    from: string;
    route: string;
    max_traversals: number;
}>;
export declare const graphEdgeSchema: z.ZodDiscriminatedUnion<"kind", [z.ZodObject<{
    kind: z.ZodLiteral<"fixed">;
    id: z.ZodString;
    from: z.ZodString;
    to: z.ZodString;
}, "strict", z.ZodTypeAny, {
    id: string;
    kind: "fixed";
    to: string;
    from: string;
}, {
    id: string;
    kind: "fixed";
    to: string;
    from: string;
}>, z.ZodObject<{
    kind: z.ZodLiteral<"conditional">;
    route: z.ZodString;
    id: z.ZodString;
    from: z.ZodString;
    to: z.ZodString;
}, "strict", z.ZodTypeAny, {
    id: string;
    kind: "conditional";
    to: string;
    from: string;
    route: string;
}, {
    id: string;
    kind: "conditional";
    to: string;
    from: string;
    route: string;
}>, z.ZodObject<{
    kind: z.ZodLiteral<"fan_out">;
    branch_id: z.ZodString;
    owner_join_id: z.ZodString;
    id: z.ZodString;
    from: z.ZodString;
    to: z.ZodString;
}, "strict", z.ZodTypeAny, {
    id: string;
    kind: "fan_out";
    to: string;
    from: string;
    branch_id: string;
    owner_join_id: string;
}, {
    id: string;
    kind: "fan_out";
    to: string;
    from: string;
    branch_id: string;
    owner_join_id: string;
}>, z.ZodObject<{
    kind: z.ZodLiteral<"back_edge">;
    route: z.ZodString;
    max_traversals: z.ZodNumber;
    id: z.ZodString;
    from: z.ZodString;
    to: z.ZodString;
}, "strict", z.ZodTypeAny, {
    id: string;
    kind: "back_edge";
    to: string;
    from: string;
    route: string;
    max_traversals: number;
}, {
    id: string;
    kind: "back_edge";
    to: string;
    from: string;
    route: string;
    max_traversals: number;
}>]>;
export declare const graphDescriptorSchema: z.ZodObject<{
    descriptor_version: z.ZodLiteral<1>;
    run_id: z.ZodString;
    revision_id: z.ZodString;
    goal: z.ZodString;
    nodes: z.ZodArray<z.ZodDiscriminatedUnion<"kind", [z.ZodObject<{
        kind: z.ZodLiteral<"agent">;
        instructions: z.ZodString;
        timeout_ms: z.ZodNumber;
        max_attempts: z.ZodNumber;
        effect_policy: z.ZodDiscriminatedUnion<"policy", [z.ZodObject<{
            policy: z.ZodLiteral<"side_effect_free">;
        }, "strict", z.ZodTypeAny, {
            policy: "side_effect_free";
        }, {
            policy: "side_effect_free";
        }>, z.ZodObject<{
            policy: z.ZodLiteral<"idempotent">;
            idempotency_key_template: z.ZodString;
        }, "strict", z.ZodTypeAny, {
            policy: "idempotent";
            idempotency_key_template: string;
        }, {
            policy: "idempotent";
            idempotency_key_template: string;
        }>, z.ZodObject<{
            policy: z.ZodLiteral<"reconcile">;
        }, "strict", z.ZodTypeAny, {
            policy: "reconcile";
        }, {
            policy: "reconcile";
        }>]>;
        when: z.ZodOptional<z.ZodString>;
        on_unavailable: z.ZodOptional<z.ZodEnum<["run", "skip"]>>;
        skip_route: z.ZodOptional<z.ZodString>;
        id: z.ZodString;
        title: z.ZodString;
    }, "strict", z.ZodTypeAny, {
        id: string;
        kind: "agent";
        title: string;
        instructions: string;
        timeout_ms: number;
        max_attempts: number;
        effect_policy: {
            policy: "side_effect_free";
        } | {
            policy: "idempotent";
            idempotency_key_template: string;
        } | {
            policy: "reconcile";
        };
        when?: string | undefined;
        on_unavailable?: "run" | "skip" | undefined;
        skip_route?: string | undefined;
    }, {
        id: string;
        kind: "agent";
        title: string;
        instructions: string;
        timeout_ms: number;
        max_attempts: number;
        effect_policy: {
            policy: "side_effect_free";
        } | {
            policy: "idempotent";
            idempotency_key_template: string;
        } | {
            policy: "reconcile";
        };
        when?: string | undefined;
        on_unavailable?: "run" | "skip" | undefined;
        skip_route?: string | undefined;
    }>, z.ZodObject<{
        kind: z.ZodLiteral<"command">;
        command: z.ZodString;
        timeout_ms: z.ZodNumber;
        max_attempts: z.ZodNumber;
        effect_policy: z.ZodDiscriminatedUnion<"policy", [z.ZodObject<{
            policy: z.ZodLiteral<"side_effect_free">;
        }, "strict", z.ZodTypeAny, {
            policy: "side_effect_free";
        }, {
            policy: "side_effect_free";
        }>, z.ZodObject<{
            policy: z.ZodLiteral<"idempotent">;
            idempotency_key_template: z.ZodString;
        }, "strict", z.ZodTypeAny, {
            policy: "idempotent";
            idempotency_key_template: string;
        }, {
            policy: "idempotent";
            idempotency_key_template: string;
        }>, z.ZodObject<{
            policy: z.ZodLiteral<"reconcile">;
        }, "strict", z.ZodTypeAny, {
            policy: "reconcile";
        }, {
            policy: "reconcile";
        }>]>;
        when: z.ZodOptional<z.ZodString>;
        on_unavailable: z.ZodOptional<z.ZodEnum<["run", "skip"]>>;
        skip_route: z.ZodOptional<z.ZodString>;
        id: z.ZodString;
        title: z.ZodString;
    }, "strict", z.ZodTypeAny, {
        command: string;
        id: string;
        kind: "command";
        title: string;
        timeout_ms: number;
        max_attempts: number;
        effect_policy: {
            policy: "side_effect_free";
        } | {
            policy: "idempotent";
            idempotency_key_template: string;
        } | {
            policy: "reconcile";
        };
        when?: string | undefined;
        on_unavailable?: "run" | "skip" | undefined;
        skip_route?: string | undefined;
    }, {
        command: string;
        id: string;
        kind: "command";
        title: string;
        timeout_ms: number;
        max_attempts: number;
        effect_policy: {
            policy: "side_effect_free";
        } | {
            policy: "idempotent";
            idempotency_key_template: string;
        } | {
            policy: "reconcile";
        };
        when?: string | undefined;
        on_unavailable?: "run" | "skip" | undefined;
        skip_route?: string | undefined;
    }>, z.ZodObject<{
        kind: z.ZodLiteral<"human-approval">;
        prompt: z.ZodString;
        id: z.ZodString;
        title: z.ZodString;
    }, "strict", z.ZodTypeAny, {
        prompt: string;
        id: string;
        kind: "human-approval";
        title: string;
    }, {
        prompt: string;
        id: string;
        kind: "human-approval";
        title: string;
    }>, z.ZodObject<{
        kind: z.ZodLiteral<"human-ask">;
        prompt: z.ZodString;
        fields: z.ZodArray<z.ZodObject<{
            name: z.ZodString;
            type: z.ZodEnum<["string", "number", "boolean", "enum", "filepath"]>;
            required: z.ZodBoolean;
            values: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        }, "strict", z.ZodTypeAny, {
            name: string;
            type: "string" | "number" | "boolean" | "enum" | "filepath";
            required: boolean;
            values?: string[] | undefined;
        }, {
            name: string;
            type: "string" | "number" | "boolean" | "enum" | "filepath";
            required: boolean;
            values?: string[] | undefined;
        }>, "many">;
        timeout_ms: z.ZodDefault<z.ZodNumber>;
        publish: z.ZodOptional<z.ZodArray<z.ZodString, "many">>;
        id: z.ZodString;
        title: z.ZodString;
    }, "strict", z.ZodTypeAny, {
        prompt: string;
        id: string;
        kind: "human-ask";
        title: string;
        fields: {
            name: string;
            type: "string" | "number" | "boolean" | "enum" | "filepath";
            required: boolean;
            values?: string[] | undefined;
        }[];
        timeout_ms: number;
        publish?: string[] | undefined;
    }, {
        prompt: string;
        id: string;
        kind: "human-ask";
        title: string;
        fields: {
            name: string;
            type: "string" | "number" | "boolean" | "enum" | "filepath";
            required: boolean;
            values?: string[] | undefined;
        }[];
        publish?: string[] | undefined;
        timeout_ms?: number | undefined;
    }>, z.ZodObject<{
        kind: z.ZodLiteral<"gate">;
        gate: z.ZodDiscriminatedUnion<"type", [z.ZodObject<{
            type: z.ZodLiteral<"timer">;
            wait_ms: z.ZodNumber;
        }, "strict", z.ZodTypeAny, {
            type: "timer";
            wait_ms: number;
        }, {
            type: "timer";
            wait_ms: number;
        }>, z.ZodObject<{
            type: z.ZodLiteral<"gh_run">;
            run_id: z.ZodString;
            repo: z.ZodOptional<z.ZodString>;
        }, "strict", z.ZodTypeAny, {
            type: "gh_run";
            run_id: string;
            repo?: string | undefined;
        }, {
            type: "gh_run";
            run_id: string;
            repo?: string | undefined;
        }>, z.ZodObject<{
            type: z.ZodLiteral<"gh_pr">;
            number: z.ZodNumber;
            repo: z.ZodOptional<z.ZodString>;
        }, "strict", z.ZodTypeAny, {
            number: number;
            type: "gh_pr";
            repo?: string | undefined;
        }, {
            number: number;
            type: "gh_pr";
            repo?: string | undefined;
        }>]>;
        timeout_ms: z.ZodDefault<z.ZodNumber>;
        poll_interval_ms: z.ZodDefault<z.ZodNumber>;
        escalate: z.ZodDefault<z.ZodBoolean>;
        id: z.ZodString;
        title: z.ZodString;
    }, "strict", z.ZodTypeAny, {
        id: string;
        kind: "gate";
        title: string;
        escalate: boolean;
        gate: {
            type: "timer";
            wait_ms: number;
        } | {
            type: "gh_run";
            run_id: string;
            repo?: string | undefined;
        } | {
            number: number;
            type: "gh_pr";
            repo?: string | undefined;
        };
        timeout_ms: number;
        poll_interval_ms: number;
    }, {
        id: string;
        kind: "gate";
        title: string;
        gate: {
            type: "timer";
            wait_ms: number;
        } | {
            type: "gh_run";
            run_id: string;
            repo?: string | undefined;
        } | {
            number: number;
            type: "gh_pr";
            repo?: string | undefined;
        };
        escalate?: boolean | undefined;
        timeout_ms?: number | undefined;
        poll_interval_ms?: number | undefined;
    }>, z.ZodObject<{
        kind: z.ZodLiteral<"join">;
        fan_out_node_id: z.ZodString;
        input_branch_ids: z.ZodArray<z.ZodString, "many">;
        id: z.ZodString;
        title: z.ZodString;
    }, "strict", z.ZodTypeAny, {
        id: string;
        kind: "join";
        title: string;
        fan_out_node_id: string;
        input_branch_ids: string[];
    }, {
        id: string;
        kind: "join";
        title: string;
        fan_out_node_id: string;
        input_branch_ids: string[];
    }>]>, "many">;
    edges: z.ZodArray<z.ZodDiscriminatedUnion<"kind", [z.ZodObject<{
        kind: z.ZodLiteral<"fixed">;
        id: z.ZodString;
        from: z.ZodString;
        to: z.ZodString;
    }, "strict", z.ZodTypeAny, {
        id: string;
        kind: "fixed";
        to: string;
        from: string;
    }, {
        id: string;
        kind: "fixed";
        to: string;
        from: string;
    }>, z.ZodObject<{
        kind: z.ZodLiteral<"conditional">;
        route: z.ZodString;
        id: z.ZodString;
        from: z.ZodString;
        to: z.ZodString;
    }, "strict", z.ZodTypeAny, {
        id: string;
        kind: "conditional";
        to: string;
        from: string;
        route: string;
    }, {
        id: string;
        kind: "conditional";
        to: string;
        from: string;
        route: string;
    }>, z.ZodObject<{
        kind: z.ZodLiteral<"fan_out">;
        branch_id: z.ZodString;
        owner_join_id: z.ZodString;
        id: z.ZodString;
        from: z.ZodString;
        to: z.ZodString;
    }, "strict", z.ZodTypeAny, {
        id: string;
        kind: "fan_out";
        to: string;
        from: string;
        branch_id: string;
        owner_join_id: string;
    }, {
        id: string;
        kind: "fan_out";
        to: string;
        from: string;
        branch_id: string;
        owner_join_id: string;
    }>, z.ZodObject<{
        kind: z.ZodLiteral<"back_edge">;
        route: z.ZodString;
        max_traversals: z.ZodNumber;
        id: z.ZodString;
        from: z.ZodString;
        to: z.ZodString;
    }, "strict", z.ZodTypeAny, {
        id: string;
        kind: "back_edge";
        to: string;
        from: string;
        route: string;
        max_traversals: number;
    }, {
        id: string;
        kind: "back_edge";
        to: string;
        from: string;
        route: string;
        max_traversals: number;
    }>]>, "many">;
    entry_node_ids: z.ZodArray<z.ZodString, "many">;
    concurrency_limit: z.ZodNumber;
    terminal_verification_node_id: z.ZodString;
    descriptor_hash: z.ZodOptional<z.ZodString>;
}, "strict", z.ZodTypeAny, {
    goal: string;
    nodes: ({
        id: string;
        kind: "agent";
        title: string;
        instructions: string;
        timeout_ms: number;
        max_attempts: number;
        effect_policy: {
            policy: "side_effect_free";
        } | {
            policy: "idempotent";
            idempotency_key_template: string;
        } | {
            policy: "reconcile";
        };
        when?: string | undefined;
        on_unavailable?: "run" | "skip" | undefined;
        skip_route?: string | undefined;
    } | {
        command: string;
        id: string;
        kind: "command";
        title: string;
        timeout_ms: number;
        max_attempts: number;
        effect_policy: {
            policy: "side_effect_free";
        } | {
            policy: "idempotent";
            idempotency_key_template: string;
        } | {
            policy: "reconcile";
        };
        when?: string | undefined;
        on_unavailable?: "run" | "skip" | undefined;
        skip_route?: string | undefined;
    } | {
        prompt: string;
        id: string;
        kind: "human-approval";
        title: string;
    } | {
        prompt: string;
        id: string;
        kind: "human-ask";
        title: string;
        fields: {
            name: string;
            type: "string" | "number" | "boolean" | "enum" | "filepath";
            required: boolean;
            values?: string[] | undefined;
        }[];
        timeout_ms: number;
        publish?: string[] | undefined;
    } | {
        id: string;
        kind: "gate";
        title: string;
        escalate: boolean;
        gate: {
            type: "timer";
            wait_ms: number;
        } | {
            type: "gh_run";
            run_id: string;
            repo?: string | undefined;
        } | {
            number: number;
            type: "gh_pr";
            repo?: string | undefined;
        };
        timeout_ms: number;
        poll_interval_ms: number;
    } | {
        id: string;
        kind: "join";
        title: string;
        fan_out_node_id: string;
        input_branch_ids: string[];
    })[];
    descriptor_version: 1;
    run_id: string;
    revision_id: string;
    edges: ({
        id: string;
        kind: "fixed";
        to: string;
        from: string;
    } | {
        id: string;
        kind: "conditional";
        to: string;
        from: string;
        route: string;
    } | {
        id: string;
        kind: "fan_out";
        to: string;
        from: string;
        branch_id: string;
        owner_join_id: string;
    } | {
        id: string;
        kind: "back_edge";
        to: string;
        from: string;
        route: string;
        max_traversals: number;
    })[];
    entry_node_ids: string[];
    concurrency_limit: number;
    terminal_verification_node_id: string;
    descriptor_hash?: string | undefined;
}, {
    goal: string;
    nodes: ({
        id: string;
        kind: "agent";
        title: string;
        instructions: string;
        timeout_ms: number;
        max_attempts: number;
        effect_policy: {
            policy: "side_effect_free";
        } | {
            policy: "idempotent";
            idempotency_key_template: string;
        } | {
            policy: "reconcile";
        };
        when?: string | undefined;
        on_unavailable?: "run" | "skip" | undefined;
        skip_route?: string | undefined;
    } | {
        command: string;
        id: string;
        kind: "command";
        title: string;
        timeout_ms: number;
        max_attempts: number;
        effect_policy: {
            policy: "side_effect_free";
        } | {
            policy: "idempotent";
            idempotency_key_template: string;
        } | {
            policy: "reconcile";
        };
        when?: string | undefined;
        on_unavailable?: "run" | "skip" | undefined;
        skip_route?: string | undefined;
    } | {
        prompt: string;
        id: string;
        kind: "human-approval";
        title: string;
    } | {
        prompt: string;
        id: string;
        kind: "human-ask";
        title: string;
        fields: {
            name: string;
            type: "string" | "number" | "boolean" | "enum" | "filepath";
            required: boolean;
            values?: string[] | undefined;
        }[];
        publish?: string[] | undefined;
        timeout_ms?: number | undefined;
    } | {
        id: string;
        kind: "gate";
        title: string;
        gate: {
            type: "timer";
            wait_ms: number;
        } | {
            type: "gh_run";
            run_id: string;
            repo?: string | undefined;
        } | {
            number: number;
            type: "gh_pr";
            repo?: string | undefined;
        };
        escalate?: boolean | undefined;
        timeout_ms?: number | undefined;
        poll_interval_ms?: number | undefined;
    } | {
        id: string;
        kind: "join";
        title: string;
        fan_out_node_id: string;
        input_branch_ids: string[];
    })[];
    descriptor_version: 1;
    run_id: string;
    revision_id: string;
    edges: ({
        id: string;
        kind: "fixed";
        to: string;
        from: string;
    } | {
        id: string;
        kind: "conditional";
        to: string;
        from: string;
        route: string;
    } | {
        id: string;
        kind: "fan_out";
        to: string;
        from: string;
        branch_id: string;
        owner_join_id: string;
    } | {
        id: string;
        kind: "back_edge";
        to: string;
        from: string;
        route: string;
        max_traversals: number;
    })[];
    entry_node_ids: string[];
    concurrency_limit: number;
    terminal_verification_node_id: string;
    descriptor_hash?: string | undefined;
}>;
export declare const graphEvidenceReferenceSchema: z.ZodObject<{
    kind: z.ZodEnum<["file", "command", "test", "human", "url"]>;
    ref: z.ZodString;
    summary: z.ZodOptional<z.ZodString>;
}, "strict", z.ZodTypeAny, {
    kind: "command" | "file" | "url" | "test" | "human";
    ref: string;
    summary?: string | undefined;
}, {
    kind: "command" | "file" | "url" | "test" | "human";
    ref: string;
    summary?: string | undefined;
}>;
export declare const graphNodeResultSchema: z.ZodObject<{
    outcome: z.ZodEnum<["succeeded", "failed"]>;
    attempt_id: z.ZodString;
    route: z.ZodOptional<z.ZodString>;
    output_summary: z.ZodOptional<z.ZodString>;
    evidence_refs: z.ZodArray<z.ZodObject<{
        kind: z.ZodEnum<["file", "command", "test", "human", "url"]>;
        ref: z.ZodString;
        summary: z.ZodOptional<z.ZodString>;
    }, "strict", z.ZodTypeAny, {
        kind: "command" | "file" | "url" | "test" | "human";
        ref: string;
        summary?: string | undefined;
    }, {
        kind: "command" | "file" | "url" | "test" | "human";
        ref: string;
        summary?: string | undefined;
    }>, "many">;
    external_idempotency_key: z.ZodOptional<z.ZodString>;
}, "strict", z.ZodTypeAny, {
    outcome: "failed" | "succeeded";
    attempt_id: string;
    evidence_refs: {
        kind: "command" | "file" | "url" | "test" | "human";
        ref: string;
        summary?: string | undefined;
    }[];
    route?: string | undefined;
    output_summary?: string | undefined;
    external_idempotency_key?: string | undefined;
}, {
    outcome: "failed" | "succeeded";
    attempt_id: string;
    evidence_refs: {
        kind: "command" | "file" | "url" | "test" | "human";
        ref: string;
        summary?: string | undefined;
    }[];
    route?: string | undefined;
    output_summary?: string | undefined;
    external_idempotency_key?: string | undefined;
}>;
export declare const graphApprovalDecisionSchema: z.ZodObject<{
    decision: z.ZodEnum<["approved", "denied"]>;
    evidence_refs: z.ZodArray<z.ZodObject<{
        kind: z.ZodEnum<["file", "command", "test", "human", "url"]>;
        ref: z.ZodString;
        summary: z.ZodOptional<z.ZodString>;
    }, "strict", z.ZodTypeAny, {
        kind: "command" | "file" | "url" | "test" | "human";
        ref: string;
        summary?: string | undefined;
    }, {
        kind: "command" | "file" | "url" | "test" | "human";
        ref: string;
        summary?: string | undefined;
    }>, "many">;
    output_summary: z.ZodOptional<z.ZodString>;
}, "strict", z.ZodTypeAny, {
    decision: "approved" | "denied";
    evidence_refs: {
        kind: "command" | "file" | "url" | "test" | "human";
        ref: string;
        summary?: string | undefined;
    }[];
    output_summary?: string | undefined;
}, {
    decision: "approved" | "denied";
    evidence_refs: {
        kind: "command" | "file" | "url" | "test" | "human";
        ref: string;
        summary?: string | undefined;
    }[];
    output_summary?: string | undefined;
}>;
/** Strict shape parse; throws `ZodError` by documented contract. */
export declare function parseGraphDescriptorShape(input: unknown): GraphDescriptor;
/** Strict shape parse; throws `ZodError` by documented contract. */
export declare function parseGraphNodeResult(input: unknown): GraphNodeResult;
/** Strict shape parse; throws `ZodError` by documented contract. */
export declare function parseGraphApprovalDecision(input: unknown): GraphApprovalDecision;
/** Strict shape parse; throws `ZodError` by documented contract. */
export declare function parseGraphEvidenceReference(input: unknown): GraphEvidenceReference;
/**
 * Non-throwing stable-id predicate: `true` iff the value is a string matching
 * `idSchema` (1–128 chars, stable charset). Used by the scheduler for identity
 * values, entry identity keys/values, and identity-map keys.
 */
export declare function isValidStableId(value: unknown): boolean;
