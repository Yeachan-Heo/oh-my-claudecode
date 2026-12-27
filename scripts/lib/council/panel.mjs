// Panel settings of the council runner: goals, depths, personas and the call preflight. Pure functions only; the runner
// and the CLI both read these tables. Veto roles can block a chair synthesis in the ratification phase. The persona and
// goal texts are written for this repository.

export const GOALS = {
  advice: 'Give your independent answer to the task.',
  decision: 'Recommend one option, name its main risk and say what would change your mind.',
  plan: 'Propose an ordered plan with the first step to take and how to check it.',
  review: 'Review the evidence for defects, missing cases and unsupported claims.',
};

export const DEPTHS = ['quick', 'standard', 'deep'];

export const MEMBER_COUNTS = [3, 5, 7];

export const PERSONAS = {
  advisor: 'Give the strongest independent answer you can support.',
  verifier: 'Check each claim against the evidence. Veto when a claim is unsupported.',
  'red-team': 'Attack the plan. Name the failure that the panel has not named.',
  security: 'Look for security flaws, unsafe defaults and leaked secrets. Veto on a concrete flaw.',
  legal: 'Look for licence, contract and compliance problems. Veto on a concrete problem.',
  finance: 'Look for cost and resource problems. Veto on a concrete problem.',
  medical: 'Look for health and safety risks. Veto on a concrete risk.',
};

export const VETO_ROLES = new Set(['verifier', 'red-team', 'security', 'legal', 'finance', 'medical']);

const SEAT_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

// Quick needs one answer besides the chair; standard and deep need two.
export function quorumFor(depth) {
  return depth === 'quick' ? 1 : 2;
}

// Plans the seats and counts the provider calls of a panel run before any call is made.
// issues lists the settings that cannot run at all; exceeded means the planned call count is above maxCalls. Chair
// fallbacks are not planned, so a run can make up to chairFallbackMax calls more.
export function planPanel({ goal, depth, members, personas, providers, maxCalls, researchFirst }) {
  const issues = [];
  if (!Object.hasOwn(GOALS, goal)) issues.push(`unknown goal: ${goal}. Expected: ${Object.keys(GOALS).join(', ')}.`);
  if (!DEPTHS.includes(depth)) issues.push(`unknown depth: ${depth}. Expected: ${DEPTHS.join(', ')}.`);
  if (!MEMBER_COUNTS.includes(members)) issues.push(`--members must be one of ${MEMBER_COUNTS.join(', ')}.`);
  const unknown = personas.filter((persona) => !Object.hasOwn(PERSONAS, persona));
  if (unknown.length > 0) issues.push(`unknown persona: ${unknown.join(', ')}. Expected: ${Object.keys(PERSONAS).join(', ')}.`);
  if (personas.length > members) issues.push('more --persona values than members.');
  if (providers.length === 0) issues.push('no provider for the panel.');

  const seats = providers.length === 0
    ? []
    : Array.from({ length: members }, (_, index) => ({
      seat: SEAT_LETTERS[index],
      provider: providers[index % providers.length],
      persona: personas[index] ?? 'advisor',
    }));
  const ratify = seats.filter((seat) => VETO_ROLES.has(seat.persona)).length;
  const calls = {
    research: researchFirst ? 1 : 0,
    advice: members,
    critique: depth === 'quick' ? 0 : members,
    revision: depth === 'deep' ? members : 0,
    chair: 1,
    ratify,
  };
  const totalCalls = Object.values(calls).reduce((sum, count) => sum + count, 0);
  return {
    goal,
    depth,
    members,
    quorumMin: quorumFor(depth),
    seats,
    calls,
    totalCalls,
    maxCalls,
    exceeded: totalCalls > maxCalls,
    issues,
  };
}
