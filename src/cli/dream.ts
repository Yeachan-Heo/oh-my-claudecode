/**
 * `omc dream` - the dreaming lane (opt-in: OMC_DREAM=1). It reads git history and the .omc state and proposes what to
 * look at next. Proposals are advisory: the dry run writes nothing, and nothing runs because a proposal exists.
 * The classifications and the advisory run record follow dreaming-exploration-lane.md from loopx (Apache-2.0).
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { getOmcRoot } from '../lib/worktree-paths.js';
import { replanStateAnchor } from '../features/replan-hints/config.js';
import { ultragoalLedgerPath } from '../ultragoal/artifacts.js';
import {
  WISH_EVIDENCE_MAX,
  WISH_TEXT_MAX,
  captureWish,
  listWishes,
  openWishes,
  setWishStatus,
} from '../../scripts/lib/wishlist.mjs';

export interface DreamOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  now?: Date;
}

export interface DreamCommandResult {
  code: number;
  stdout: string;
}

export const DREAM_CLASSIFICATIONS = [
  'dreaming_exploration_proposal',
  'dreaming_memory_consolidation',
  'dreaming_refactor_warning',
  'dreaming_archive_suggestion',
] as const;

export type DreamClassification = (typeof DREAM_CLASSIFICATIONS)[number];

export interface DreamProposal {
  id: string;
  classification: DreamClassification;
  text: string;
  evidence: string;
}

export interface DreamPreview {
  schema_version: 'dream_run_record_preview_v0';
  advisory: true;
  execution_allowed: false;
  delivery_spend_allowed: false;
  limit: number;
  proposals: DreamProposal[];
}

const OFF_NOTICE = 'omc dream is off: set OMC_DREAM=1 to run the dreaming lane';
const WISHLIST_OFF_NOTICE = 'omc dream submit, promote, reject and defer keep proposals in the wish list: set OMC_WISHLIST=1';
const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LIMIT = 20;
/** A file counts as a refactor warning when it changed in at least this many of the commits read. */
const REFACTOR_MIN_COMMITS = 3;
/** A blocker text is consolidated when at least this many blocker rows carry it (see BLOCKER_EVENTS). */
const BLOCKER_EVENTS = new Set(['goal_blocked', 'goal_user_blocked', 'goal_review_blocked']);
const BLOCKER_MIN_ROWS = 2;
const PLAN_MAX_AGE_DAYS = 30;
/** Wishes made from proposals start with this prefix; they are not proposals again. */
const DREAM_WISH_PREFIX = 'dream:';
const PROPOSAL_ID_PATTERN = /^[0-9a-f]{12}$/;

export type DreamDecision = 'submit' | 'promote' | 'reject' | 'defer';

/** The switch reads: typed environment parameters are how the env inventory sees these reads. */
function dreamEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.OMC_DREAM === '1';
}

function wishListEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.OMC_WISHLIST === '1';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/** Collapses whitespace and cuts the text to `max` characters, ending with `...` when it is longer. */
function clip(text: string, max: number): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  const characters = [...compact];
  return characters.length <= max ? compact : `${characters.slice(0, max - 3).join('')}...`;
}

function proposal(classification: DreamClassification, subject: string, text: string, evidence: string): DreamProposal {
  return {
    id: createHash('sha256').update(`${classification}\n${subject}`).digest('hex').slice(0, 12),
    classification,
    text: clip(text, WISH_TEXT_MAX),
    evidence: clip(evidence, WISH_EVIDENCE_MAX),
  };
}

function statOrNull(path: string): Stats | null {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

/** The files of the last `limit` commits, with the number of those commits each one changed in. */
function recentCommitFiles(cwd: string, limit: number): { commits: number; files: Map<string, number> } {
  const files = new Map<string, number>();
  let raw: string;
  try {
    raw = execFileSync('git', ['log', `-n${limit}`, '--name-only', '--format=%x01'], {
      cwd,
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
  } catch {
    return { commits: 0, files };
  }
  // Each commit starts with the \u0001 marker that --format prints; the lines after it are its changed files.
  const commits = raw.split('\u0001').slice(1);
  for (const commit of commits) {
    const changed = new Set(commit.split('\n').map((line) => line.trim()).filter((line) => line !== ''));
    for (const file of changed) files.set(file, (files.get(file) ?? 0) + 1);
  }
  return { commits: commits.length, files };
}

/** The legacy ultragoal ledger and the ledger of every plan under ultragoal/plans. */
function ultragoalLedgerPaths(cwd: string): string[] {
  // The state root of the repo, the one the hook reads, also when dream runs from a subdirectory.
  const root = replanStateAnchor(cwd);
  const paths = [ultragoalLedgerPath(root)];
  const plansDir = join(getOmcRoot(root), 'ultragoal', 'plans');
  if (existsSync(plansDir)) {
    for (const name of readdirSync(plansDir).sort()) {
      if (/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name)) paths.push(ultragoalLedgerPath(root, name));
    }
  }
  return paths;
}

/** Blocker texts of the ultragoal ledgers, with how many blocker rows carry each one. */
function blockerCounts(cwd: string): Map<string, number> {
  const counts = new Map<string, number>();
  const lines = ultragoalLedgerPaths(cwd)
    .filter((path) => existsSync(path))
    .flatMap((path) => readFileSync(path, 'utf8').split('\n'));
  for (const line of lines) {
    if (line.trim() === '') continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(row) || typeof row.event !== 'string' || !BLOCKER_EVENTS.has(row.event)) continue;
    const evidence = row.evidence;
    if (typeof evidence !== 'string') continue;
    const key = evidence.replace(/\s+/g, ' ').trim();
    if (key !== '') counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/** The proposals of the dry run. Reads git history and .omc only; it never creates or changes a file. */
export function collectDreamProposals(options: { cwd: string; limit: number; now: Date }): DreamProposal[] {
  const omcRoot = getOmcRoot(replanStateAnchor(options.cwd));
  const proposals: DreamProposal[] = [];

  const { commits, files } = recentCommitFiles(options.cwd, options.limit);
  for (const file of [...files.keys()].sort()) {
    const changed = files.get(file) ?? 0;
    if (changed < REFACTOR_MIN_COMMITS) continue;
    proposals.push(
      proposal(
        'dreaming_refactor_warning',
        file,
        `${file} changed in ${changed} of the last ${commits} commits: repeated fixes here may need one refactor instead of more patches.`,
        `git log -n${options.limit}: ${file}`,
      ),
    );
  }

  for (const [blocker, rows] of [...blockerCounts(options.cwd)].sort(([a], [b]) => a.localeCompare(b))) {
    if (rows < BLOCKER_MIN_ROWS) continue;
    proposals.push(
      proposal(
        'dreaming_memory_consolidation',
        blocker,
        `The same blocker was recorded ${rows} times in the ultragoal ledger: ${blocker}`,
        `ultragoal ledgers: ${rows} blocker rows`,
      ),
    );
  }

  const plansDir = join(omcRoot, 'plans');
  if (existsSync(plansDir)) {
    const cutoff = options.now.getTime() - PLAN_MAX_AGE_DAYS * DAY_MS;
    for (const name of readdirSync(plansDir).sort()) {
      if (!name.endsWith('.md')) continue;
      const stats = statOrNull(join(plansDir, name));
      if (!stats?.isFile() || stats.mtimeMs >= cutoff) continue;
      proposals.push(
        proposal(
          'dreaming_archive_suggestion',
          name,
          `Plan ${name} has not changed for more than ${PLAN_MAX_AGE_DAYS} days: archive it or bring it up to date.`,
          `.omc/plans/${name}`,
        ),
      );
    }
  }

  for (const wish of openWishes(omcRoot)) {
    if (wish.wish_key.startsWith(DREAM_WISH_PREFIX)) continue;
    proposals.push(
      proposal('dreaming_exploration_proposal', wish.wish_key, `Open wish ${wish.wish_key}: ${wish.text}`, wish.evidence),
    );
  }

  return proposals;
}

export interface DreamDecisionOptions extends DreamOptions {
  limit?: number;
}

/**
 * `omc dream submit|promote|reject|defer <id>`. A proposal is kept as an idea wish under `dream:<id>`; promote, reject and
 * defer only change that wish. Nothing here runs the proposal: promote prints its text for the user.
 */
export function dreamDecisionCommand(
  action: DreamDecision,
  id: string,
  options: DreamDecisionOptions = {},
): DreamCommandResult {
  const env = options.env ?? process.env;
  if (!dreamEnabled(env)) return { code: 1, stdout: OFF_NOTICE };
  if (!wishListEnabled(env)) return { code: 1, stdout: WISHLIST_OFF_NOTICE };
  if (!PROPOSAL_ID_PATTERN.test(id)) return { code: 1, stdout: `No proposal named ${id}.` };

  const cwd = options.cwd ?? process.cwd();
  const omcRoot = getOmcRoot(replanStateAnchor(cwd));
  const wishKey = `${DREAM_WISH_PREFIX}${id}`;

  if (action === 'submit') {
    const found = collectDreamProposals({ cwd, limit: options.limit ?? DEFAULT_LIMIT, now: options.now ?? new Date() }).find(
      (item) => item.id === id,
    );
    if (!found) return { code: 1, stdout: `No proposal named ${id} in this dry run; run omc dream dry-run first.` };
    // Before the capture: captureWish appends an updated record even for a wish that is done or dropped.
    const previous = listWishes(omcRoot).find((record) => record.wish_key === wishKey);
    if (previous && previous.status !== 'open') {
      return { code: 1, stdout: `${id} is ${previous.status}; the wish list keeps it and nothing changed.` };
    }
    const result = captureWish(omcRoot, { wish_key: wishKey, kind: 'idea', text: found.text, evidence: found.evidence });
    switch (result.status) {
      case 'accepted':
        return { code: 0, stdout: `Submitted ${id}: open in omc wish list.` };
      case 'duplicate':
        return { code: 0, stdout: `Updated ${id}: it is already open in omc wish list.` };
      case 'wish_limit_turn':
        return { code: 1, stdout: `Another wish was recorded in this turn; submit ${id} in a later turn.` };
      case 'wish_list_full':
        return { code: 1, stdout: 'The wish list is full; drop or finish an open wish before submitting more.' };
    }
  }

  const wish = listWishes(omcRoot).find((record) => record.wish_key === wishKey);
  if (!wish) return { code: 1, stdout: `${id} was not submitted; run omc dream submit ${id} first.` };
  if (wish.status !== 'open') return { code: 1, stdout: `${id} is ${wish.status}; nothing changed.` };

  if (action === 'defer') return { code: 0, stdout: `Deferred ${id}: it stays open in omc wish list.` };
  if (action === 'reject') {
    setWishStatus(omcRoot, wishKey, 'dropped');
    return { code: 0, stdout: `Rejected ${id}.` };
  }
  setWishStatus(omcRoot, wishKey, 'done');
  return { code: 0, stdout: `Promoted ${id}. Nothing was run. For you to act on:\n${wish.text}\n[${wish.evidence}]` };
}

const LOOP_TEMPLATE = [
  'Dreaming check. Run it only when the task list is empty; if the task list has open items, stop here.',
  '',
  '1. Run `omc dream dry-run --limit 20 --json` and read the proposals.',
  '2. Print one line per proposal: its id, its classification and its text.',
  '3. Change nothing. The proposals are advisory; the user decides which of them to keep.',
  '',
].join('\n');

/** `omc dream loop-template`: the body of .claude/loop.md, which runs the dry run and nothing else. */
export function dreamLoopTemplateCommand(options: DreamOptions = {}): DreamCommandResult {
  const env = options.env ?? process.env;
  if (!dreamEnabled(env)) return { code: 1, stdout: OFF_NOTICE };
  return { code: 0, stdout: LOOP_TEMPLATE };
}

/** `omc dream dry-run`: prints the proposals of the last `limit` commits and the .omc state. Writes nothing. */
export function dreamDryRunCommand(args: { json?: boolean; limit?: number }, options: DreamOptions = {}): DreamCommandResult {
  const env = options.env ?? process.env;
  if (!dreamEnabled(env)) return { code: 1, stdout: OFF_NOTICE };

  const limit = args.limit ?? DEFAULT_LIMIT;
  const preview: DreamPreview = {
    schema_version: 'dream_run_record_preview_v0',
    advisory: true,
    execution_allowed: false,
    delivery_spend_allowed: false,
    limit,
    proposals: collectDreamProposals({ cwd: options.cwd ?? process.cwd(), limit, now: options.now ?? new Date() }),
  };
  if (args.json) return { code: 0, stdout: JSON.stringify(preview, null, 2) };

  const header = 'dreaming dry-run (advisory; nothing was written)';
  if (preview.proposals.length === 0) return { code: 0, stdout: `${header}\nno proposals` };
  const lines = preview.proposals.map((item) => `${item.id}  ${item.classification}  ${item.text}  [${item.evidence}]`);
  return { code: 0, stdout: [header, ...lines].join('\n') };
}
