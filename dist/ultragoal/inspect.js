import { readFile } from 'node:fs/promises';
import { readUltragoalPlan, resolveActivePlanId, ultragoalLedgerPath, UltragoalError } from './artifacts.js';
export const ULTRAGOAL_INSPECTION_VERSION = 'omc_ultragoal_inspection_v1';
/** The ledger event that records each goal status, used to propose the missing append. */
const EVENT_FOR_STATUS = {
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
export async function inspectUltragoal(cwd, planId) {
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
async function readPlanForInspection(cwd, planId) {
    let plan;
    try {
        plan = await readUltragoalPlan(cwd, planId);
    }
    catch (error) {
        if (error instanceof SyntaxError)
            throw new UltragoalError(`goals.json cannot be parsed: ${error.message}`);
        throw error;
    }
    if (plan.goals.some((goal) => typeof goal !== 'object' || goal === null)) {
        throw new UltragoalError('goals.json has an entry in goals that is not an object');
    }
    return plan;
}
async function readLedger(path) {
    let raw;
    try {
        raw = await readFile(path, 'utf-8');
    }
    catch (error) {
        if (error.code === 'ENOENT')
            return { entries: [], malformed: [] };
        throw error;
    }
    const entries = [];
    const malformed = [];
    raw.split('\n').forEach((text, index) => {
        if (text.trim() === '')
            return;
        const entry = parseLedgerLine(text, index + 1);
        if (entry)
            entries.push(entry);
        else
            malformed.push(index + 1);
    });
    return { entries, malformed };
}
function parseLedgerLine(text, line) {
    let value;
    try {
        value = JSON.parse(text);
    }
    catch {
        return undefined;
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value))
        return undefined;
    const record = value;
    const { ts, event } = record;
    if (typeof ts !== 'string' || typeof event !== 'string')
        return undefined;
    const time = Date.parse(ts);
    if (!Number.isFinite(time))
        return undefined;
    return {
        line,
        ts,
        time,
        event,
        goalId: typeof record.goalId === 'string' ? record.goalId : null,
        status: typeof record.status === 'string' ? record.status : null,
    };
}
function lastAggregateEntry(entries) {
    let found;
    for (const entry of entries) {
        if (entry.event === 'aggregate_completed')
            found = entry;
    }
    return found;
}
// R1: the active goal, when there is one, is in progress.
function checkActiveGoal(plan) {
    if (plan.activeGoalId === undefined)
        return [];
    const active = plan.goals.find((goal) => goal.id === plan.activeGoalId);
    if (active?.status === 'in_progress')
        return [];
    return [{ code: 'R1', goalId: plan.activeGoalId, expected: 'in_progress', actual: active?.status ?? 'missing' }];
}
// R2: only the active goal may be in progress. In aggregate mode the goal that recorded aggregate_completed may stay in progress without activeGoalId.
function checkSingleInProgress(plan, aggregateGoalId) {
    const findings = [];
    for (const goal of plan.goals) {
        if (goal.status !== 'in_progress' || goal.id === plan.activeGoalId || goal.id === aggregateGoalId)
            continue;
        findings.push({ code: 'R2', goalId: goal.id, expected: plan.activeGoalId ?? 'no in_progress goal', actual: 'in_progress' });
    }
    return findings;
}
// R3: the status in goals.json is the last status the ledger recorded for the goal (pending when the ledger has none).
function checkGoalStatuses(plan, entries) {
    const recorded = new Map();
    for (const entry of entries) {
        if (entry.goalId !== null && entry.status !== null)
            recorded.set(entry.goalId, entry.status);
    }
    const findings = [];
    for (const goal of plan.goals) {
        const expected = recorded.get(goal.id) ?? 'pending';
        if (expected !== goal.status)
            findings.push({ code: 'R3', goalId: goal.id, expected, actual: goal.status });
    }
    return findings;
}
// R4: a complete goal carries evidence.
function checkCompleteEvidence(plan) {
    return plan.goals
        .filter((goal) => goal.status === 'complete' && (goal.evidence ?? '').trim() === '')
        .map((goal) => ({ code: 'R4', goalId: goal.id, expected: 'non-empty evidence', actual: 'empty' }));
}
// R5: aggregateCompletion is present exactly when the ledger has aggregate_completed.
function checkAggregateCompletion(plan, aggregate) {
    const inLedger = aggregate !== undefined;
    const inPlan = plan.aggregateCompletion !== undefined;
    if (inLedger === inPlan)
        return [];
    return [{
            code: 'R5',
            goalId: null,
            expected: inLedger ? 'aggregateCompletion present' : 'aggregateCompletion absent',
            actual: inPlan ? 'aggregateCompletion present' : 'aggregateCompletion absent',
        }];
}
// R6: ledger timestamps never go backwards.
function checkTimestamps(entries) {
    const findings = [];
    let latest;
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
function checkMalformedLines(lines) {
    return lines.map((line) => ({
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
function recoveryDecision(plan, entries, findings) {
    const first = findings[0];
    if (first === undefined)
        return 'none';
    const onlyGoalStatus = findings.every((finding) => finding.code === 'R3' && finding.goalId === first.goalId);
    const last = entries.length > 0 ? entries[entries.length - 1] : undefined;
    const planIsNewer = last === undefined || Date.parse(plan.updatedAt) > last.time;
    const event = EVENT_FOR_STATUS[first.actual];
    if (onlyGoalStatus && planIsNewer && first.goalId !== null && event !== undefined) {
        return `append-ledger:${first.goalId}:${event}`;
    }
    return 'manual';
}
