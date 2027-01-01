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

import { closeSync, constants as fsConstants, existsSync, readdirSync, realpathSync, writeSync } from "fs";
import { join } from "path";

import {
  HumanAnswerInvalidError,
  checkHumanAnswer,
  storedFileValue,
} from "../human-answer.js";
import type {
  GateOutcome,
  GraphHumanAnswer,
  GraphHumanAskField,
} from "../types.js";
import {
  assertSafeContainedFileName,
  linkOperationFileExclusively,
  readOperationFileNoFollow,
  withContainedSubdirectoryOperations,
  writeOperationFileAtomically,
} from "./safe-fs.js";
import { publishAnswerFiles, removePublishedFiles, sourceFileValue } from "./human-ask-files.js";
import { defaultGhRunner, type GhRunner } from "../../factory/map-ingest.js";
import { evaluateGate, type GateSpec } from "../gates.js";
import { gateSpecSchema } from "../schema.js";
import { resolveRunDirHandle } from "./run-dir.js";
import type { RunDirHandle } from "./run-dir.js";
import type { DirectoryOperations } from "./contained-fd.js";
import type {
  ApprovalRequest,
  HumanApprovalPrompter,
  GatePrompter,
  GateRequest,
  HumanAskPrompter,
  HumanAskRequest,
} from "./types.js";

type Decision = "approved" | "denied";

/** How an open question ends: answered, or closed without an answer (its timeout passed, or the gate's signal was aborted). */
export type SettleOutcome = "answered" | "closed";

/**
 * The longest a settlement may hold up the run. The gate and the command wait this long at most for the settlement of an
 * open question; a settlement still running after that goes on in the background.
 */
const SETTLE_WAIT_MS = 5_000;

/** Starts a settlement that never rejects: a failure is swallowed, so the run never stops for it. */
function settleLater(settle: () => Promise<void>): Promise<void> {
  return Promise.resolve().then(settle).catch(() => undefined);
}

/** Waits for the settlements (each one from settleLater), at most SETTLE_WAIT_MS in all. */
export async function awaitSettlements(settlements: readonly Promise<void>[]): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, SETTLE_WAIT_MS);
  });
  try {
    await Promise.race([Promise.all(settlements), expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** Persisted pending-request artifact (one per activation). */
export interface PendingApprovalRecord {
  readonly kind: "approval" | "answer";
  readonly run_id: string;
  readonly node_id: string;
  readonly activation_id: string;
  readonly prompt_text: string;
  readonly created_at: string;
  /** Human-ask only: when the question expires (ISO 8601). */
  readonly deadline_at?: string;
  /** Human-ask only: the answer fields and the names of published filepath fields. */
  readonly fields?: readonly GraphHumanAskField[];
  readonly publish?: readonly string[];
  /** Human-ask only: the runner's project root, whose real path bounds the files an answer may name. */
  readonly project_root?: string;
}

/** Decision artifact carrying a human-ask answer (`kind: "answer"`). */
export interface AnswerDecisionRecord {
  readonly kind: "answer";
  readonly answer: unknown;
  readonly decided_at: string;
  readonly decided_by?: string;
}

/** Decision artifact of a gate node (`kind: "gate"`): written by `omc gate check` when the gate is satisfied. */
export interface GateDecisionRecord {
  readonly kind: "gate";
  readonly outcome: "satisfied";
  readonly decided_at: string;
  readonly decided_by?: string;
}

/** Persisted decision artifact (one per activation). */
export interface ApprovalDecisionRecord {
  readonly decision: Decision;
  readonly decided_by?: string;
  readonly decided_at: string;
}

/** One row surfaced by listPendingApprovals / `omc graph approvals list`. */
export interface PendingApprovalEntry {
  readonly kind: "approval" | "answer";
  readonly run_id: string;
  readonly activation_id: string;
  readonly node_id: string;
  readonly prompt_text: string;
  readonly created_at: string;
}

export interface RemoteApprovalGateOptions {
  readonly runsRoot: string;
  readonly runId: string;
  /** Poll cadence for decision artifacts (default 2000ms). */
  readonly pollIntervalMs?: number;
  /** Max wait before the timeout policy applies (default: wait forever). */
  readonly timeoutMs?: number;
  /** Resolution for an expired request (default "denied" — fail closed). */
  readonly timeoutPolicy?: Decision;
  /** AbortSignal observed between polls; an aborted wait resolves denied. */
  readonly signal?: AbortSignal;
  /** Best-effort delivery hook (notification channels). Errors are swallowed. */
  readonly notifier?: (
    request: ApprovalRequest,
    record: PendingApprovalRecord,
  ) => void | Promise<void>;
  /**
   * Settles the chat message of the request once it is decided (`answered`), aborted or timed out (`closed`). Waited for at
   * most 5 s; errors are swallowed.
   */
  readonly onSettled?: (request: ApprovalRequest, outcome: SettleOutcome) => Promise<void>;
  /** Injectable clock + sleep for tests. */
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

const APPROVALS_DIR = "approvals";
const PENDING_DIR = "pending";
const DECISIONS_DIR = "decisions";

const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_TIMEOUT_POLICY: Decision = "denied";

const DECISION_VALUES: ReadonlySet<string> = new Set(["approved", "denied"]);

const PENDING_COMPONENTS = [APPROVALS_DIR, PENDING_DIR] as const;
const DECISIONS_COMPONENTS = [APPROVALS_DIR, DECISIONS_DIR] as const;

/** One line per answer event of a run: recorded, refused, accepted or rejected. Lives in the approvals directory. */
const ANSWER_LOG = "answers.log";

interface AnswerEvent {
  readonly event: "recorded" | "refused" | "accepted" | "rejected";
  readonly run_id: string;
  readonly activation_id: string;
  /** The decision of an approval request (approved or denied); human-ask answers carry none. */
  readonly decision?: Decision;
  readonly reason?: string;
}

/**
 * Appends one answer event to the run's answer log. The log is an audit record: a failure to write it is not
 * reported as a failed answer, because the decision itself was already decided by the first write.
 */
function logAnswerEvent(runDir: RunDirHandle, event: AnswerEvent): void {
  const line = `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`;
  try {
    withApprovalOperations(runDir, [APPROVALS_DIR], true, (operations) => {
      const fd = operations.open(ANSWER_LOG, fsConstants.O_APPEND | fsConstants.O_CREAT | fsConstants.O_WRONLY, 0o600);
      try {
        writeSync(fd, line);
      } finally {
        closeSync(fd);
      }
    });
  } catch {
    // Best effort: see above.
  }
}

/**
 * Approval artifacts live two components below the run directory, so the
 * nested traversal is the containment boundary: both `approvals` and its
 * child are opened O_NOFOLLOW from the parent descriptor. A directory swapped
 * for a symlink between validation and use fails closed instead of
 * redirecting a trust decision outside the run directory.
 */
function withApprovalOperations<T>(
  runDir: RunDirHandle,
  components: readonly string[],
  create: boolean,
  operation: (operations: DirectoryOperations) => T,
): T | null {
  return withContainedSubdirectoryOperations(runDir, components, operation, { create });
}

function artifactFileName(activationId: string): string {
  // Activation ids come from the sealed descriptor and are therefore
  // untrusted; refuse traversal-shaped or normalization-ambiguous values.
  assertSafeContainedFileName(activationId);
  return `${activationId}.json`;
}

/**
 * Parse one decision artifact. Returns null for anything that is not a
 * well-formed decision — malformed files are ignored, never trusted.
 */
export function parseDecisionArtifact(
  raw: string,
): ApprovalDecisionRecord | AnswerDecisionRecord | GateDecisionRecord | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const candidate = parsed as Record<string, unknown>;
  if (candidate.kind === "answer") return parseAnswerArtifact(candidate);
  if (candidate.kind === "gate") return parseGateArtifact(candidate);
  if (!DECISION_VALUES.has(candidate.decision as string)) return null;
  if (
    candidate.decided_at !== undefined &&
    typeof candidate.decided_at !== "string"
  ) {
    return null;
  }
  if (
    candidate.decided_by !== undefined &&
    typeof candidate.decided_by !== "string"
  ) {
    return null;
  }
  return {
    decision: candidate.decision as Decision,
    decided_at:
      typeof candidate.decided_at === "string"
        ? candidate.decided_at
        : new Date().toISOString(),
    ...(typeof candidate.decided_by === "string"
      ? { decided_by: candidate.decided_by }
      : {}),
  };
}

function parseAnswerArtifact(candidate: Record<string, unknown>): AnswerDecisionRecord | null {
  const answer = candidate.answer;
  if (typeof answer !== "object" || answer === null || Array.isArray(answer)) return null;
  if (candidate.decided_at !== undefined && typeof candidate.decided_at !== "string") return null;
  if (candidate.decided_by !== undefined && typeof candidate.decided_by !== "string") return null;
  return {
    kind: "answer",
    answer,
    decided_at: typeof candidate.decided_at === "string" ? candidate.decided_at : new Date().toISOString(),
    ...(typeof candidate.decided_by === "string" ? { decided_by: candidate.decided_by } : {}),
  };
}

function parseGateArtifact(candidate: Record<string, unknown>): GateDecisionRecord | null {
  if (candidate.outcome !== "satisfied") return null;
  if (candidate.decided_at !== undefined && typeof candidate.decided_at !== "string") return null;
  if (candidate.decided_by !== undefined && typeof candidate.decided_by !== "string") return null;
  return {
    kind: "gate",
    outcome: "satisfied",
    decided_at: typeof candidate.decided_at === "string" ? candidate.decided_at : new Date().toISOString(),
    ...(typeof candidate.decided_by === "string" ? { decided_by: candidate.decided_by } : {}),
  };
}

function isAnswerDecision(
  decision: ApprovalDecisionRecord | AnswerDecisionRecord | GateDecisionRecord,
): decision is AnswerDecisionRecord {
  return "kind" in decision && decision.kind === "answer";
}

function isGateDecision(
  decision: ApprovalDecisionRecord | AnswerDecisionRecord | GateDecisionRecord,
): decision is GateDecisionRecord {
  return "kind" in decision && decision.kind === "gate";
}

function readDecisionFile(
  runDir: RunDirHandle,
  activationId: string,
): ApprovalDecisionRecord | AnswerDecisionRecord | GateDecisionRecord | null {
  const fileName = artifactFileName(activationId);
  try {
    return withApprovalOperations(runDir, DECISIONS_COMPONENTS, false, (operations) =>
      parseDecisionArtifact(readOperationFileNoFollow(operations, fileName)),
    );
  } catch {
    return null;
  }
}

/** Retire our own pending artifact through the contained descriptor. */
function retirePendingArtifact(runDir: RunDirHandle, activationId: string): void {
  try {
    withApprovalOperations(runDir, PENDING_COMPONENTS, false, (operations) => {
      operations.unlink(artifactFileName(activationId));
    });
  } catch {
    // A missing pending file is fine; leaving one behind only affects
    // `approvals list` freshness, never run correctness.
  }
}

/**
 * Create a remote approval gate. Each prompt persists a pending artifact,
 * fires the best-effort notifier once, then polls for a decision artifact
 * until one resolves or the optional timeout expires.
 */
export function createRemoteApprovalGate(
  options: RemoteApprovalGateOptions,
): HumanApprovalPrompter {
  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const timeoutPolicy = options.timeoutPolicy ?? DEFAULT_TIMEOUT_POLICY;
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const onSettled = options.onSettled;

  return {
    async prompt(request: ApprovalRequest): Promise<Decision> {
      const runDir = resolveRunDirHandle(options.runsRoot, options.runId);
      const settle = async (outcome: SettleOutcome): Promise<void> => {
        if (onSettled !== undefined) await awaitSettlements([settleLater(() => onSettled(request, outcome))]);
      };
      assertSafeContainedFileName(request.activation_id);
      assertSafeContainedFileName(request.node_id);

      const record: PendingApprovalRecord = {
        kind: "approval",
        run_id: request.run_id,
        node_id: request.node_id,
        activation_id: request.activation_id,
        prompt_text: request.prompt_text,
        created_at: new Date(now()).toISOString(),
      };
      withApprovalOperations(runDir, PENDING_COMPONENTS, true, (operations) => {
        writeOperationFileAtomically(
          operations,
          artifactFileName(request.activation_id),
          `${JSON.stringify(record, null, 2)}\n`,
        );
      });

      if (options.notifier !== undefined) {
        try {
          await options.notifier(request, record);
        } catch {
          // Notification delivery is best-effort; the decision file is the
          // source of truth and the gate must never fail on notifier errors.
        }
      }

      const startedAtMs = now();
      for (;;) {
        const decision = readDecisionFile(runDir, request.activation_id);
        if (decision !== null && !("kind" in decision)) {
          // Resolution observed: log the decision, approved or denied alike, then retire the pending artifact (best-effort).
          logAnswerEvent(runDir, { event: "accepted", run_id: request.run_id, activation_id: request.activation_id, decision: decision.decision });
          retirePendingArtifact(runDir, request.activation_id);
          await settle("answered");
          return decision.decision;
        }
        // An aborted/killed run must not hang in the poll loop: resolve
        // denied (fail closed) and let the runner's fence settle ownership.
        if (options.signal?.aborted === true) {
          retirePendingArtifact(runDir, request.activation_id);
          await settle("closed");
          return "denied";
        }
        if (
          options.timeoutMs !== undefined &&
          now() - startedAtMs >= options.timeoutMs
        ) {
          retirePendingArtifact(runDir, request.activation_id);
          await settle("closed");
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
export function listPendingApprovals(runsRoot: string): PendingApprovalEntry[] {
  let runIds: string[];
  try {
    runIds = readdirSync(runsRoot);
  } catch {
    return [];
  }

  const entries: PendingApprovalEntry[] = [];
  for (const runId of runIds) {
    let runDir: RunDirHandle;
    try {
      runDir = resolveRunDirHandle(runsRoot, runId);
    } catch {
      // Malformed run id or a symlinked run directory: never listed.
      continue;
    }
    try {
      withApprovalOperations(runDir, PENDING_COMPONENTS, false, (operations) => {
        for (const file of operations.readDir()) {
          if (!file.endsWith(".json")) continue;
          try {
            const parsed = JSON.parse(
              readOperationFileNoFollow(operations, file),
            ) as Partial<PendingApprovalRecord>;
            if ((parsed as { kind?: unknown }).kind === "gate") continue;
            if (
              typeof parsed.run_id !== "string" ||
              typeof parsed.node_id !== "string" ||
              typeof parsed.activation_id !== "string" ||
              typeof parsed.prompt_text !== "string" ||
              typeof parsed.created_at !== "string"
            ) {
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
          } catch {
            continue;
          }
        }
      });
    } catch {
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
export function writeApprovalDecision(
  runsRoot: string,
  runId: string,
  activationId: string,
  decision: Decision,
  decidedBy?: string,
): ApprovalDecisionRecord {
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
  // A gate's poll ignores a plain decision, so one written here would leave the gate open: the gate is satisfied by `omc gate check`.
  if (readGateRecord(runDir, activationId) !== null) {
    throw new Error(`gate "${activationId}" in run "${runId}" is decided by omc gate check, not by approvals decide`);
  }
  const record: ApprovalDecisionRecord = {
    decision,
    decided_at: new Date().toISOString(),
    ...(decidedBy !== undefined ? { decided_by: decidedBy } : {}),
  };
  const ids = { run_id: runId, activation_id: activationId };
  // The first decision stands, approved or denied: a whole-file exclusive link, so a second decision is refused and logged.
  let existed = false;
  withApprovalOperations(runDir, DECISIONS_COMPONENTS, true, (operations) => {
    try {
      linkOperationFileExclusively(operations, artifactFileName(activationId), `${JSON.stringify(record, null, 2)}\n`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      existed = true;
    }
  });
  if (existed) {
    logAnswerEvent(runDir, { event: "refused", ...ids, decision, reason: "already decided" });
    throw new Error(`question "${activationId}" in run "${runId}" is already decided`);
  }
  logAnswerEvent(runDir, { event: "recorded", ...ids, decision });
  return record;
}

/**
 * The approval decision already recorded for a gate, or null when there is none or it cannot be read.
 * A human-ask answer is not an approval decision.
 */
export function readRecordedApprovalDecision(runsRoot: string, runId: string, activationId: string): Decision | null {
  try {
    assertSafeContainedFileName(runId);
    assertSafeContainedFileName(activationId);
    if (!existsSync(join(runsRoot, runId))) return null;
    const decision = readDecisionFile(resolveRunDirHandle(runsRoot, runId), activationId);
    return decision !== null && !("kind" in decision) ? decision.decision : null;
  } catch {
    return null;
  }
}

/** realpath of a path that exists, or null when it does not. Any other error still throws. */
function realpathIfPresent(path: string): string | null {
  try {
    return realpathSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function readPendingRecord(runDir: RunDirHandle, activationId: string): PendingApprovalRecord | null {
  try {
    return (
      withApprovalOperations(runDir, PENDING_COMPONENTS, false, (operations) =>
        JSON.parse(readOperationFileNoFollow(operations, artifactFileName(activationId))) as PendingApprovalRecord,
      ) ?? null
    );
  } catch {
    return null;
  }
}

export interface HumanAskPrompterOptions {
  readonly runsRoot: string;
  readonly runId: string;
  /** Source paths of filepath answers are resolved against this project root. */
  readonly projectRoot: string;
  /** Best-effort delivery hook for a new question; errors are swallowed. */
  readonly notifier?: (request: HumanAskRequest, record: PendingApprovalRecord) => void | Promise<void>;
}

/**
 * File-backed human-ask gate. `open` writes the pending question once (a resumed
 * run keeps the original `created_at` and deadline); `poll` returns only a
 * decision that re-validates against the question's fields; `close` retires the
 * pending file after the runner has committed the outcome.
 */
export function createHumanAskPrompter(options: HumanAskPrompterOptions): HumanAskPrompter {
  const runDirFor = (): RunDirHandle => resolveRunDirHandle(options.runsRoot, options.runId);
  // An accepted or rejected decision is logged once per prompter, not on every poll tick.
  const logged = new Set<string>();
  const logOnce = (runDir: RunDirHandle, event: AnswerEvent, decidedAt: string): void => {
    const key = `${event.event}\n${event.activation_id}\n${decidedAt}`;
    if (logged.has(key)) return;
    logged.add(key);
    logAnswerEvent(runDir, event);
  };
  return {
    open(request: HumanAskRequest, nowMs: number): number {
      assertSafeContainedFileName(request.activation_id);
      const runDir = runDirFor();
      const existing = readPendingRecord(runDir, request.activation_id);
      if (existing?.deadline_at !== undefined) return Date.parse(existing.deadline_at);
      const deadlineMs = nowMs + request.timeout_ms;
      const record: PendingApprovalRecord = {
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
        writeOperationFileAtomically(
          operations,
          artifactFileName(request.activation_id),
          `${JSON.stringify(record, null, 2)}\n`,
        );
      });
      if (options.notifier !== undefined) {
        const notifier = options.notifier;
        void Promise.resolve()
          .then(() => notifier(request, record))
          .catch(() => undefined);
      }
      return deadlineMs;
    },
    poll(request: HumanAskRequest): GraphHumanAnswer | null {
      const runDir = runDirFor();
      const decision = readDecisionFile(runDir, request.activation_id);
      if (decision === null || !isAnswerDecision(decision)) return null;
      // The roots writeHumanAnswer checked the answer against: the project root recorded when the question was opened.
      // A resumed run may run from another directory, so the cwd of this process is not the same root.
      const pending = readPendingRecord(runDir, request.activation_id);
      // A recorded project root that no longer exists (a removed worktree) is not a root; the run directory still is.
      const projectRoot = realpathIfPresent(pending?.project_root ?? options.projectRoot);
      const roots = [...(projectRoot === null ? [] : [projectRoot]), realpathSync(runDir.path)];
      const ids = { run_id: request.run_id, activation_id: request.activation_id };
      try {
        const answer = checkHumanAnswer(request.fields, decision.answer, storedFileValue(roots));
        logOnce(runDir, { event: "accepted", ...ids }, decision.decided_at);
        return answer;
      } catch (error) {
        // A decision that fails validation is ignored, exactly like a malformed file, and the refusal is logged.
        if (error instanceof HumanAnswerInvalidError) {
          logOnce(runDir, { event: "rejected", ...ids, reason: error.message }, decision.decided_at);
          return null;
        }
        throw error;
      }
    },
    close(request: HumanAskRequest): void {
      retirePendingArtifact(runDirFor(), request.activation_id);
    },
  };
}

export interface SettlingAskPrompter {
  readonly prompter: HumanAskPrompter;
  /** Waits for the settlements that close started, at most 5 s in all. */
  settled(): Promise<void>;
}

/**
 * Settles each human-ask question when the runner closes it: `answered` for a question whose answer poll returned, `closed`
 * for the rest (its deadline passed without an answer). The settlements run in the background; settled() waits for
 * them at most 5 s in all.
 */
export function withQuestionSettlement(
  prompter: HumanAskPrompter,
  settle: (request: HumanAskRequest, outcome: SettleOutcome) => Promise<void>,
): SettlingAskPrompter {
  const answered = new Set<string>();
  const settlements: Promise<void>[] = [];
  return {
    prompter: {
      open: (request, nowMs) => prompter.open(request, nowMs),
      poll(request) {
        const answer = prompter.poll(request);
        if (answer !== null) answered.add(request.activation_id);
        return answer;
      },
      close(request) {
        prompter.close(request);
        const outcome: SettleOutcome = answered.has(request.activation_id) ? "answered" : "closed";
        settlements.push(settleLater(() => settle(request, outcome)));
      },
    },
    settled: () => awaitSettlements(settlements),
  };
}

/**
 * Record a person's answer to a pending question (`omc graph approvals answer`).
 * The answer is checked against the question's fields before anything is
 * written: a refused answer leaves no decision file and keeps the question open.
 * Published files are copied into the run directory before the decision lands;
 * when the decision then loses a race, those copies are removed again.
 */
export function writeHumanAnswer(options: {
  readonly runsRoot: string;
  readonly runId: string;
  readonly activationId: string;
  readonly input: unknown;
  readonly projectRoot: string;
  readonly decidedBy?: string;
}): AnswerDecisionRecord {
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
  const checked = checkHumanAnswer(
    pending.fields,
    options.input,
    sourceFileValue(options.projectRoot, roots),
  );
  const alreadyAnswered = (): Error =>
    new Error(`question "${options.activationId}" in run "${options.runId}" is already answered`);
  // The first answer stands. Refused before anything is copied, so a second
  // answer never replaces the files the first answer points at.
  const ids = { run_id: options.runId, activation_id: options.activationId };
  const refused = (): Error => {
    logAnswerEvent(runDir, { event: "refused", ...ids, reason: "already answered" });
    return alreadyAnswered();
  };
  if (hasDecisionFile(runDir, options.activationId)) throw refused();
  const answer = publishAnswerFiles(runDir, options.activationId, checked, pending.publish ?? []);
  const record: AnswerDecisionRecord = {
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
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") throw refused();
        throw error;
      }
    });
  } catch (error) {
    removePublishedFiles(runDir, answer, pending.publish ?? []);
    throw error;
  }
  logAnswerEvent(runDir, { event: "recorded", ...ids });
  return record;
}

/** True when the question already has a decision file of any content: the first one written stands. */
function hasDecisionFile(runDir: RunDirHandle, activationId: string): boolean {
  return withApprovalOperations(runDir, DECISIONS_COMPONENTS, true, (operations) =>
    operations.readDir().includes(artifactFileName(activationId)),
  ) ?? false;
}

/** Pending artifact of a gate node (`kind: "gate"`); `created_at` starts the timeout. */
export interface GatePendingRecord {
  readonly kind: "gate";
  readonly run_id: string;
  readonly node_id: string;
  readonly activation_id: string;
  readonly title: string;
  readonly created_at: string;
  readonly gate: GateSpec;
  readonly timeout_ms: number;
  readonly escalate: boolean;
}

/** One open gate as `omc gate check` and `listOpenGates` report it. */
export interface OpenGate {
  readonly run_id: string;
  readonly node_id: string;
  readonly activation_id: string;
  readonly title: string;
  readonly created_at: string;
  readonly gate: { readonly gate: GateSpec; readonly timeout_ms: number };
}

export interface GatePrompterOptions {
  readonly runsRoot: string;
  readonly runId: string;
  /** Runs `gh` for gh_run and gh_pr gates; defaults to the real gh CLI. */
  readonly ghRunner?: GhRunner;
  /** Escalation hook: receives one line when an escalating gate fails or expires. Errors are swallowed. */
  readonly notifier?: (message: string) => void | Promise<void>;
  /** Receives one line each time an open gate's check gets a new diagnosis (gh unavailable, gh call failed). Defaults to stderr. */
  readonly reporter?: (line: string) => void;
}

function readGateRecord(runDir: RunDirHandle, activationId: string): GatePendingRecord | null {
  try {
    const parsed = withApprovalOperations(runDir, PENDING_COMPONENTS, false, (operations) =>
      JSON.parse(readOperationFileNoFollow(operations, artifactFileName(activationId))) as Partial<GatePendingRecord>,
    );
    return parsed?.kind === "gate" ? (parsed as GatePendingRecord) : null;
  } catch {
    return null;
  }
}

/**
 * File-backed gate source. `open` writes the pending gate once; `poll` reports a
 * decision file (written by `omc gate check`) or evaluates the gate itself; `close`
 * retires the pending file after the runner has committed the outcome.
 */
export function createGatePrompter(options: GatePrompterOptions): GatePrompter {
  const runDirFor = (): RunDirHandle => resolveRunDirHandle(options.runsRoot, options.runId);
  const ghRunner = options.ghRunner ?? defaultGhRunner;
  const reporter = options.reporter ?? ((line: string): void => void process.stderr.write(`${line}\n`));
  // The diagnosis last reported per activation: an open gate reports its diagnosis once per change, not on every poll.
  const reportedDiagnoses = new Map<string, string>();
  return {
    open(request: GateRequest, nowMs: number): void {
      assertSafeContainedFileName(request.activation_id);
      const runDir = runDirFor();
      if (readGateRecord(runDir, request.activation_id) !== null) return;
      const record: GatePendingRecord = {
        kind: "gate",
        run_id: request.run_id,
        node_id: request.node_id,
        activation_id: request.activation_id,
        title: request.title,
        created_at: new Date(nowMs).toISOString(),
        gate: request.gate,
        timeout_ms: request.timeout_ms,
        escalate: request.escalate,
      };
      withApprovalOperations(runDir, PENDING_COMPONENTS, true, (operations) => {
        writeOperationFileAtomically(
          operations,
          artifactFileName(request.activation_id),
          `${JSON.stringify(record, null, 2)}\n`,
        );
      });
    },
    poll(request: GateRequest, nowMs: number): GateOutcome | null {
      const runDir = runDirFor();
      const decision = readDecisionFile(runDir, request.activation_id);
      if (decision !== null && isGateDecision(decision)) return "satisfied";
      const pending = readGateRecord(runDir, request.activation_id);
      // A start time that does not parse is read as now: the pending file was written by this runner, so this is only a damaged file.
      const parsedStart = pending === null ? NaN : Date.parse(pending.created_at);
      const startedAtMs = Number.isFinite(parsedStart) ? parsedStart : nowMs;
      const evaluation = evaluateGate(
        { gate: request.gate, timeout_ms: request.timeout_ms },
        nowMs,
        startedAtMs,
        ghRunner,
      );
      if (evaluation.status === "open") {
        if (evaluation.diagnosis === undefined) {
          reportedDiagnoses.delete(request.activation_id);
        } else if (reportedDiagnoses.get(request.activation_id) !== evaluation.diagnosis) {
          reportedDiagnoses.set(request.activation_id, evaluation.diagnosis);
          reporter(`Gate ${request.node_id} (${request.title}) is still open: ${evaluation.diagnosis}. Run ${request.run_id}.`);
        }
        return null;
      }
      reportedDiagnoses.delete(request.activation_id);
      if (evaluation.status !== "satisfied" && request.escalate && options.notifier !== undefined) {
        const detail = evaluation.diagnosis === undefined ? "" : `: ${evaluation.diagnosis}`;
        try {
          const delivered = options.notifier(
            `Gate ${request.node_id} (${request.title}) ${evaluation.status}${detail}. Run ${request.run_id}.`,
          );
          if (delivered !== undefined) void Promise.resolve(delivered).catch(() => undefined);
        } catch {
          // Escalation is best-effort; the gate outcome never depends on it.
        }
      }
      return evaluation.status;
    },
    close(request: GateRequest): void {
      retirePendingArtifact(runDirFor(), request.activation_id);
    },
  };
}

/** Gates whose pending file exists in a runs root (read-only; malformed files are skipped). */
export function listOpenGates(runsRoot: string): OpenGate[] {
  let runIds: string[];
  try {
    runIds = readdirSync(runsRoot);
  } catch {
    return [];
  }
  const gates: OpenGate[] = [];
  for (const runId of runIds) {
    let runDir: RunDirHandle;
    try {
      runDir = resolveRunDirHandle(runsRoot, runId);
    } catch {
      continue;
    }
    try {
      withApprovalOperations(runDir, PENDING_COMPONENTS, false, (operations) => {
        for (const file of operations.readDir()) {
          if (!file.endsWith(".json")) continue;
          try {
            const parsed = JSON.parse(readOperationFileNoFollow(operations, file)) as Partial<GatePendingRecord>;
            if (
              parsed.kind !== "gate" ||
              typeof parsed.run_id !== "string" ||
              typeof parsed.node_id !== "string" ||
              typeof parsed.activation_id !== "string" ||
              typeof parsed.title !== "string" ||
              typeof parsed.created_at !== "string" ||
              parsed.gate === undefined ||
              typeof parsed.timeout_ms !== "number"
            ) {
              continue;
            }
            // `omc gate check` acts on these files unattended: the gate is read with the schema of the runner, and a start time that
            // does not parse would make every elapsed comparison false (a timer never fires, a gh gate never expires).
            const gate = gateSpecSchema.safeParse(parsed.gate);
            if (!gate.success || !Number.isFinite(Date.parse(parsed.created_at))) continue;
            gates.push({
              run_id: parsed.run_id,
              node_id: parsed.node_id,
              activation_id: parsed.activation_id,
              title: parsed.title,
              created_at: parsed.created_at,
              gate: { gate: gate.data, timeout_ms: parsed.timeout_ms },
            });
          } catch {
            continue;
          }
        }
      });
    } catch {
      continue;
    }
  }
  return gates.sort((a, b) => a.created_at.localeCompare(b.created_at));
}

/** Records that a gate is satisfied (`omc gate check`); the runner's poll observes it on its next tick. */
export function writeGateDecision(
  runsRoot: string,
  runId: string,
  activationId: string,
  decidedBy?: string,
): void {
  assertSafeContainedFileName(runId);
  assertSafeContainedFileName(activationId);
  const runDir = resolveRunDirHandle(runsRoot, runId);
  const record: GateDecisionRecord = {
    kind: "gate",
    outcome: "satisfied",
    decided_at: new Date().toISOString(),
    ...(decidedBy !== undefined ? { decided_by: decidedBy } : {}),
  };
  withApprovalOperations(runDir, DECISIONS_COMPONENTS, true, (operations) => {
    writeOperationFileAtomically(
      operations,
      artifactFileName(activationId),
      `${JSON.stringify(record, null, 2)}\n`,
    );
  });
}

/**
 * Remove a run's pending artifacts (best-effort housekeeping).
 *
 * Descriptor-relative unlink of the entries rather than a recursive pathname
 * removal: `rmSync` on `<runDir>/approvals/pending` would re-resolve the
 * nested pathname and could follow a swapped component. The now-empty
 * directory is left in place, which only affects listing freshness.
 */
export function prunePendingApprovals(runsRoot: string, runId: string): void {
  try {
    assertSafeContainedFileName(runId);
    const runDir = resolveRunDirHandle(runsRoot, runId);
    withApprovalOperations(runDir, PENDING_COMPONENTS, false, (operations) => {
      for (const file of operations.readDir()) {
        try {
          operations.unlink(file);
        } catch {
          // Skip entries we cannot retire; housekeeping never surfaces.
        }
      }
    });
  } catch {
    // Housekeeping only; never surface.
  }
}
