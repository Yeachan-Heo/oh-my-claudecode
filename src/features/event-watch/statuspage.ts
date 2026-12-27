import type { WatchEmit } from './git.js';

/** Public status page of GitHub, Statuspage API v2. No token is needed. */
export const GITHUB_STATUS_URL = 'https://www.githubstatus.com/api/v2/components.json';
export const GITHUB_STATUS_POLL_MS = 5 * 60_000;
const FETCH_TIMEOUT_MS = 10_000;
const ACTIONS_COMPONENT_NAMES: ReadonlySet<string> = new Set(['GitHub Actions', 'Actions']);

export interface StatusState {
  /** Last observed status of the Actions component; null before the first read. */
  status: string | null;
}

export function createStatusState(): StatusState {
  return { status: null };
}

interface StatusComponent {
  name?: unknown;
  status?: unknown;
  updated_at?: unknown;
}

/** The status and update time of the GitHub Actions component now. */
export async function readActionsStatus(fetchFn: typeof fetch = fetch): Promise<{ status: string; updatedAt: string }> {
  const response = await fetchFn(GITHUB_STATUS_URL, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`GitHub status page answered ${response.status}`);
  const body = (await response.json()) as { components?: StatusComponent[] };
  const component = (body.components ?? []).find(
    (item) => typeof item.name === 'string' && ACTIONS_COMPONENT_NAMES.has(item.name),
  );
  if (component === undefined || typeof component.status !== 'string') {
    throw new Error('the GitHub Actions component is missing from the status page');
  }
  return {
    status: component.status,
    updatedAt: typeof component.updated_at === 'string' ? component.updated_at : '',
  };
}

/**
 * One read of the status page. The first read is a baseline; a later change of
 * the Actions status is reported as github-status.
 */
export async function observeGithubStatus(state: StatusState, emit: WatchEmit, fetchFn: typeof fetch = fetch): Promise<void> {
  const current = await readActionsStatus(fetchFn);
  if (state.status === null) {
    state.status = current.status;
    return;
  }
  if (current.status === state.status) return;
  const outcome = await emit({
    event: 'github-status',
    eventId: `gh-status:${current.updatedAt}:${current.status}`,
    projectName: 'githubstatus.com',
    detail: `GitHub Actions: ${current.status}`,
  });
  // An undelivered event (its id is released) keeps the state, so the next read reports the change again.
  // A sent event or a duplicate moves the state on. A throw keeps the state too.
  if (outcome !== 'undelivered') state.status = current.status;
}
