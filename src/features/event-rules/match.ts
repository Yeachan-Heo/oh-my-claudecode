import type { EventRule, RepoEvent } from './types.js';

/**
 * Why a rule does not match an event, or null when it matches. The first failing check is named, so the reason
 * reads as one fact, e.g. `author is bob, not alice`. Pure: no I/O, no state.
 */
export function mismatch(rule: EventRule, event: RepoEvent): string | null {
  if (event.kind !== rule.on) return `event is ${event.kind}, not ${rule.on}`;

  const { pr, author, label, branch, title } = rule.filter;
  if (pr !== undefined && event.number !== pr) {
    return `PR is ${event.number === null ? 'none' : `#${event.number}`}, not #${pr}`;
  }
  if (author !== undefined && !sameIgnoringCase(event.author, author)) {
    return `author is ${event.author ?? 'none'}, not ${author}`;
  }
  if (label !== undefined && !event.labels.some((name) => sameIgnoringCase(name, label))) {
    return `no label ${label} on the event (labels: ${event.labels.join(', ') || 'none'})`;
  }
  if (branch !== undefined && event.branch !== branch) {
    return `branch is ${event.branch ?? 'none'}, not ${branch}`;
  }
  if (title !== undefined && !event.title.toLowerCase().includes(title.toLowerCase())) {
    return `title does not contain ${title}`;
  }
  return null;
}

/** GitHub logins and label names are compared without regard to case. */
function sameIgnoringCase(actual: string | null, expected: string): boolean {
  return actual !== null && actual.toLowerCase() === expected.toLowerCase();
}
