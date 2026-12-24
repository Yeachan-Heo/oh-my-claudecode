import { readFile } from 'node:fs/promises';
import { readUltragoalPlan, resolveActivePlanId, ultragoalLedgerPath, UltragoalError, type UltragoalPlan } from './artifacts.js';

export const ULTRAGOAL_INSPECTION_VERSION = 'omc_ultragoal_inspection_v1';

export interface UltragoalInspectionFinding {
  code: 'R1' | 'R2' | 'R3' | 'R4' | 'R5' | 'R6' | 'R7';
  goalId: string | null;
  expected: string;
  actual: string;
}

export interface UltragoalInspection {
  version: typeof ULTRAGOAL_INSPECTION_VERSION;
  findings: UltragoalInspectionFinding[];
  /** `none`, `append-ledger:<goalId>:<event>` (the plan is newer than the ledger), or `manual`. */
  recovery_decision: string;
}

interface LedgerEntry {
  line: number;
  ts: string;
  time: number;
  event: string;
  goalId: string | null;
  status: string | null;
}

interface LedgerRead {
  entries: LedgerEntry[];
  malformed: number[];
}

/** The ledger event that records each goal status, used to propose the missing append. */
const EVENT_FOR_STATUS: Record<string, string> = {
  pending: 'goal_retried',
  in_progress: 'goal_started',
  complete: 'goal_completed',
  failed: 'goal_failed',
  review_blocked: 'goal_review_blocked',
};

/**
 * Read-only comparison of goals.json with ledger.jsonl. Nothing is written.
 * Checkpoints write goals.json before they append to the ledger, so a crash between the two leaves them disagreeing.
 */
export async function inspectUltragoal(cwd: string, planId?: string): Promise<UltragoalInspection> {
  const resolvedPlanId = await resolveActivePlanId(cwd, planId);
  const plan = await readPlanForInspection(cwd, resolvedPlanId);
  const ledger = await readLedger(ultragoalLedgerPath(cwd, resolvedPlanId));
  const aggregate = lastAggregateEntry(ledger.entries);
  const findings = [
    ...checkActiveGoal(plan),
    ...checkSingleInProgress(plan, aggregate?.goalId ?? undefined),
    ...checkGoalStatuses(plan, ledger.entries),
    ...checkCompleteEvidence(plan),
    ...checkAggregateCompletion(plan, aggregate),
    ...checkTimestamps(ledger.entries),
    ...checkMalformedLines(ledger.malformed),
  ];
  return {
    version: ULTRAGOAL_INSPECTION_VERSION,
    findings,
    recovery_decision: recoveryDecision(plan, ledger.entries, findings),
  };
}

/** The plan, or an UltragoalError the CLI prints: a truncated goals.json or a goal that is not an object is not a crash. */
async function readPlanForInspection(cwd: string, planId: string | undefined): Promise<UltragoalPlan> {
  let plan: UltragoalPlan;
  try {
    plan = await readUltragoalPlan(cwd, planId);
  } catch (error) {
    if (error instanceof SyntaxError) throw new UltragoalError(`goals.json cannot be parsed: ${error.message}`);
    throw error;
  }
  if (plan.goals.some((goal) => typeof goal !== 'object' || goal === null)) {
    throw new UltragoalError('goals.json has an entry in goals that is not an object');
  }
  return plan;
}

async function readLedger(path: string): Promise<LedgerRead> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { entries: [], malformed: [] };
    throw error;
  }
  const entries: LedgerEntry[] = [];
  const malformed: number[] = [];
  raw.split('\n').forEach((text, index) => {
    if (text.trim() === '') return;
    const entry = parseLedgerLine(text, index + 1);
    if (entry) entries.push(entry);
    else malformed.push(index + 1);
  });
  return { entries, malformed };
}

function parseLedgerLine(text: string, line: number): LedgerEntry | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const { ts, event } = record;
  if (typeof ts !== 'string' || typeof event !== 'string') return undefined;
  const time = Date.parse(ts);
  if (!Number.isFinite(time)) return undefined;
  return {
    line,
    ts,
    time,
    event,
    goalId: typeof record.goalId === 'string' ? record.goalId : null,
    status: typeof record.status === 'string' ? record.status : null,
  };
}

function lastAggregateEntry(entries: LedgerEntry[]): LedgerEntry | undefined {
  let found: LedgerEntry | undefined;
  for (const entry of entries) {
    if (entry.event === 'aggregate_completed') found = entry;
  }
  return found;
}

// R1: the active goal, when there is one, is in progress.
function checkActiveGoal(plan: UltragoalPlan): UltragoalInspectionFinding[] {
  if (plan.activeGoalId === undefined) return [];
  const active = plan.goals.find((goal) => goal.id === plan.activeGoalId);
  if (active?.status === 'in_progress') return [];
  return [{ code: 'R1', goalId: plan.activeGoalId, expected: 'in_progress', actual: active?.status ?? 'missing' }];
}

// R2: only the active goal may be in progress. In aggregate mode the goal that recorded aggregate_completed may stay in progress without activeGoalId.
function checkSingleInProgress(plan: UltragoalPlan, aggregateGoalId: string | undefined): UltragoalInspectionFinding[] {
  const findings: UltragoalInspectionFinding[] = [];
  for (const goal of plan.goals) {
    if (goal.status !== 'in_progress' || goal.id === plan.activeGoalId || goal.id === aggregateGoalId) continue;
    findings.push({ code: 'R2', goalId: goal.id, expected: plan.activeGoalId ?? 'no in_progress goal', actual: 'in_progress' });
  }
  return findings;
}

// R3: the status in goals.json is the last status the ledger recorded for the goal (pending when the ledger has none).
function checkGoalStatuses(plan: UltragoalPlan, entries: LedgerEntry[]): UltragoalInspectionFinding[] {
  const recorded = new Map<string, string>();
  for (const entry of entries) {
    if (entry.goalId !== null && entry.status !== null) recorded.set(entry.goalId, entry.status);
  }
  const findings: UltragoalInspectionFinding[] = [];
  for (const goal of plan.goals) {
    const expected = recorded.get(goal.id) ?? 'pending';
    if (expected !== goal.status) findings.push({ code: 'R3', goalId: goal.id, expected, actual: goal.status });
  }
  return findings;
}

// R4: a complete goal carries evidence.
function checkCompleteEvidence(plan: UltragoalPlan): UltragoalInspectionFinding[] {
  return plan.goals
    .filter((goal) => goal.status === 'complete' && (goal.evidence ?? '').trim() === '')
    .map((goal): UltragoalInspectionFinding => ({ code: 'R4', goalId: goal.id, expected: 'non-empty evidence', actual: 'empty' }));
}

// R5: aggregateCompletion is present exactly when the ledger has aggregate_completed.
function checkAggregateCompletion(plan: UltragoalPlan, aggregate: LedgerEntry | undefined): UltragoalInspectionFinding[] {
  const inLedger = aggregate !== undefined;
  const inPlan = plan.aggregateCompletion !== undefined;
  if (inLedger === inPlan) return [];
  return [{
    code: 'R5',
    goalId: null,
    expected: inLedger ? 'aggregateCompletion present' : 'aggregateCompletion absent',
    actual: inPlan ? 'aggregateCompletion present' : 'aggregateCompletion absent',
  }];
}

// R6: ledger timestamps never go backwards.
function checkTimestamps(entries: LedgerEntry[]): UltragoalInspectionFinding[] {
  const findings: UltragoalInspectionFinding[] = [];
  let latest: LedgerEntry | undefined;
  for (const entry of entries) {
    if (latest !== undefined && entry.time < latest.time) {
      findings.push({ code: 'R6', goalId: entry.goalId, expected: `at or after ${latest.ts}`, actual: entry.ts });
      continue;
    }
    latest = entry;
  }
  return findings;
}

// R7: every ledger line parses; the rest of the report is still produced.
function checkMalformedLines(lines: number[]): UltragoalInspectionFinding[] {
  return lines.map((line): UltragoalInspectionFinding => ({
    code: 'R7',
    goalId: null,
    expected: 'one JSON object with ts and event per line',
    actual: `line ${line}`,
  }));
}

/**
 * `append-ledger` only when the single finding is a status mismatch of one goal and the plan is newer than the ledger.
 * Every other disagreement needs a person to decide. The event is the last one of a checkpoint that writes several ledger
 * lines (for example final_review_failed or goal_review_blocked), so a person checks the ledger before appending it.
 */
function recoveryDecision(plan: UltragoalPlan, entries: LedgerEntry[], findings: UltragoalInspectionFinding[]): string {
  const first = findings[0];
  if (first === undefined) return 'none';
  const onlyGoalStatus = findings.every((finding) => finding.code === 'R3' && finding.goalId === first.goalId);
  const last = entries.length > 0 ? entries[entries.length - 1] : undefined;
  const planIsNewer = last === undefined || Date.parse(plan.updatedAt) > last.time;
  const event = EVENT_FOR_STATUS[first.actual];
  if (onlyGoalStatus && planIsNewer && first.goalId !== null && event !== undefined) {
    return `append-ledger:${first.goalId}:${event}`;
  }
  return 'manual';
}
