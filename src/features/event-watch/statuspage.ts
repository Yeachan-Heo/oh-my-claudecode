import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import type { WatchEmit } from './git.js';

/** Public status page of GitHub, Statuspage API v2. No token is needed. */
export const GITHUB_STATUS_URL = 'https://www.githubstatus.com/api/v2/components.json';
export const GITHUB_STATUS_POLL_MS = 5 * 60_000;
const FETCH_TIMEOUT_MS = 10_000;
/** A status saved for a successor is used only while it is at most this old. */
const HANDOFF_MAX_AGE_MS = 10 * 60_000;
const ACTIONS_COMPONENT_NAMES: ReadonlySet<string> = new Set(['GitHub Actions', 'Actions']);

export interface StatusState {
  /** Last observed status of the Actions component; null before the first read. */
  status: string | null;
}

/** The state of the observer that last read the status page in this process; saveStatusHandoff writes it. */
let observed: StatusState | null = null;

/** What a handed-off observer saves for its successor. */
interface StatusHandoff {
  savedAt: number;
  status: string;
}

function statusHandoffFile(): string {
  return getGlobalOmcStatePath('event-watch', 'status-handoff.json');
}

/** Removes the status saved for a successor. A handoff that failed or was stopped leaves none for a later successor. */
export function discardStatusHandoff(): void {
  rmSync(statusHandoffFile(), { force: true });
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
 * Saves the Actions status of this process for a successor. Nothing is saved before the first read, so the successor's
 * first read is a baseline, as it would be without a handoff.
 */
export function saveStatusHandoff(): void {
  if (observed === null || observed.status === null) return;
  const handoff: StatusHandoff = { savedAt: Date.now(), status: observed.status };
  mkdirSync(dirname(statusHandoffFile()), { recursive: true });
  atomicWriteJsonSync(statusHandoffFile(), handoff);
}

function readStatusHandoff(file: string): StatusHandoff | null {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<StatusHandoff>;
    return typeof parsed.savedAt === 'number' && typeof parsed.status === 'string'
      ? { savedAt: parsed.savedAt, status: parsed.status }
      : null;
  } catch {
    return null;
  }
}

/**
 * Takes the status a predecessor saved and removes the file. A status that is too old, or unreadable, leaves the observer
 * at its baseline read.
 */
function takeStatusHandoff(state: StatusState, nowMs: number): void {
  const file = statusHandoffFile();
  if (!existsSync(file)) return;
  const saved = readStatusHandoff(file);
  rmSync(file, { force: true });
  if (saved === null) return;
  const age = nowMs - saved.savedAt;
  if (age < 0 || age > HANDOFF_MAX_AGE_MS) return;
  state.status = saved.status;
}

/**
 * One read of the status page. The first read is a baseline, unless a predecessor saved the status; a later change of
 * the Actions status is reported as github-status.
 */
export async function observeGithubStatus(state: StatusState, emit: WatchEmit, fetchFn: typeof fetch = fetch): Promise<void> {
  observed = state;
  const current = await readActionsStatus(fetchFn);
  if (state.status === null) takeStatusHandoff(state, Date.now());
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
