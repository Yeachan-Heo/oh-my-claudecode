/**
 * Gate evaluation for graph `gate` nodes. Ports the gate semantics of beads
 * (MIT; docs/cli-reference/gate.md and docs/workflows/gates.md). Pure apart
 * from the injected `gh` runner.
 *
 * A gate is satisfied only by a positive observation. A missing `gh`, a
 * non-zero exit and unreadable output keep the gate open with a diagnosis.
 */
import { defaultGhRunner } from "../factory/map-ingest.js";
/**
 * Evaluates one gate at `nowMs`. `startedAtMs` is when the gate was opened
 * (the `created_at` of its pending record); `timeout_ms` bounds the wait.
 */
export function evaluateGate(spec, nowMs, startedAtMs, run = defaultGhRunner) {
    const gate = spec.gate;
    const elapsed = nowMs - startedAtMs;
    if (gate.type === "timer") {
        // A wait longer than the timeout cannot end before the deadline: such a gate expires at its deadline and is never satisfied after it.
        if (gate.wait_ms <= spec.timeout_ms && elapsed >= gate.wait_ms)
            return { status: "satisfied" };
        return { status: elapsed >= spec.timeout_ms ? "expired" : "open" };
    }
    const observed = observeGh(gate, run);
    if (observed.status !== "open") {
        // An event that happened after the deadline does not satisfy or fail the gate: the gate expired before it.
        if (observed.eventAtMs !== undefined && observed.eventAtMs > startedAtMs + spec.timeout_ms) {
            return { status: "expired" };
        }
        return { status: observed.status };
    }
    // A diagnosed open (gh failed or unreadable) still expires: the deadline is checked before the diagnosis is returned.
    if (elapsed < spec.timeout_ms)
        return observed;
    return observed.diagnosis === undefined ? { status: "expired" } : { status: "expired", diagnosis: observed.diagnosis };
}
function observeGh(gate, run) {
    const args = gate.type === "gh_run"
        ? ["run", "view", gate.run_id, "--json", "status,conclusion,updatedAt"]
        : ["pr", "view", String(gate.number), "--json", "state,mergedAt,closedAt"];
    if (gate.repo !== undefined)
        args.push("-R", gate.repo);
    const result = run(args);
    if (result.status === null)
        return { status: "open", diagnosis: "gh unavailable" };
    if (result.status !== 0)
        return { status: "open", diagnosis: "gh call failed" };
    let data;
    try {
        data = JSON.parse(result.stdout);
    }
    catch {
        return { status: "open", diagnosis: "gh output unreadable" };
    }
    if (typeof data !== "object" || data === null) {
        return { status: "open", diagnosis: "gh output unreadable" };
    }
    const fields = data;
    if (gate.type === "gh_run") {
        if (fields.status !== "completed")
            return { status: "open" };
        return { status: fields.conclusion === "success" ? "satisfied" : "failed", ...eventAt(fields.updatedAt) };
    }
    if (fields.state === "MERGED")
        return { status: "satisfied", ...eventAt(fields.mergedAt) };
    if (fields.state === "CLOSED" && !fields.mergedAt)
        return { status: "failed", ...eventAt(fields.closedAt) };
    return { status: "open" };
}
/** The time of a gh event (`mergedAt` or `closedAt` of a pull request, `updatedAt` of a run); absent when gh gives no readable time. */
function eventAt(value) {
    if (typeof value !== "string")
        return {};
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? { eventAtMs: ms } : {};
}
