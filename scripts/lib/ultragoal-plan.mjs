// Plan directory and blocker classification of an ultragoal, shared by the Stop and /goal hooks.
// Mirrors src/ultragoal/artifacts.ts (ultragoalDir, lastBlockerClassification): the two must agree on the layout and on
// which ledger events end a classification.

import { readFileSync } from "node:fs";
import { join } from "node:path";

const PLAN_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/;

// Ledger events after which a blocker classification no longer describes the active goal.
const STALE_CLASSIFICATION_EVENTS = new Set([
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

// Directory of the plan: .omc/ultragoal/plans/<planId> for a multi-plan, the legacy .omc/ultragoal otherwise.
export function ultragoalPlanDir(omcRoot, planId) {
  return typeof planId === "string" && PLAN_ID_PATTERN.test(planId)
    ? join(omcRoot, "ultragoal", "plans", planId)
    : join(omcRoot, "ultragoal");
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
