/**
 * Mechanical checks for a `/goal` condition drafted by the goal-draft skill.
 *
 * Pure function: no I/O, no tool calls. The rules mirror the self-check of the
 * qwen-code goal-draft skill (Apache-2.0, packages/core/src/skills/bundled/goal-draft/SKILL.md).
 * The evaluator of a Goal sees only transcript evidence, so a condition that
 * cannot be checked by a command, an exit code, or a pasted result is refused.
 */

export const GOAL_MAX_LENGTH = 4000;

const REQUIRED_LABELS = ['Outcome', 'Done when', 'Must not', 'Context'] as const;
const LABELS = ['Outcome', 'Done when', 'Must not', 'Budget', 'On block', 'Context'] as const;
const SUBJECTIVE_WORDS = ['clean', 'better', 'robust', 'elegant', 'reasonable'] as const;
const IRREVERSIBLE_PATTERN = /\b(push|delete|publish|force-push)\b/gi;
const LABEL_PATTERN = new RegExp(`(?:^|\\s)(${LABELS.join('|')}):`, 'g');
const NUMBERED_ITEM_PATTERN = /(?:^|\s)(\d+)\)\s/g;
const TURN_CLAUSE_PATTERN = /\bstop after \d+ turns?\b/i;
const USER_CONFIRMATION_PATTERN = /\bafter (?:the )?user (?:confirms|approves)\b/i;
const CHECKABLE_PATTERN = /`[^`\n]+`|\bexits?\b|\bexit code\b|\bpaste\b/i;

export interface GoalCheckResult {
  readonly ok: boolean;
  readonly length: number;
  readonly errors: readonly string[];
  readonly warnings: readonly string[];
}

interface Segment {
  /** Label that opens the segment, or undefined for text before the first label. */
  readonly label: string | undefined;
  readonly body: string;
}

function splitSegments(text: string): Segment[] {
  const labels = [...text.matchAll(LABEL_PATTERN)];
  if (labels.length === 0) return [{ label: undefined, body: text }];
  const segments: Segment[] = [];
  const preamble = text.slice(0, labels[0].index ?? 0);
  if (preamble.trim().length > 0) segments.push({ label: undefined, body: preamble });
  labels.forEach((match, i) => {
    const start = (match.index ?? 0) + match[0].length;
    const end = i + 1 < labels.length ? (labels[i + 1].index ?? text.length) : text.length;
    segments.push({ label: match[1], body: text.slice(start, end) });
  });
  return segments;
}

function checkDoneWhen(body: string, errors: string[]): void {
  const numbers = [...body.matchAll(NUMBERED_ITEM_PATTERN)].map((match) => Number(match[1]));
  if (numbers.length === 0) {
    errors.push('Done when has no numbered items (1) 2) ...)');
  } else if (numbers.some((n, i) => n !== i + 1)) {
    errors.push('Done when items must be numbered 1), 2), ... in order');
  }
  if (!CHECKABLE_PATTERN.test(body)) {
    errors.push('Done when needs a command in backticks, an exit code, or a paste request');
  }
  for (const word of SUBJECTIVE_WORDS) {
    if (new RegExp(`\\b${word}\\b`, 'i').test(body)) errors.push(`subjective: ${word}`);
  }
  if (USER_CONFIRMATION_PATTERN.test(body)) {
    errors.push('"after the user confirms" is not a completion condition');
  }
}

/** Check a `/goal` condition against the goal-draft rules. */
export function checkGoalCondition(condition: string): GoalCheckResult {
  const length = Array.from(condition).length;
  const errors: string[] = [];
  const warnings: string[] = [];

  if (length > GOAL_MAX_LENGTH) {
    errors.push(`too long: ${length} characters, limit ${GOAL_MAX_LENGTH}`);
  }
  if (condition.includes('<TODO:')) {
    errors.push('Needs clarification: unresolved <TODO: ...> marker');
  }

  const segments = splitSegments(condition);
  const bodies = (label: string): string[] => segments.filter((s) => s.label === label).map((s) => s.body);

  for (const label of REQUIRED_LABELS) {
    if (bodies(label).length === 0) errors.push(`missing: ${label}`);
  }
  if (bodies('Budget').length === 0 && bodies('On block').length === 0) {
    errors.push('missing: Budget or On block');
  }

  const outcomeCount = bodies('Outcome').length;
  if (outcomeCount > 1) errors.push(`Outcome appears ${outcomeCount} times; write exactly one`);

  const doneWhenBodies = bodies('Done when');
  if (doneWhenBodies.length > 1) errors.push(`Done when appears ${doneWhenBodies.length} times; write exactly one`);
  for (const doneWhen of doneWhenBodies) checkDoneWhen(doneWhen, errors);

  for (const segment of segments) {
    if (segment.label === 'Must not') continue;
    for (const match of segment.body.matchAll(IRREVERSIBLE_PATTERN)) {
      errors.push(`irreversible action outside Must not: ${match[0].toLowerCase()}`);
    }
  }

  if (!TURN_CLAUSE_PATTERN.test(condition)) {
    warnings.push('no turn clause: Budget has no "stop after N turns"; the turn limit is not stated');
  }

  return { ok: errors.length === 0, length, errors, warnings };
}
