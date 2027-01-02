// src/team/merge-tip-refs.ts
//
// Private refs that keep recorded merged worker tips reachable from Git GC.
// They live under refs/omc/team-merge/<workspace-hash>/<team>/<sha>, outside
// refs/heads and refs/tags, so branches, tags, and normal pushes do not include
// them. The workspace hash is the canonical team state-root identity, so
// same-name teams in linked worktrees keep separate records even though Git
// refs are shared between worktrees.
//
// Before a merge lands on the leader, the same ref records the merge commit:
// the ref name still names the worker tip while its target is the merge commit.
// After the leader contains the merge it is settled to point at the worker tip.
// A pending ref whose merge never reached the leader is removed on settlement.
//
// <team>/withdrawn/<sha> records a commit that the leader had withdrawn and that a merge brought back into its history
// without its change, because the merged worker had reverted it.
//
// <team>/held/<worker> records that a worker is held for withdrawn work. Its history can stop showing that after a rebase.
//
// <team>/dropped/<sha> records a leader commit whose work the leader dropped and that a worker was held for carrying,
// so the hold survives the leader reflog expiring.
//
// <team>/carried/<worker branch>/<sha> records that this branch had the dropped commit, so the hold survives the worker reflog expiring.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { JOINED_HISTORY } from './undone-change.js';
import { sanitizeName } from './team-name.js';
import { teamWorkspaceHash } from './state-paths.js';

const MERGED_TIP_REF_PREFIX = 'refs/omc/team-merge/';
const MERGED_TIP_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function gitOutput(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf-8',
    stdio: 'pipe',
    windowsHide: true,
  }).trim();
}

function gitFailureDetail(error: unknown): string {
  const stderr = String((error as { stderr?: unknown }).stderr ?? '').trim();
  return stderr || (error instanceof Error ? error.message : String(error));
}

function isMissingWorkspace(error: unknown): boolean {
  const code = (error as { code?: unknown }).code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return true;
  return /not a git repository/i.test(gitFailureDetail(error));
}

/** Private ref prefix scoped by the canonical team workspace so linked worktrees keep separate records. */
export function workspaceTeamRefPrefix(cwd: string, teamName: string, namespace: string): string {
  return `${namespace}${teamWorkspaceHash(cwd, teamName)}/${sanitizeName(teamName)}/`;
}

function mergedTipRefPrefix(cwd: string, teamName: string): string {
  return workspaceTeamRefPrefix(cwd, teamName, MERGED_TIP_REF_PREFIX);
}

export function mergedTipRef(cwd: string, teamName: string, sha: string): string {
  return `${mergedTipRefPrefix(cwd, teamName)}${sha}`;
}

function isAncestor(cwd: string, ancestor: string, descendant: string): boolean {
  try {
    gitOutput(cwd, 'merge-base', '--is-ancestor', '--', ancestor, descendant);
    return true;
  } catch (err) {
    if ((err as { status?: number }).status === 1) return false;
    throw err;
  }
}

/** True when the leader branch's reflog records a head at `commit`. */
function leaderReflogContains(cwd: string, leaderBranch: string, commit: string): boolean {
  const branch = leaderBranch.replace(/^refs\/heads\//, '');
  // An expired or never-written reflog prints nothing and exits 0; a real Git
  // failure throws so the caller fails closed instead of treating it as no record.
  const entries = gitOutput(cwd, 'reflog', 'show', '--format=%H', `refs/heads/${branch}`);
  return entries.split('\n').some((line) => line.trim() === commit);
}

/** True when Git evidence shows a pending merge reached the leader branch. */
export function pendingMergeLanded(
  cwd: string,
  leaderBranch: string,
  leaderSha: string,
  tip: string,
  target: string,
): boolean {
  return isAncestor(cwd, tip, leaderSha)
    || isAncestor(cwd, target, leaderSha)
    || leaderReflogContains(cwd, leaderBranch, target);
}

function leaderBranchSha(cwd: string, leaderBranch: string): string {
  const branch = leaderBranch.replace(/^refs\/heads\//, '');
  return gitOutput(cwd, 'rev-parse', `refs/heads/${branch}`);
}

function updateRefConditional(cwd: string, ref: string, target: string, previous: string): boolean {
  try {
    gitOutput(cwd, 'update-ref', ref, target, previous);
    return true;
  } catch {
    return false;
  }
}

interface TipRef {
  ref: string;
  tip: string;
  target: string;
}

function listTipRefs(cwd: string, teamName: string): TipRef[] {
  const prefix = mergedTipRefPrefix(cwd, teamName);
  const refs: TipRef[] = [];
  for (const line of gitOutput(cwd, 'for-each-ref', '--format=%(refname) %(objectname)', prefix).split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const space = trimmed.lastIndexOf(' ');
    if (space <= 0) continue;
    const ref = trimmed.slice(0, space);
    const target = trimmed.slice(space + 1);
    if (!ref.startsWith(prefix)) continue;
    const tip = ref.slice(prefix.length);
    if (!MERGED_TIP_SHA.test(tip) || !MERGED_TIP_SHA.test(target)) continue;
    refs.push({ ref, tip, target });
  }
  return refs;
}

function withdrawnRefPrefix(cwd: string, teamName: string): string {
  return `${mergedTipRefPrefix(cwd, teamName)}withdrawn/`;
}

/** Withdrawn commits that a merge brought back into the leader's history without their change. Throws when Git cannot list them. */
export function loadWithdrawnCommits(cwd: string, teamName: string): string[] {
  const prefix = withdrawnRefPrefix(cwd, teamName);
  const shas = gitOutput(cwd, 'for-each-ref', '--format=%(refname)', prefix).split('\n')
    .map((ref) => ref.trim().slice(prefix.length)).filter((sha) => MERGED_TIP_SHA.test(sha));
  const missing = missingObjects(cwd, shas);
  return shas.filter((sha) => !missing.has(sha));
}

/** Records withdrawn commits before the merge that contains them can land. Throws when Git refuses, so the merge must not land. */
export function pinWithdrawnCommits(cwd: string, teamName: string, shas: string[]): void {
  const prefix = withdrawnRefPrefix(cwd, teamName);
  execFileSync('git', ['update-ref', '--stdin'], {
    cwd,
    input: shas.map((sha) => `update ${prefix}${sha} ${sha}\n`).join(''),
    encoding: 'utf-8',
    stdio: 'pipe',
    windowsHide: true,
  });
}

function heldWorkerRefPrefix(cwd: string, teamName: string): string {
  return `${mergedTipRefPrefix(cwd, teamName)}held/`;
}

/** Sanitized names of the workers recorded as held for withdrawn work. Throws when Git cannot list them. */
export function loadHeldWorkers(cwd: string, teamName: string): string[] {
  const prefix = heldWorkerRefPrefix(cwd, teamName);
  return gitOutput(cwd, 'for-each-ref', '--format=%(refname)', prefix).split('\n')
    .map((ref) => ref.trim().slice(prefix.length)).filter(Boolean);
}

function droppedLeaderCommitRefPrefix(cwd: string, teamName: string): string {
  return `${mergedTipRefPrefix(cwd, teamName)}dropped/`;
}

/** Leader-dropped commits recorded for held workers. Throws when Git cannot list them. */
export function loadDroppedLeaderCommits(cwd: string, teamName: string): string[] {
  const prefix = droppedLeaderCommitRefPrefix(cwd, teamName);
  const shas = gitOutput(cwd, 'for-each-ref', '--format=%(refname)', prefix).split('\n')
    .map((ref) => ref.trim().slice(prefix.length)).filter((sha) => MERGED_TIP_SHA.test(sha));
  const missing = missingObjects(cwd, shas);
  return shas.filter((sha) => !missing.has(sha));
}

/** Records dropped leader commits for a held worker independently of reflog retention. Throws when Git refuses. */
export function pinDroppedLeaderCommits(cwd: string, teamName: string, shas: string[]): void {
  const unique = Array.from(new Set(shas));
  if (unique.length === 0) return;
  const prefix = droppedLeaderCommitRefPrefix(cwd, teamName);
  execFileSync('git', ['update-ref', '--stdin'], {
    cwd,
    input: unique.map((sha) => `update ${prefix}${sha} ${sha}\n`).join(''),
    encoding: 'utf-8',
    stdio: 'pipe',
    windowsHide: true,
  });
}

function carriedCommitRefPrefix(cwd: string, teamName: string): string {
  return `${mergedTipRefPrefix(cwd, teamName)}carried/`;
}

/** The dropped commits that each held worker branch had. Throws when Git cannot list them. */
export function loadCarriedCommits(cwd: string, teamName: string): Map<string, Set<string>> {
  const prefix = carriedCommitRefPrefix(cwd, teamName);
  const carried = new Map<string, Set<string>>();
  for (const line of gitOutput(cwd, 'for-each-ref', '--format=%(refname)', prefix).split('\n')) {
    const name = line.trim().slice(prefix.length);
    const slash = name.lastIndexOf('/');
    const sha = name.slice(slash + 1);
    if (slash <= 0 || !MERGED_TIP_SHA.test(sha)) continue;
    const branch = name.slice(0, slash);
    carried.set(branch, (carried.get(branch) ?? new Set()).add(sha));
  }
  return carried;
}

/** Records that a held worker branch had these dropped commits. Throws when Git refuses. */
export function pinCarriedCommits(cwd: string, teamName: string, workerBranch: string, shas: string[]): void {
  updateCarriedCommits(cwd, shas.map((sha) => `update ${carriedCommitRefPrefix(cwd, teamName)}${workerBranch}/${sha} ${sha}\n`));
}

/**
 * Removes these commits from the record, and with `isLast` the saved tip too. Best effort: a record that stays can only hold a branch of
 * the same name that adds lines of these commits.
 */
export function unpinCarriedCommits(cwd: string, teamName: string, workerBranch: string, shas: string[], isLast: boolean): void {
  try {
    if (isLast && loadCarryingTip(cwd, teamName, workerBranch)) updateCarriedCommits(cwd, [`delete ${carryingTipRef(cwd, teamName, workerBranch)}\n`]);
    updateCarriedCommits(cwd, shas.map((sha) => `delete ${carriedCommitRefPrefix(cwd, teamName)}${workerBranch}/${sha}\n`));
  } catch {
    // Left in place.
  }
}

function carryingTipRef(cwd: string, teamName: string, workerBranch: string): string {
  return `${mergedTipRefPrefix(cwd, teamName)}carrying/${workerBranch}`;
}

/** The saved tip of a held worker branch, whose history has the dropped commits recorded for it. Throws when Git cannot list it. */
export function loadCarryingTip(cwd: string, teamName: string, workerBranch: string): string | undefined {
  return gitOutput(cwd, 'for-each-ref', '--format=%(objectname)', carryingTipRef(cwd, teamName, workerBranch)).trim() || undefined;
}

/** What a tree did to a file: the lines it took out, the places where it has more lines than before and how many, and its new mode or kind. */
interface FileChange { gone: Set<number>; grown: Array<[start: number, end: number, by: number]>; modes: Set<string> }

/** What each of these trees changed against `from`, by file. */
function changesFrom(cwd: string, from: string, trees: string[]): Map<string, Map<string, FileChange>> {
  const output = execFileSync('git', [
    'diff-tree', '--stdin', '-r', '-p', '--text', '--unified=0', '--inter-hunk-context=0', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=none',
  ], {
    cwd, input: Array.from(new Set(trees), (tree) => `${from} ${tree}\n`).join(''), encoding: 'utf-8', stdio: 'pipe', windowsHide: true, maxBuffer: 256 * 1024 * 1024,
  });
  const changed = new Map<string, Map<string, FileChange>>();
  let files = new Map<string, FileChange>();
  let change: FileChange = { gone: new Set(), grown: [], modes: new Set() };
  for (const line of output.split('\n')) {
    const pair = /^[0-9a-f]{40,64} ([0-9a-f]{40,64})$/.exec(line);
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (pair) changed.set(pair[1]!, files = new Map());
    else if (line.startsWith('diff --git ')) files.set(line, change = { gone: new Set(), grown: [], modes: new Set() });
    else if (/^(?:new mode|new file mode|deleted file mode) /.test(line)) change.modes.add(line);
    else if (hunk) {
      const [first, count, added] = [Number(hunk[1]), Number(hunk[2] ?? 1), Number(hunk[3] ?? 1)];
      for (let gone = first; gone < first + count; gone += 1) change.gone.add(gone);
      // An insertion lies between two lines.
      if (added > count) change.grown.push(count === 0 ? [first + 0.5, first + 0.5, added] : [first - 0.5, first + count - 0.5, added - count]);
    }
  }
  return changed;
}

/** How much of what the saved tip did to a file another tree did not do. */
function lacksOf(saved: FileChange, own: FileChange | undefined): number {
  if (!own) return saved.gone.size + saved.grown.reduce((sum, [, , by]) => sum + by, 0) + saved.modes.size;
  return Array.from(saved.gone).filter((line) => !own.gone.has(line)).length
    + saved.grown.reduce((sum, [start, end, by]) => (
      sum + Math.max(0, own.grown.reduce((left, [first, last, more]) => (first <= end && start <= last ? left - more : left), by))
    ), 0)
    + Array.from(saved.modes).filter((mode) => !own.modes.has(mode)).length;
}

/**
 * The worker's commits that follow the saved tip, which is not in its history, from the oldest, without those of the leader. A squash or a rebase has the saved files again
 * in one of its commits, but a small commit can come first. So the history goes on at the commit that did the most of what the saved tip had
 * done to the files, and of those at the first one that lacks the fewest saved lines. What a commit adds says nothing: the worker can
 * take that out again later, after it changed the saved lines. Each file is judged on its own: one that comes back later than the others
 * is as it was saved in the trees until then, so that what the worker did to the others in between still shows.
 */
function commitsAfterRewrite(cwd: string, saved: string, savedTree: string, workerSha: string, leaderSha: string): Array<[sha: string, tree: string]> {
  const commits = gitOutput(cwd, 'log', '--first-parent', '--reverse', '--no-show-signature', '--format=%H %T %P', workerSha, `^${saved}`, `^${leaderSha}`).split('\n').filter(Boolean)
    .map((line) => line.split(' '));
  const steps = commits.map(([sha, tree]): [string, string] => [sha!, tree!]);
  const parent = commits[0]?.[2];
  // The worker only went on with the commit that was saved.
  if (parent !== undefined && gitOutput(cwd, 'rev-parse', '--verify', `${parent}^{tree}`) === savedTree) return steps;
  if (steps.length < 2) return steps;
  const sizes = new Map<string, number>();
  const sizesByFile = new Map<string, number>();
  let current = '';
  const output = execFileSync('git', ['diff-tree', '--stdin', '-r', '--numstat', '--diff-filter=a', '--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none'], {
    cwd, input: steps.map(([, tree]) => `${savedTree} ${tree}\n`).join(''), encoding: 'utf-8', stdio: 'pipe', windowsHide: true, maxBuffer: 256 * 1024 * 1024,
  });
  for (const line of output.split('\n')) {
    const [, removed, file] = line.split('\t');
    if (removed === undefined) current = line.split(' ')[1] ?? current;
    // Git counts no lines of a binary file.
    else {
      const size = removed === '-' ? 1 : Number(removed);
      sizes.set(current, (sizes.get(current) ?? 0) + size);
      sizesByFile.set(`${current}\t${file}`, size);
    }
  }
  const counts = steps.map(([, tree]) => sizes.get(tree) ?? 0);
  if (parent === undefined) return steps.slice(counts.indexOf(counts.reduce((least, count) => Math.min(least, count))));
  const from = gitOutput(cwd, 'rev-parse', '--verify', `${parent}^{tree}`).trim();
  const changed = changesFrom(cwd, from, [savedTree, ...steps.map(([, tree]) => tree)]);
  // The saved entries of the files that the saved tip changed, as Git lists them: with quotes around an unusual path.
  const entries = gitOutput(cwd, 'diff-tree', '-r', '--raw', '--no-abbrev', '--no-renames', '--ignore-submodules=none', from, savedTree).split('\n').filter(Boolean)
    .map((line) => {
      const [info, path] = [line.slice(0, line.indexOf('\t')), line.slice(line.indexOf('\t') + 1)];
      const [, mode, , sha] = info.split(' ');
      const header = path.startsWith('"') ? `diff --git "a/${path.slice(1)} "b/${path.slice(1)}` : `diff --git a/${path} b/${path}`;
      const change = changed.get(savedTree)?.get(header);
      const lacks = steps.map(([, tree]) => (change ? lacksOf(change, changed.get(tree)?.get(header)) : 0));
      const sizesOf = steps.map(([, tree]) => sizesByFile.get(`${tree}\t${path}`) ?? 0);
      const back = steps.map((_, i) => i).reduce((least, i) => (
        lacks[i]! < lacks[least]! || (lacks[i] === lacks[least] && sizesOf[i]! < sizesOf[least]!) ? i : least
      ), 0);
      return { back, info: `${mode} ${sha}\t${path}\n` };
    });
  if (entries.length === 0) return steps.slice(counts.indexOf(Math.min(...counts)));
  const start = Math.min(...entries.map(({ back }) => back));
  return steps.slice(start).map(([sha, tree], i) => [sha, treeWith(cwd, tree, entries.filter(({ back }) => back > start + i).map(({ info }) => info))]);
}

/** The tree with these entries in place of its own. Each is a line for `git update-index --index-info`. */
function treeWith(cwd: string, tree: string, entries: string[]): string {
  if (entries.length === 0) return tree;
  const folder = mkdtempSync(join(tmpdir(), 'omc-saved-files-'));
  try {
    const options = { cwd, env: { ...process.env, GIT_INDEX_FILE: join(folder, 'index') }, encoding: 'utf-8' as const, stdio: 'pipe' as const, windowsHide: true };
    execFileSync('git', ['read-tree', tree], options);
    execFileSync('git', ['update-index', '--add', '--replace', '--index-info'], { ...options, input: entries.join('') });
    return execFileSync('git', ['write-tree'], options).trim();
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

/** The joined tips that were made last, by the tips and the leader. */
const joinedTips = new Map<string, string>();

/**
 * The tip whose history leads from the saved tip to what the worker has now. After the worker rewrote its branch, that is a commit for each
 * of the worker's commits since, with the same files and both the one before and the worker's as parents: so a line that the worker took out
 * in one of them is gone. It is always the same one for the same tips, and no branch gets it.
 */
export function carryingTipAt(cwd: string, saved: string | undefined, workerSha: string, leaderSha: string): string {
  if (saved === undefined || saved === workerSha) return workerSha;
  const isIn = (sha: string, tip: string): boolean => gitOutput(cwd, 'rev-list', '--max-count=1', sha, `^${tip}`).trim() === '';
  if (isIn(saved, workerSha)) return workerSha;
  const treeOf = (sha: string): string => gitOutput(cwd, 'rev-parse', '--verify', `${sha}^{tree}`).trim();
  const tree = treeOf(workerSha);
  if (treeOf(saved) === tree && isIn(workerSha, saved)) return saved;
  const key = `${cwd}\0${saved}\0${workerSha}\0${leaderSha}`;
  const known = joinedTips.get(key);
  if (known !== undefined) return known;
  const who = { NAME: 'oh-my-claudecode', EMAIL: 'omc@localhost', DATE: '@0 +0000' };
  const env = { ...process.env };
  for (const [key, value] of Object.entries(who)) for (const role of ['AUTHOR', 'COMMITTER']) env[`GIT_${role}_${key}`] = value;
  const steps = commitsAfterRewrite(cwd, saved, treeOf(saved), workerSha, leaderSha);
  // A worker that only went back has no commit of its own after the saved tip.
  const tip = (steps.length > 0 ? steps : [[workerSha, tree] as const]).reduce((before, [sha, files]) => (
    execFileSync('git', ['commit-tree', files, '-p', before, '-p', sha, '-m', JOINED_HISTORY], {
      cwd, env, encoding: 'utf-8', stdio: 'pipe', windowsHide: true,
    }).trim()
  ), saved);
  if (joinedTips.size >= 64) joinedTips.clear();
  joinedTips.set(key, tip);
  return tip;
}

/** Records that tip. Throws when Git refuses. */
export function pinCarryingTip(cwd: string, teamName: string, workerBranch: string, workerSha: string): void {
  updateCarriedCommits(cwd, [`update ${carryingTipRef(cwd, teamName, workerBranch)} ${workerSha}\n`]);
}

function updateCarriedCommits(cwd: string, commands: string[]): void {
  execFileSync('git', ['update-ref', '--stdin'], { cwd, input: commands.join(''), encoding: 'utf-8', stdio: 'pipe', windowsHide: true });
}

/** Records that a worker is held. Returns false when Git refuses the ref, so the caller can try again. */
export function pinHeldWorker(cwd: string, teamName: string, workerName: string, workerSha: string): boolean {
  try {
    gitOutput(cwd, 'update-ref', `${heldWorkerRefPrefix(cwd, teamName)}${sanitizeName(workerName)}`, workerSha);
    return true;
  } catch {
    return false;
  }
}

/** Best effort: a record that stays can only hold a worker that adds withdrawn lines again. */
export function unpinHeldWorker(cwd: string, teamName: string, workerName: string): void {
  try {
    gitOutput(cwd, 'update-ref', '-d', `${heldWorkerRefPrefix(cwd, teamName)}${sanitizeName(workerName)}`);
  } catch {
    // Left in place.
  }
}

function missingObjects(cwd: string, shas: string[]): Set<string> {
  if (shas.length === 0) return new Set();
  const unique = Array.from(new Set(shas));
  const checked = execFileSync('git', ['cat-file', '--batch-check'], {
    cwd,
    input: unique.map((sha) => `${sha}\n`).join(''),
    encoding: 'utf-8',
    stdio: 'pipe',
    windowsHide: true,
  }).trim().split('\n');
  const missing = new Set<string>();
  for (let i = 0; i < unique.length; i += 1) {
    const sha = unique[i]!;
    const parts = (checked[i] ?? '').split(' ');
    if (parts[0] !== sha) throw new Error(`merged_tip_object_check_failed:${sha}`);
    if (parts[1] === 'missing') missing.add(sha);
  }
  return missing;
}

/**
 * Loads the recorded merged tips for a team and settles pending records left by
 * a crash or a failed merge.
 *
 * A ref whose target is its own tip is a settled record. A ref whose target is
 * different is pending: it was written before the leader could move, pointing
 * at the merge commit. If the leader contains the tip or the merge commit, or
 * the leader's reflog shows the merge commit once reached the branch, the record
 * is settled to the tip. Otherwise the merge never landed and the pending ref is
 * removed, so never-merged work is not held as undone. If a landed merge was
 * reset and the leader reflog expired before settlement, the evidence is gone
 * and the pending ref is treated as not landed.
 *
 * Throws when Git cannot list or inspect refs, so callers fail closed. A ref
 * whose object is missing drops only that record.
 */
export function loadMergedTips(cwd: string, teamName: string, leaderBranch: string): string[] {
  const refs = listTipRefs(cwd, teamName);
  if (refs.length === 0) return [];
  const missing = missingObjects(cwd, refs.flatMap((entry) => [entry.tip, entry.target]));
  const present: string[] = [];
  let leaderSha: string | undefined;
  const currentLeader = (): string => {
    leaderSha ??= leaderBranchSha(cwd, leaderBranch);
    return leaderSha;
  };
  for (const entry of refs) {
    if (missing.has(entry.tip) || missing.has(entry.target)) {
      unpinMergedTip(cwd, teamName, entry.tip);
      continue;
    }
    if (entry.target === entry.tip) {
      present.push(entry.tip);
      continue;
    }
    const landed = pendingMergeLanded(cwd, leaderBranch, currentLeader(), entry.tip, entry.target);
    if (!landed) {
      unpinMergedTip(cwd, teamName, entry.tip);
      continue;
    }
    // If settling fails, the pending ref still pins the merge commit; keep the
    // tip loaded so it guards now, and the next start retries settlement.
    pinMergedTip(cwd, teamName, entry.tip);
    present.push(entry.tip);
  }
  return present;
}

/**
 * Marks a worker tip as merged once the leader has received it, updating a
 * pending record to point at the worker tip. Returns false when Git refuses the
 * ref so the caller keeps the pending record and retries settlement at start.
 */
export function pinMergedTip(cwd: string, teamName: string, sha: string): boolean {
  try {
    gitOutput(cwd, 'update-ref', '-m', 'omc auto-merge merged tip', mergedTipRef(cwd, teamName, sha), sha);
    return true;
  } catch {
    return false;
  }
}

function readRefTarget(cwd: string, ref: string): string | undefined {
  for (const line of gitOutput(cwd, 'for-each-ref', '--format=%(refname) %(objectname)', ref).split('\n')) {
    const trimmed = line.trim();
    const space = trimmed.lastIndexOf(' ');
    if (space <= 0 || trimmed.slice(0, space) !== ref) continue;
    const target = trimmed.slice(space + 1);
    if (MERGED_TIP_SHA.test(target)) return target;
  }
  return undefined;
}

export type PendingMergedTipResult = 'pending' | 'settled' | 'failed';

/**
 * Records a pending merge before the leader branch can move: the ref is named by
 * the worker tip and points at the merge commit. A tip that is already settled
 * keeps its existing record. An existing pending record from an earlier attempt
 * is replaced with a compare-and-swap update only when Git evidence shows that
 * attempt never landed; a landed record is settled to the tip instead so it is
 * never overwritten or lost. Returns 'failed' when Git refuses the ref, in which
 * case the caller must not land the merge.
 */
export function pinPendingMergedTip(
  cwd: string,
  teamName: string,
  tip: string,
  mergeCommit: string,
  leaderBranch: string,
): PendingMergedTipResult {
  const ref = mergedTipRef(cwd, teamName, tip);
  // The common case is a new record: create it in one Git call. A failure
  // (existing ref or a blocked path) is classified with a read before refusing.
  try {
    execFileSync('git', ['update-ref', '--stdin'], {
      cwd,
      input: `create ${ref} ${mergeCommit}\n`,
      encoding: 'utf-8',
      stdio: 'pipe',
      windowsHide: true,
    });
    return 'pending';
  } catch {
    // classify below
  }
  const classify = (target: string | undefined): PendingMergedTipResult => {
    if (target === tip) return 'settled';
    if (target === mergeCommit) return 'pending';
    return 'failed';
  };
  try {
    const existing = readRefTarget(cwd, ref);
    if (existing === undefined) return 'failed';
    if (existing === tip || existing === mergeCommit) return classify(existing);
    const landed = pendingMergeLanded(cwd, leaderBranch, leaderBranchSha(cwd, leaderBranch), tip, existing);
    const next = landed ? tip : mergeCommit;
    if (updateRefConditional(cwd, ref, next, existing)) return landed ? 'settled' : 'pending';
    return classify(readRefTarget(cwd, ref));
  } catch {
    return 'failed';
  }
}

export function unpinMergedTip(cwd: string, teamName: string, sha: string): void {
  try {
    gitOutput(cwd, 'update-ref', '-d', mergedTipRef(cwd, teamName, sha));
  } catch {
    // Best effort: an already absent ref is left alone.
  }
}

export type RemoveMergedTipRefsResult =
  | { ok: true }
  | { ok: false; reason: string };

/**
 * Remove every private merged-tip ref for a team once its auto-merge state is
 * removed for good. A non-Git or missing workspace has no records to remove.
 * Listing or deletion failures are reported so disposal can keep the team name
 * reserved and retry cleanup later.
 */
export function removeMergedTipRefs(cwd: string, teamName: string): RemoveMergedTipRefsResult {
  let refs: string[];
  try {
    refs = gitOutput(cwd, 'for-each-ref', '--format=%(refname)', mergedTipRefPrefix(cwd, teamName))
      .split('\n')
      .filter(Boolean);
  } catch (error) {
    if (isMissingWorkspace(error)) return { ok: true };
    return { ok: false, reason: `list_failed:${gitFailureDetail(error)}` };
  }
  for (const ref of refs) {
    try {
      gitOutput(cwd, 'update-ref', '-d', ref);
    } catch (error) {
      if (isMissingWorkspace(error)) return { ok: true };
      return { ok: false, reason: `delete_failed:${ref}:${gitFailureDetail(error)}` };
    }
  }
  return { ok: true };
}
