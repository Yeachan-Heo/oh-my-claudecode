import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { withFileLock, lockPathFor } from '../../lib/file-lock.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';
import { renderLedgerCell } from '../verification-ledger/ledger.js';

export const DECISION_TRAIL_HEADER = 'ts\ttask\tdecision\trejected\tevidence';

export type DecisionTrailIdentity = {
  readonly taskSlug: string;
  readonly runId: string;
} & (
  | { readonly event: 'run-start' | 'decision' | 'run-end'; readonly supersedes?: never }
  | { readonly event: 'correction'; readonly supersedes: number }
);

export type DecisionTrailEntry = DecisionTrailIdentity & {
  readonly ts?: string;
  /** Include the chosen action, its reason, and its result or current state. */
  readonly decision: string;
  /** Alternatives and why they lost, or an explicit "None considered". */
  readonly rejected: string;
  /** A command, observation, or resolving evidence pointer supplied by the caller. */
  readonly evidence: string;
};

export interface DecisionTrailRow {
  /** Physical line number, starting at 2 after the header; stable for corrections. */
  readonly line: number;
  readonly ts: string;
  /** JSON identity tag for new rows; the original task cell for legacy rows. */
  readonly task: string;
  readonly decision: string;
  readonly rejected: string;
  readonly evidence: string;
  /** Absent only for inherited, untagged five-column rows. */
  readonly identity?: DecisionTrailIdentity;
}

function validateTaskSlug(taskSlug: string): void {
  if (typeof taskSlug !== 'string' || taskSlug.length > 128 || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(taskSlug)) {
    throw new TypeError('decision trail taskSlug must be lowercase kebab-case, at most 128 characters');
  }
}

/** Share the task log and lock with show-me-your-work and recall. */
export function defaultDecisionTrailPath(
  taskSlug: string,
  worktreeRoot?: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  validateTaskSlug(taskSlug);
  return join(getOmcRoot(worktreeRoot, env), 'state', `decision-trail-${taskSlug}.tsv`);
}

function parseIdentity(value: unknown): DecisionTrailIdentity {
  if (value === null || typeof value !== 'object') {
    throw new TypeError('decision trail identity must be an object');
  }
  const tag = value as Record<string, unknown>;
  validateTaskSlug(tag.taskSlug as string);
  if (typeof tag.runId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(tag.runId)) {
    throw new TypeError('decision trail runId must be a 1-128 character identifier without whitespace or controls');
  }
  const common = { taskSlug: tag.taskSlug as string, runId: tag.runId };
  switch (tag.event) {
    case 'run-start':
    case 'decision':
    case 'run-end':
      if (tag.supersedes !== undefined) {
        throw new TypeError('only a correction can supersede a decision trail row');
      }
      return { ...common, event: tag.event };
    case 'correction':
      if (typeof tag.supersedes !== 'number' || !Number.isSafeInteger(tag.supersedes) || tag.supersedes < 2) {
        throw new TypeError('a correction requires the earlier row line number in supersedes');
      }
      return { ...common, event: tag.event, supersedes: tag.supersedes };
    default:
      throw new TypeError('decision trail event must be run-start, decision, correction, or run-end');
  }
}

function readExistingText(trailPath: string): string {
  try {
    return readFileSync(trailPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

function checkCorrection(identity: DecisionTrailIdentity, rows: readonly DecisionTrailRow[]): void {
  if (identity.event !== 'correction') return;
  const target = rows[identity.supersedes - 2];
  if (!target || (target.identity && target.identity.taskSlug !== identity.taskSlug)) {
    throw new TypeError('a correction must supersede an existing row of the same task');
  }
}

/** Native rows carry `{taskSlug, runId, event}`; any other task cell is a legacy label. */
function identityOf(task: string): DecisionTrailIdentity | undefined {
  if (!task.startsWith('{')) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(task);
  } catch {
    return undefined;
  }
  const tag = value !== null && typeof value === 'object' ? value as Record<string, unknown> : {};
  if (typeof tag.taskSlug !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(tag.taskSlug)
    || typeof tag.runId !== 'string' || typeof tag.event !== 'string') return undefined;
  return parseIdentity(value);
}

function parseTrail(text: string): DecisionTrailRow[] {
  if (!text) return [];
  if (!text.endsWith('\n')) {
    throw new Error('decision trail has an unterminated crash tail; preserve it and resolve it before appending');
  }
  const lines = text.slice(0, -1).split('\n').map(line => line.endsWith('\r') ? line.slice(0, -1) : line);
  if (lines[0] !== DECISION_TRAIL_HEADER) {
    throw new Error('decision trail header conflicts with ts/task/decision/rejected/evidence');
  }
  const rows: DecisionTrailRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    const cells = lines[i].split('\t');
    if (lines[i] === DECISION_TRAIL_HEADER || cells.length !== 5 || cells.some(cell => !cell.trim() || cell.includes('\r'))) {
      throw new Error(`decision trail has a malformed row at line ${i + 1}`);
    }
    const [ts, task, decision, rejected, evidence] = cells;
    const identity = identityOf(task);
    if (identity) checkCorrection(identity, rows);
    rows.push({ line: i + 1, ts, task, decision, rejected, evidence, ...(identity ? { identity } : {}) });
  }
  return rows;
}

const LOCK_OPTIONS = { timeoutMs: 30_000, retryDelayMs: 25, staleLockMs: 30_000 };

/** Append caller-supplied notes, not authenticated verification or permission grants. */
export async function appendDecisionTrail(trailPath: string, entry: DecisionTrailEntry): Promise<DecisionTrailRow> {
  const identity = parseIdentity(entry);
  const ts = entry.ts ?? new Date().toISOString();
  if (typeof ts !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(ts)
    || !Number.isFinite(Date.parse(ts)) || new Date(ts).toISOString().slice(0, 19) !== ts.slice(0, 19)) {
    throw new TypeError('decision trail ts must be a UTC ISO timestamp');
  }
  for (const field of ['decision', 'rejected', 'evidence'] as const) {
    if (typeof entry[field] !== 'string' || !entry[field].trim()) {
      throw new TypeError(`decision trail entries require non-empty ${field}`);
    }
  }
  const [timestamp, task, decision, rejected, evidence] = [
    ts, JSON.stringify(identity), entry.decision, entry.rejected, entry.evidence,
  ].map(renderLedgerCell);
  return withFileLock(lockPathFor(trailPath), () => {
    const text = readExistingText(trailPath);
    // ponytail: validate the full trail on append; index only if task logs outgrow memory.
    const rows = parseTrail(text);
    checkCorrection(identity, rows);
    const row: DecisionTrailRow = { line: rows.length + 2, ts: timestamp, task, decision, rejected, evidence, identity };
    const header = text ? '' : `${DECISION_TRAIL_HEADER}\n`;
    appendFileSync(trailPath, `${header}${[timestamp, task, decision, rejected, evidence].join('\t')}\n`, { encoding: 'utf8', mode: 0o600 });
    return row;
  }, LOCK_OPTIONS);
}

/** Read a consistent snapshot; malformed history is reported, never silently skipped. */
export async function readDecisionTrail(trailPath: string): Promise<DecisionTrailRow[]> {
  return withFileLock(lockPathFor(trailPath), () => parseTrail(readExistingText(trailPath)), LOCK_OPTIONS);
}
