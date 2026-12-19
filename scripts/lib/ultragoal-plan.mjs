// Plan directory and blocker classification of an ultragoal, shared by the Stop and /goal hooks.
// Mirrors src/ultragoal/artifacts.ts (ultragoalDir, lastBlockerClassification): the two must agree on the layout and on
// which ledger events end a classification.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const PLAN_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

// Ledger events after which a blocker classification no longer describes the active goal. Mirrors CLASSIFICATION_STALE_EVENTS
// in src/ultragoal/artifacts.ts; a parity test keeps the two lists equal.
export const STALE_CLASSIFICATION_EVENTS = new Set([
  "goal_started",
  "goal_resumed",
  "goal_retried",
  "goal_completed",
  "goal_failed",
  "goal_blocked",
  "goal_review_blocked",
  "final_review_failed",
  "aggregate_completed",
  "steering_accepted",
]);

// Ledger events after which a review round refused at the blocker ceiling no longer closes the turn: the work resumes.
// goal_failed and goal_blocked do not end it; they are the checkpoints the refusal names. A steering_accepted row of the kind
// annotate_ledger is a note and resumes nothing (the same rule as countLedgerGoalStateChanges in persistent-mode.mjs).
const RESUMING_AFTER_CAPPED_REFUSAL = new Set([
  "goal_started",
  "goal_resumed",
  "goal_retried",
  "goal_completed",
  "goal_added",
  "goal_review_blocked",
  "aggregate_completed",
  "steering_accepted",
]);

export function hasPlanId(planId) {
  return typeof planId === "string" && PLAN_ID_PATTERN.test(planId);
}

// The terminal verdict of a plan's goals.json. planAware (the switch OMC_JEV_STOP_PROGRESS=1, or a plan_id in the state): the
// plan's own `resolved` verdict decides first, and superseded goals are not counted. Otherwise the rule the hooks had before
// plans existed: every goal complete or review_blocked.
export function ultragoalPlanTerminal(plan, planAware) {
  if (!plan || typeof plan !== "object") return false;
  if (planAware && typeof plan.resolved === "boolean") return plan.resolved;
  if (plan.aggregateCompletion?.status === "complete") return true;
  if (!Array.isArray(plan.goals) || plan.goals.length === 0) return false;
  return plan.goals
    .filter((goal) => !planAware || goal?.steeringStatus !== "superseded")
    .every((goal) => {
      const status = typeof goal?.status === "string" ? goal.status.trim().toLowerCase() : "";
      return status === "complete" || status === "review_blocked";
    });
}

// Directory of the plan. A valid planId (the state's plan_id) names .omc/ultragoal/plans/<planId>. Without one, the same
// order as resolveActivePlanId in src/ultragoal/artifacts.ts: the legacy .omc/ultragoal when its goals.json exists, else
// the only plan under plans/. Several plans with no planId fall back to the legacy directory, which holds no plan.
export function ultragoalPlanDir(omcRoot, planId) {
  if (typeof planId === "string" && PLAN_ID_PATTERN.test(planId)) return join(omcRoot, "ultragoal", "plans", planId);
  const legacy = join(omcRoot, "ultragoal");
  if (existsSync(join(legacy, "goals.json"))) return legacy;
  const plansDir = join(legacy, "plans");
  let plans = [];
  try {
    plans = readdirSync(plansDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && PLAN_ID_PATTERN.test(entry.name))
      .map((entry) => entry.name);
  } catch {
    plans = [];
  }
  return plans.length === 1 ? join(plansDir, plans[0]) : legacy;
}

// True while the last final_review_failed row of the plan ledger is the capped refusal (the ceiling refused the round, so the
// remaining blockers are for the user) and no later row resumed the work. The Stop hook releases the turn on it.
export function isCappedReviewRefusalCurrent(planDir) {
  let text;
  try {
    text = readFileSync(join(planDir, "ledger.jsonl"), "utf8");
  } catch {
    return false;
  }
  let capped = false;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    if (entry.event === "final_review_failed") capped = entry.capped === true;
    else if (entry.event === "steering_accepted" && entry.steeringKind === "annotate_ledger") continue;
    else if (RESUMING_AFTER_CAPPED_REFUSAL.has(entry.event)) capped = false;
  }
  return capped;
}

// The classification the Stop hook may act on: the last blocker_classified row of the plan ledger, provided it names the
// active goal and no later row changed the goal's state. Null otherwise, including when the ledger is missing.
export function currentBlockerClassification(planDir, activeGoalId) {
  let text;
  try {
    text = readFileSync(join(planDir, "ledger.jsonl"), "utf8");
  } catch {
    return null;
  }
  let last = null;
  let stale = false;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    if (entry.event === "blocker_classified") {
      last = entry;
      stale = false;
    } else if (STALE_CLASSIFICATION_EVENTS.has(entry.event)) {
      stale = true;
    }
  }
  if (!last || stale || !activeGoalId || last.goalId !== activeGoalId) return null;
  return typeof last.classification === "string" ? last.classification : null;
}
