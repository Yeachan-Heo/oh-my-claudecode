import {
  FLEET_NEEDS_HUMAN_LABEL,
  FLEET_TAKEOVER_LABEL,
  FleetError,
  prKey,
  readFleetState,
  type FleetContext,
  type FleetEntry,
} from './state.js';

/** Run one gh call; a non-zero status is an error carrying gh's own diagnostics. */
export function run(ctx: FleetContext, args: string[]): string {
  const result = ctx.gh(args);
  if (result.status !== 0) {
    throw new FleetError(`gh ${args.slice(0, 2).join(' ')} failed:\n${result.stderr.trim().slice(0, 400)}`);
  }
  return result.stdout;
}

export function parseJson<T>(text: string, what: string): T {
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new FleetError(`cannot parse gh output for ${what}`);
  }
}

/**
 * Creates the two fleet labels. Each label is created directly rather than looked up first: a label list is capped and
 * can miss a label that exists, so "already exists" is the answer that means the label is in place.
 */
export function ensureFleetLabels(ctx: FleetContext, repo: string): void {
  for (const label of [FLEET_TAKEOVER_LABEL, FLEET_NEEDS_HUMAN_LABEL]) {
    const result = ctx.gh(['label', 'create', label, '--repo', repo, '--color', '7c7c7c']);
    if (result.status !== 0 && !/already exists/i.test(result.stderr)) {
      throw new FleetError(`gh label create failed:\n${result.stderr.trim().slice(0, 400)}`);
    }
  }
}

export function assertFleetEnabled(ctx: FleetContext): void {
  if (!ctx.enabled) throw new FleetError('the PR fleet is off; set OMC_FLEET=1 to use it');
}

export function editLabel(
  ctx: FleetContext,
  repo: string,
  pr: number,
  flag: '--add-label' | '--remove-label',
  label: string,
): void {
  run(ctx, ['pr', 'edit', String(pr), '--repo', repo, flag, label]);
}

export function removeLabelToleratingMissing(ctx: FleetContext, repo: string, pr: number, label: string): void {
  const removed = ctx.gh(['pr', 'edit', String(pr), '--repo', repo, '--remove-label', label]);
  if (removed.status !== 0 && !/404|not found/i.test(removed.stderr)) {
    throw new FleetError(`gh pr edit failed:\n${removed.stderr.trim().slice(0, 400)}`);
  }
}

export type FleetPrState = 'working' | 'conflicting' | 'ci-red' | 'idle' | 'needs-human';

export interface FleetListRow {
  repo: string;
  pr: number;
  title: string;
  state: FleetPrState;
}

export interface GhFleetPr {
  number: number;
  title: string;
  labels: Array<{ name: string }>;
  mergeable?: string;
  mergeStateStatus?: string;
  statusCheckRollup?: Array<{ conclusion?: string; state?: string }>;
}

interface TakeoverPrNode {
  number: number;
  title?: string;
  mergeable?: string;
  mergeStateStatus?: string;
  labels?: { nodes?: Array<{ name?: string }> } | null;
  commits?: {
    nodes?: Array<{
      commit?: {
        statusCheckRollup?: {
          state?: string | null;
          contexts?: { nodes?: Array<{ conclusion?: string | null; state?: string | null }> } | null;
        } | null;
      } | null;
    } | null> | null;
  } | null;
}

interface TakeoverPrsResponse {
  data?: {
    repository?: {
      pullRequests?: {
        pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
        nodes?: TakeoverPrNode[];
      };
    };
  };
  errors?: Array<{ message?: string }>;
}

function takeoverPrsQuery(includeListFields: boolean): string {
  const fields = includeListFields
    ? `
        number
        title
        mergeable
        mergeStateStatus
        labels(first: 100) { nodes { name } }
        commits(last: 1) {
          nodes {
            commit {
              statusCheckRollup {
                state
                contexts(first: 100) { nodes { ... on CheckRun { conclusion } ... on StatusContext { state } } }
              }
            }
          }
        }`
    : `
        number
        labels(first: 100) { nodes { name } }`;
  return `query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(first: 100, after: $after, states: OPEN, labels: ["${FLEET_TAKEOVER_LABEL}"], orderBy: { field: CREATED_AT, direction: DESC }) {
      pageInfo { hasNextPage endCursor }
      nodes {${fields}
      }
    }
  }
}`;
}

const LIST_TAKEOVER_PRS_QUERY = takeoverPrsQuery(true);
const SWEEP_TAKEOVER_PRS_QUERY = takeoverPrsQuery(false);

function splitRepo(repo: string): { owner: string; name: string } {
  const parts = repo.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new FleetError(`repo must be owner/name, got "${repo}"`);
  }
  return { owner: parts[0], name: parts[1] };
}

function toFleetPr(node: TakeoverPrNode): GhFleetPr {
  const rollup = node.commits?.nodes?.[0]?.commit?.statusCheckRollup;
  const checks = (rollup?.contexts?.nodes ?? []).flatMap((check) => {
    const result: { conclusion?: string; state?: string } = {};
    if (check.conclusion) result.conclusion = check.conclusion;
    if (check.state) result.state = check.state;
    return [result];
  });
  // The contexts connection above is capped at 100; the aggregate rollup state still covers the rest of a large matrix.
  if (rollup?.state) checks.push({ state: rollup.state });
  return {
    number: node.number,
    title: node.title ?? '',
    labels: (node.labels?.nodes ?? []).flatMap((label) => (label.name ? [{ name: label.name }] : [])),
    mergeable: node.mergeable,
    mergeStateStatus: node.mergeStateStatus,
    statusCheckRollup: checks,
  };
}

/** All open PRs carrying omc:takeover, following GitHub's cursor pagination past any single-page cap. */
export function fetchTakeoverPrs(ctx: FleetContext, repo: string, includeListFields: boolean): GhFleetPr[] {
  const { owner, name } = splitRepo(repo);
  const query = includeListFields ? LIST_TAKEOVER_PRS_QUERY : SWEEP_TAKEOVER_PRS_QUERY;
  const prs: GhFleetPr[] = [];
  const seenCursors = new Set<string>();
  let after: string | undefined;
  for (;;) {
    const args = ['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`];
    if (after) args.push('-f', `after=${after}`);
    const response = parseJson<TakeoverPrsResponse>(run(ctx, args), `pr list ${repo}`);
    if (response.errors?.length) {
      throw new FleetError(`gh api graphql failed for pr list ${repo}: ${response.errors[0]?.message ?? 'unknown error'}`);
    }
    const connection = response.data?.repository?.pullRequests;
    if (!connection) throw new FleetError(`cannot parse gh output for pr list ${repo}`);
    for (const node of connection.nodes ?? []) {
      if (typeof node.number === 'number') prs.push(toFleetPr(node));
    }
    if (!connection.pageInfo?.hasNextPage) break;
    const next = connection.pageInfo.endCursor;
    if (!next || seenCursors.has(next)) {
      throw new FleetError(`pr list ${repo} pagination made no progress`);
    }
    seenCursors.add(next);
    after = next;
  }
  return prs;
}

const FAILED_CHECK_CONCLUSIONS: ReadonlySet<string> = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'STARTUP_FAILURE', 'ACTION_REQUIRED']);
const FAILED_CHECK_STATES: ReadonlySet<string> = new Set(['FAILURE', 'ERROR']);

/**
 * One state per PR, first match wins: needs-human (escalated), conflicting
 * (CONFLICTING or DIRTY), ci-red (a failed check), idle (no record, or the last
 * round was a wait), working (otherwise).
 */
function classifyFleetPr(pr: GhFleetPr, entry: FleetEntry | undefined): FleetPrState {
  if (pr.labels.some((label) => label.name === FLEET_NEEDS_HUMAN_LABEL)) return 'needs-human';
  if (pr.mergeable === 'CONFLICTING' || pr.mergeStateStatus === 'DIRTY') return 'conflicting';
  const red = (pr.statusCheckRollup ?? []).some(
    (check) => FAILED_CHECK_CONCLUSIONS.has(check.conclusion ?? '') || FAILED_CHECK_STATES.has(check.state ?? ''),
  );
  if (red) return 'ci-red';
  if (!entry || entry.lastVerdict === 'waiting') return 'idle';
  return 'working';
}

/** Repository for a command without --repo: the one gh resolves in the working directory. */
export function resolveFleetRepo(ctx: FleetContext, repo?: string): string {
  if (repo) return repo;
  const view = parseJson<{ nameWithOwner?: string }>(run(ctx, ['repo', 'view', '--json', 'nameWithOwner']), 'repo view');
  if (!view.nameWithOwner) throw new FleetError('cannot resolve the current repository; pass --repo');
  return view.nameWithOwner;
}

/** Every open PR that carries omc:takeover, with its state. */
export function listFleetPrs(ctx: FleetContext, repo: string): FleetListRow[] {
  const state = readFleetState(ctx.stateDir);
  const prs = fetchTakeoverPrs(ctx, repo, true);
  return prs.map((pr) => ({
    repo,
    pr: pr.number,
    title: pr.title,
    state: classifyFleetPr(pr, state.prs[prKey(repo, pr.number)]),
  }));
}

export function hasFleetLabels(labels: Array<{ name: string }>): boolean {
  const names = new Set(labels.map((label) => label.name));
  return names.has(FLEET_TAKEOVER_LABEL) && names.has(FLEET_NEEDS_HUMAN_LABEL);
}
