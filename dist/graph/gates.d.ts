/**
 * Gate evaluation for graph `gate` nodes. Ports the gate semantics of beads
 * (MIT; docs/cli-reference/gate.md and docs/workflows/gates.md). Pure apart
 * from the injected `gh` runner.
 *
 * A gate is satisfied only by a positive observation. A missing `gh`, a
 * non-zero exit and unreadable output keep the gate open with a diagnosis.
 */
import { type GhRunner } from "../factory/map-ingest.js";
export type GhGateSpec = {
    readonly type: "gh_run";
    readonly run_id: string;
    readonly repo?: string;
} | {
    readonly type: "gh_pr";
    readonly number: number;
    readonly repo?: string;
};
export type GateSpec = {
    readonly type: "timer";
    readonly wait_ms: number;
} | GhGateSpec;
export type GateStatus = "open" | "satisfied" | "failed" | "expired";
export interface GateEvaluation {
    readonly status: GateStatus;
    readonly diagnosis?: string;
}
/**
 * Evaluates one gate at `nowMs`. `startedAtMs` is when the gate was opened
 * (the `created_at` of its pending record); `timeout_ms` bounds the wait.
 */
export declare function evaluateGate(spec: {
    readonly gate: GateSpec;
    readonly timeout_ms: number;
}, nowMs: number, startedAtMs: number, run?: GhRunner): GateEvaluation;
