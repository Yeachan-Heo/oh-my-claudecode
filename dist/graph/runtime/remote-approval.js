/**
 * Remote approval gate (graph runtime v2).
 *
 * Bridges the frozen HumanApprovalPrompter contract to a file-backed
 * decision exchange plus an optional notifier, so approvals can be
 * granted from outside the interactive terminal (via `omc graph
 * approvals decide`, and later via notification reply channels).
 *
 * Protocol (all files live inside the contained run directory):
 *   <runDir>/approvals/pending/<activationId>.json    written by the gate
 *   <runDir>/approvals/decisions/<activationId>.json  written by a decider
 *
 * Fail-closed by construction, mirroring createStdinApprovalGate:
 *   - malformed or unknown decisions never resolve a request (the gate
 *     keeps waiting for a well-formed one)
 *   - an expired request resolves to the configured timeout policy
 *     (default: denied)
 *   - decision artifacts carry no trust: the runner records the outcome
 *     in its own journal, so a forged decision file can only flip a
 *     human-approval node, exactly like typing y at the stdin prompt
 */
import { existsSync, readdirSync, realpathSync } from "fs";
import { join } from "path";
import { HumanAnswerInvalidError, checkHumanAnswer, storedFileValue, } from "../human-answer.js";
import { assertSafeContainedFileName, linkOperationFileExclusively, readOperationFileNoFollow, withContainedSubdirectoryOperations, writeOperationFileAtomically, } from "./safe-fs.js";
import { publishAnswerFiles, removePublishedFiles, sourceFileValue } from "./human-ask-files.js";
import { resolveRunDirHandle } from "./run-dir.js";
const APPROVALS_DIR = "approvals";
const PENDING_DIR = "pending";
const DECISIONS_DIR = "decisions";
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_TIMEOUT_POLICY = "denied";
const DECISION_VALUES = new Set(["approved", "denied"]);
const PENDING_COMPONENTS = [APPROVALS_DIR, PENDING_DIR];
const DECISIONS_COMPONENTS = [APPROVALS_DIR, DECISIONS_DIR];
/**
 * Approval artifacts live two components below the run directory, so the
 * nested traversal is the containment boundary: both `approvals` and its
 * child are opened O_NOFOLLOW from the parent descriptor. A directory swapped
 * for a symlink between validation and use fails closed instead of
 * redirecting a trust decision outside the run directory.
 */
function withApprovalOperations(runDir, components, create, operation) {
    return withContainedSubdirectoryOperations(runDir, components, operation, { create });
}
function artifactFileName(activationId) {
    // Activation ids come from the sealed descriptor and are therefore
    // untrusted; refuse traversal-shaped or normalization-ambiguous values.
    assertSafeContainedFileName(activationId);
    return `${activationId}.json`;
}
/**
 * Parse one decision artifact. Returns null for anything that is not a
 * well-formed decision — malformed files are ignored, never trusted.
 */
export function parseDecisionArtifact(raw) {
    let parsed;
    try {
        parsed = JSON.parse(raw);
    }
    catch {
        return null;
    }
    if (typeof parsed !== "object" || parsed === null)
        return null;
    const candidate = parsed;
    if (candidate.kind === "answer")
        return parseAnswerArtifact(candidate);
    if (!DECISION_VALUES.has(candidate.decision))
        return null;
    if (candidate.decided_at !== undefined &&
        typeof candidate.decided_at !== "string") {
        return null;
    }
    if (candidate.decided_by !== undefined &&
        typeof candidate.decided_by !== "string") {
        return null;
    }
    return {
        decision: candidate.decision,
        decided_at: typeof candidate.decided_at === "string"
            ? candidate.decided_at
            : new Date().toISOString(),
        ...(typeof candidate.decided_by === "string"
            ? { decided_by: candidate.decided_by }
            : {}),
    };
}
function parseAnswerArtifact(candidate) {
    const answer = candidate.answer;
    if (typeof answer !== "object" || answer === null || Array.isArray(answer))
        return null;
    if (candidate.decided_at !== undefined && typeof candidate.decided_at !== "string")
        return null;
    if (candidate.decided_by !== undefined && typeof candidate.decided_by !== "string")
        return null;
    return {
        kind: "answer",
        answer,
        decided_at: typeof candidate.decided_at === "string" ? candidate.decided_at : new Date().toISOString(),
        ...(typeof candidate.decided_by === "string" ? { decided_by: candidate.decided_by } : {}),
    };
}
function isAnswerDecision(decision) {
    return "kind" in decision;
}
function readDecisionFile(runDir, activationId) {
    const fileName = artifactFileName(activationId);
    try {
        return withApprovalOperations(runDir, DECISIONS_COMPONENTS, false, (operations) => parseDecisionArtifact(readOperationFileNoFollow(operations, fileName)));
    }
    catch {
        return null;
    }
}
/** Retire our own pending artifact through the contained descriptor. */
function retirePendingArtifact(runDir, activationId) {
    try {
        withApprovalOperations(runDir, PENDING_COMPONENTS, false, (operations) => {
            operations.unlink(artifactFileName(activationId));
        });
    }
    catch {
        // A missing pending file is fine; leaving one behind only affects
        // `approvals list` freshness, never run correctness.
    }
}
/**
 * Create a remote approval gate. Each prompt persists a pending artifact,
 * fires the best-effort notifier once, then polls for a decision artifact
 * until one resolves or the optional timeout expires.
 */
export function createRemoteApprovalGate(options) {
    const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    const timeoutPolicy = options.timeoutPolicy ?? DEFAULT_TIMEOUT_POLICY;
    const now = options.now ?? (() => Date.now());
    const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    return {
        async prompt(request) {
            const runDir = resolveRunDirHandle(options.runsRoot, options.runId);
            assertSafeContainedFileName(request.activation_id);
            assertSafeContainedFileName(request.node_id);
            const record = {
                kind: "approval",
                run_id: request.run_id,
                node_id: request.node_id,
                activation_id: request.activation_id,
                prompt_text: request.prompt_text,
                created_at: new Date(now()).toISOString(),
            };
            withApprovalOperations(runDir, PENDING_COMPONENTS, true, (operations) => {
                writeOperationFileAtomically(operations, artifactFileName(request.activation_id), `${JSON.stringify(record, null, 2)}\n`);
            });
            if (options.notifier !== undefined) {
                try {
                    await options.notifier(request, record);
                }
                catch {
                    // Notification delivery is best-effort; the decision file is the
                    // source of truth and the gate must never fail on notifier errors.
                }
            }
            const startedAtMs = now();
            for (;;) {
                const decision = readDecisionFile(runDir, request.activation_id);
                if (decision !== null && !isAnswerDecision(decision)) {
                    // Resolution observed: retire the pending artifact (best-effort).
                    retirePendingArtifact(runDir, request.activation_id);
                    return decision.decision;
                }
                // An aborted/killed run must not hang in the poll loop: resolve
                // denied (fail closed) and let the runner's fence settle ownership.
                if (options.signal?.aborted === true) {
                    retirePendingArtifact(runDir, request.activation_id);
                    return "denied";
                }
                if (options.timeoutMs !== undefined &&
                    now() - startedAtMs >= options.timeoutMs) {
                    retirePendingArtifact(runDir, request.activation_id);
                    return timeoutPolicy;
                }
                await sleep(pollIntervalMs);
            }
        },
    };
}
/**
 * List unresolved approval requests across all runs in a runs root.
 * Read-only: runs with malformed or unreadable artifacts are skipped.
 */
export function listPendingApprovals(runsRoot) {
    let runIds;
    try {
        runIds = readdirSync(runsRoot);
    }
    catch {
        return [];
    }
    const entries = [];
    for (const runId of runIds) {
        let runDir;
        try {
            runDir = resolveRunDirHandle(runsRoot, runId);
        }
        catch {
            // Malformed run id or a symlinked run directory: never listed.
            continue;
        }
        try {
            withApprovalOperations(runDir, PENDING_COMPONENTS, false, (operations) => {
                for (const file of operations.readDir()) {
                    if (!file.endsWith(".json"))
                        continue;
                    try {
                        const parsed = JSON.parse(readOperationFileNoFollow(operations, file));
                        if (typeof parsed.run_id !== "string" ||
                            typeof parsed.node_id !== "string" ||
                            typeof parsed.activation_id !== "string" ||
                            typeof parsed.prompt_text !== "string" ||
                            typeof parsed.created_at !== "string") {
                            continue;
                        }
                        entries.push({
                            kind: parsed.kind === "answer" ? "answer" : "approval",
                            run_id: parsed.run_id,
                            activation_id: parsed.activation_id,
                            node_id: parsed.node_id,
                            prompt_text: parsed.prompt_text,
                            created_at: parsed.created_at,
                        });
                    }
                    catch {
                        continue;
                    }
                }
            });
        }
        catch {
            continue;
        }
    }
    return entries.sort((a, b) => a.created_at.localeCompare(b.created_at));
}
/**
 * Persist one decision artifact on behalf of a human decider (the
 * `omc graph approvals decide` CLI path). Fails closed on malformed ids
 * and on unknown runs: the run directory must already exist (the gate
 * creates it), so a typo'd run id is an error rather than a decision
 * written into a directory nobody polls.
 */
export function writeApprovalDecision(runsRoot, runId, activationId, decision, decidedBy) {
    assertSafeContainedFileName(runId);
    assertSafeContainedFileName(activationId);
    if (!existsSync(join(runsRoot, runId))) {
        throw new Error(`unknown run "${runId}" (no run directory under ${runsRoot})`);
    }
    const runDir = resolveRunDirHandle(runsRoot, runId);
    // A plain decision on a human-ask question would be ignored by its poll and
    // block the real answer as "already answered": refuse it here.
    if (readPendingRecord(runDir, activationId)?.kind === "answer") {
        throw new Error(`question "${activationId}" in run "${runId}" is a human-ask question: use approvals answer`);
    }
    const record = {
        decision,
        decided_at: new Date().toISOString(),
        ...(decidedBy !== undefined ? { decided_by: decidedBy } : {}),
    };
    withApprovalOperations(runDir, DECISIONS_COMPONENTS, true, (operations) => {
        writeOperationFileAtomically(operations, artifactFileName(activationId), `${JSON.stringify(record, null, 2)}\n`);
    });
    return record;
}
function readPendingRecord(runDir, activationId) {
    try {
        return (withApprovalOperations(runDir, PENDING_COMPONENTS, false, (operations) => JSON.parse(readOperationFileNoFollow(operations, artifactFileName(activationId)))) ?? null);
    }
    catch {
        return null;
    }
}
/**
 * File-backed human-ask gate. `open` writes the pending question once (a resumed
 * run keeps the original `created_at` and deadline); `poll` returns only a
 * decision that re-validates against the question's fields; `close` retires the
 * pending file after the runner has committed the outcome.
 */
export function createHumanAskPrompter(options) {
    const runDirFor = () => resolveRunDirHandle(options.runsRoot, options.runId);
    return {
        open(request, nowMs) {
            assertSafeContainedFileName(request.activation_id);
            const runDir = runDirFor();
            const existing = readPendingRecord(runDir, request.activation_id);
            if (existing?.deadline_at !== undefined)
                return Date.parse(existing.deadline_at);
            const deadlineMs = nowMs + request.timeout_ms;
            const record = {
                kind: "answer",
                run_id: request.run_id,
                node_id: request.node_id,
                activation_id: request.activation_id,
                prompt_text: request.prompt_text,
                created_at: new Date(nowMs).toISOString(),
                deadline_at: new Date(deadlineMs).toISOString(),
                fields: request.fields,
                publish: request.publish,
                project_root: options.projectRoot,
            };
            withApprovalOperations(runDir, PENDING_COMPONENTS, true, (operations) => {
                writeOperationFileAtomically(operations, artifactFileName(request.activation_id), `${JSON.stringify(record, null, 2)}\n`);
            });
            if (options.notifier !== undefined) {
                const notifier = options.notifier;
                void Promise.resolve()
                    .then(() => notifier(request, record))
                    .catch(() => undefined);
            }
            return deadlineMs;
        },
        poll(request) {
            const runDir = runDirFor();
            const decision = readDecisionFile(runDir, request.activation_id);
            if (decision === null || !isAnswerDecision(decision))
                return null;
            const roots = [realpathSync(options.projectRoot), realpathSync(runDir.path)];
            try {
                return checkHumanAnswer(request.fields, decision.answer, storedFileValue(roots));
            }
            catch (error) {
                // A decision that fails validation is ignored, exactly like a malformed file.
                if (error instanceof HumanAnswerInvalidError)
                    return null;
                throw error;
            }
        },
        close(request) {
            retirePendingArtifact(runDirFor(), request.activation_id);
        },
    };
}
/**
 * Record a person's answer to a pending question (`omc graph approvals answer`).
 * The answer is checked against the question's fields before anything is
 * written: a refused answer leaves no decision file and keeps the question open.
 * Published files are copied into the run directory before the decision lands;
 * when the decision then loses a race, those copies are removed again.
 */
export function writeHumanAnswer(options) {
    assertSafeContainedFileName(options.runId);
    assertSafeContainedFileName(options.activationId);
    if (!existsSync(join(options.runsRoot, options.runId))) {
        throw new Error(`unknown run "${options.runId}" (no run directory under ${options.runsRoot})`);
    }
    const runDir = resolveRunDirHandle(options.runsRoot, options.runId);
    const pending = readPendingRecord(runDir, options.activationId);
    if (pending === null || pending.kind !== "answer" || pending.fields === undefined) {
        throw new Error(`no pending question "${options.activationId}" in run "${options.runId}"`);
    }
    if (pending.project_root === undefined) {
        throw new Error(`pending question "${options.activationId}" in run "${options.runId}" has no project root`);
    }
    // The same roots `poll` accepts, so an answer that this call records is never refused by the runner:
    // a relative path is taken from the answerer's directory, then must lie under the runner's project or the run.
    const roots = [realpathSync(pending.project_root), realpathSync(runDir.path)];
    const checked = checkHumanAnswer(pending.fields, options.input, sourceFileValue(options.projectRoot, roots));
    const alreadyAnswered = () => new Error(`question "${options.activationId}" in run "${options.runId}" is already answered`);
    // The first answer stands. Refused before anything is copied, so a second
    // answer never replaces the files the first answer points at.
    if (hasDecisionFile(runDir, options.activationId))
        throw alreadyAnswered();
    const answer = publishAnswerFiles(runDir, options.activationId, checked, pending.publish ?? []);
    const record = {
        kind: "answer",
        answer,
        decided_at: new Date().toISOString(),
        ...(options.decidedBy !== undefined ? { decided_by: options.decidedBy } : {}),
    };
    try {
        withApprovalOperations(runDir, DECISIONS_COMPONENTS, true, (operations) => {
            const fileName = artifactFileName(options.activationId);
            try {
                // Whole-file link: of two racing answers only one name lands, and no reader sees a partial answer.
                // An existing decision file of any kind is kept, so a second answer is always refused.
                linkOperationFileExclusively(operations, fileName, `${JSON.stringify(record, null, 2)}\n`);
            }
            catch (error) {
                if (error.code === "EEXIST")
                    throw alreadyAnswered();
                throw error;
            }
        });
    }
    catch (error) {
        removePublishedFiles(runDir, answer, pending.publish ?? []);
        throw error;
    }
    return record;
}
/** True when the question already has a decision file of any content: the first one written stands. */
function hasDecisionFile(runDir, activationId) {
    return withApprovalOperations(runDir, DECISIONS_COMPONENTS, true, (operations) => operations.readDir().includes(artifactFileName(activationId))) ?? false;
}
/**
 * Remove a run's pending artifacts (best-effort housekeeping).
 *
 * Descriptor-relative unlink of the entries rather than a recursive pathname
 * removal: `rmSync` on `<runDir>/approvals/pending` would re-resolve the
 * nested pathname and could follow a swapped component. The now-empty
 * directory is left in place, which only affects listing freshness.
 */
export function prunePendingApprovals(runsRoot, runId) {
    try {
        assertSafeContainedFileName(runId);
        const runDir = resolveRunDirHandle(runsRoot, runId);
        withApprovalOperations(runDir, PENDING_COMPONENTS, false, (operations) => {
            for (const file of operations.readDir()) {
                try {
                    operations.unlink(file);
                }
                catch {
                    // Skip entries we cannot retire; housekeeping never surfaces.
                }
            }
        });
    }
    catch {
        // Housekeeping only; never surface.
    }
}
