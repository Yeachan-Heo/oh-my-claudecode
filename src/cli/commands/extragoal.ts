/**
 * `omc extragoal`: external review gate for a finished branch. A reviewer from another model family reads the diff
 * against the merge-base in a fresh read-only session and answers in the `final` profile of the advisor (GO or STOP,
 * a control token, file:line citations). The verdict parser and the input builder are the advisor libraries under
 * scripts/provider/lib; this file adds the review rounds, the gate state, the secret gate and the transport.
 */
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { existsSync, readFileSync } from 'fs';
import { join, resolve } from 'path';
import { getPackageRoot } from '../ask.js';
import { atomicWriteFileSync } from '../../lib/atomic-write.js';
import { acquireFileLockSync, lockPathFor, releaseFileLockSync } from '../../lib/file-lock.js';
import { getGitTopLevel, getOmcRoot } from '../../lib/worktree-paths.js';
import * as advisorInput from '../../../scripts/provider/lib/advisor-input.cjs';
import * as advisorVerdict from '../../../scripts/provider/lib/advisor-verdict.cjs';
import type { CitationValidation, ParsedAnswer } from '../../../scripts/provider/lib/advisor-verdict.cjs';

export const EXTRAGOAL_EXIT = Object.freeze({
  APPROVED: 0,
  CONFIG: 2,
  CHANGES_REQUESTED: 10,
  NO_VERDICT: 11,
  SECRET: 12,
  ROUND_LIMIT: 13,
  INCOMPLETE_INPUT: 14,
});

// Round 1 plus at most two re-sign rounds.
const MAX_ROUNDS = 3;
// The whole prompt (role and input) is the review budget. It reaches the provider on stdin (`omc ask --prompt-stdin`), so no argument
// or environment limit applies to it; Windows caps a command line at 32 767 characters.
const PROMPT_BYTES = 100_000;
// The end of the provider's stderr printed when its run fails: enough for the reason, not a whole log.
const PROVIDER_STDERR_TAIL = 2_000;
const SAME_FAMILY_PROVIDER = 'claude';
// Providers whose read-only mode is wired in run-provider-advisor.js.
const READONLY_PROVIDERS: readonly string[] = ['codex', 'gemini'];
// The weight leads the concern line. Punctuation and case are tolerated (`HIGH:`, `[HIGH]`, `High`), so a labelled concern is never read as unweighted.
const CONCERN_WEIGHT = /^\W*(CRITICAL|HIGH|MEDIUM|LOW)\b/i;
// The provider call may run for minutes; a hung provider ends the round as no-advice instead of blocking the gate.
const ASK_TIMEOUT_MS = 15 * 60 * 1000;
const ROLE_TEMPLATE = join('templates', 'extragoal', 'reviewer-role.md');
// The gate's round records (.omc/state) and the provider answers (.omc/artifacts) are not part of the reviewed branch; other
// .omc paths, such as committed project skills under .omc/skills, are reviewed like any file.
const OMC_STATE_EXCLUDES = [':(exclude).omc/state', ':(exclude).omc/artifacts'];

export const EXTRAGOAL_HELP = `omc extragoal - external review gate for a finished branch

Usage:
  omc extragoal review --base <branch> --provider <codex|gemini> [--dispositions <file.json>]
                       [--allow-same-family]
  omc extragoal status

Rounds: round 1 plus at most two re-sign rounds. Rounds 2 and 3 need --dispositions with an entry per earlier
concern: {"id": "R1-1", "fixed": "<commit>"} or {"id": "R1-1", "rebutted": "<text>"}.

Exit codes:
  0   approved (GO with a valid citation)
  2   configuration error (arguments, default branch, dirty tree, missing dispositions, provider not allowed)
  10  changes requested (STOP)
  11  no valid verdict (format, token, citations, stale diff); the round is not used
  12  refused: secret-like text in the diff; the provider was not called
  13  round limit reached; escalate to the user
  14  refused: a changed file is not shown to the reviewer in full (named on stderr); the provider was not called

Windows: the prompt goes to the reviewer on stdin, so the Windows command-line limit does not apply to it.
`;

class GateExit extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

interface Options {
  base?: string;
  provider?: string;
  dispositions?: string;
  allowSameFamily: boolean;
}

interface Concern {
  id: string;
  weight: string;
  text: string;
}

interface GateRound {
  round: number | null;
  status: string;
  code: number;
  head: string | null;
  provider: string;
  artifact: string | null;
  concerns: Concern[];
  at: string;
}

interface GateState {
  branch: string;
  base: string;
  round: number;
  rounds: GateRound[];
}

function git(root: string, args: string[]) {
  return spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 20 * 1024 * 1024, windowsHide: true });
}

function gitText(root: string, args: string[], message: string): string {
  const result = git(root, args);
  if (result.status !== 0) throw new GateExit(EXTRAGOAL_EXIT.CONFIG, message);
  return result.stdout.trim();
}

function parseOptions(args: readonly string[]): Options {
  const options: Options = { allowSameFamily: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    const takeValue = (): string => {
      const value = args[i + 1];
      if (!value || value.startsWith('--')) throw new GateExit(EXTRAGOAL_EXIT.CONFIG, `missing value after ${arg}`);
      i += 1;
      return value;
    };
    if (arg === '--base') options.base = takeValue();
    else if (arg === '--provider') options.provider = takeValue().toLowerCase();
    else if (arg === '--dispositions') options.dispositions = takeValue();
    else if (arg === '--allow-same-family') options.allowSameFamily = true;
    else throw new GateExit(EXTRAGOAL_EXIT.CONFIG, `unknown argument ${arg}`);
  }
  return options;
}

function currentBranch(root: string): string {
  const result = git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const branch = result.status === 0 ? result.stdout.trim() : '';
  if (!branch) throw new GateExit(EXTRAGOAL_EXIT.CONFIG, 'detached HEAD: check out the branch to review');
  return branch;
}

// The default branch: origin/HEAD when set, otherwise the first of main and master that exists locally.
function defaultBranch(root: string): string | null {
  const origin = git(root, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD']);
  if (origin.status === 0 && origin.stdout.trim()) return origin.stdout.trim().replace(/^origin\//, '');
  for (const name of ['main', 'master']) {
    if (git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`]).status === 0) return name;
  }
  return null;
}

// One state file per repository and branch. The repository's top level and the raw branch name are hashed into the path,
// so two repositories under one .omc-workspace marker and the branches feat/a and feat_a keep separate rounds.
function statePath(root: string, branch: string): string {
  const repo = createHash('sha256').update(root).digest('hex').slice(0, 16);
  const name = createHash('sha256').update(branch).digest('hex').slice(0, 16);
  const readable = branch.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 40);
  return join(getOmcRoot(root), 'state', 'extragoal', repo, `${readable}-${name}.json`);
}

// The round state of a branch. A file that is not a round state stops the gate with a configuration error: the rounds of a broken
// record are not guessed.
function readStateFile(path: string): GateState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new GateExit(EXTRAGOAL_EXIT.CONFIG, `round state unreadable or not JSON: ${path}`);
  }
  const state = parsed as Partial<GateState> | null;
  if (state === null || typeof state !== 'object' || typeof state.round !== 'number' || !Array.isArray(state.rounds)) {
    throw new GateExit(EXTRAGOAL_EXIT.CONFIG, `round state has no round count or rounds: ${path}`);
  }
  if (!state.rounds.every((r) => Array.isArray(r?.concerns) && r.concerns.every((c) => c !== null && typeof c === 'object'))) {
    throw new GateExit(EXTRAGOAL_EXIT.CONFIG, `round state has a round without a concerns list: ${path}`);
  }
  return state as GateState;
}

// Rounds count per repository and branch. A different spelling of the base (main, origin/main) names the same review, so
// it does not reset the rounds; the base of the latest round is kept in the state.
function loadState(path: string, branch: string, base: string): GateState {
  if (existsSync(path)) {
    return { ...readStateFile(path), base };
  }
  return { branch, base, round: 0, rounds: [] };
}

function saveState(path: string, state: GateState): void {
  // Written whole and atomically (temporary file, then rename): a crash leaves the old state or the new one, never a cut file.
  atomicWriteFileSync(path, `${JSON.stringify(state, null, 2)}\n`);
}

// One review of a branch at a time: the rounds read, the review and the round written are one step under the lock, so two reviews
// cannot take the same round. A review that finds the lock held is refused, not queued: its round count would be stale.
function withStateLock(path: string, review: () => number): number {
  const lockPath = lockPathFor(path);
  const handle = acquireFileLockSync(lockPath);
  if (!handle) throw new GateExit(EXTRAGOAL_EXIT.CONFIG, `another review of this branch is running (lock ${lockPath}); wait for it to finish`);
  try {
    return review();
  } finally {
    releaseFileLockSync(handle);
  }
}

function previousConcernIds(state: GateState): string[] {
  return state.rounds.filter((r) => r.round !== null).flatMap((r) => r.concerns.map((c) => c.id));
}

// Dispositions of every concern of the earlier rounds: a fixed entry names an existing commit, a rebutted entry has text.
function dispositionLines(root: string, state: GateState, file: string): string[] {
  let entries: unknown;
  try {
    entries = JSON.parse(readFileSync(resolve(file), 'utf8'));
  } catch {
    throw new GateExit(EXTRAGOAL_EXIT.CONFIG, `dispositions file unreadable or not JSON: ${file}`);
  }
  if (!Array.isArray(entries)) throw new GateExit(EXTRAGOAL_EXIT.CONFIG, 'dispositions must be a JSON array');
  const byId = new Map<string, { id?: unknown; fixed?: unknown; rebutted?: unknown }>();
  for (const entry of entries as Array<{ id?: unknown }>) {
    if (entry && typeof entry.id === 'string') byId.set(entry.id, entry);
  }
  const lines: string[] = [];
  const missing: string[] = [];
  for (const id of previousConcernIds(state)) {
    const entry = byId.get(id);
    const fixed = typeof entry?.fixed === 'string' ? entry.fixed.trim() : '';
    const rebutted = typeof entry?.rebutted === 'string' ? entry.rebutted.replace(/\s+/g, ' ').trim() : '';
    if (fixed) {
      if (git(root, ['cat-file', '-e', `${fixed}^{commit}`]).status !== 0) {
        throw new GateExit(EXTRAGOAL_EXIT.CONFIG, `disposition ${id}: commit not found: ${fixed}`);
      }
      lines.push(`${id} fixed in ${fixed}`);
    } else if (rebutted) {
      lines.push(`${id} rebutted: ${rebutted}`);
    } else {
      missing.push(id);
    }
  }
  if (missing.length) throw new GateExit(EXTRAGOAL_EXIT.CONFIG, `dispositions missing for: ${missing.join(', ')}`);
  return lines;
}

function weightOf(text: string): string {
  const match = CONCERN_WEIGHT.exec(text.trim());
  return match ? match[1].toUpperCase() : 'UNSPECIFIED';
}

interface Judgment {
  status: string;
  code: number;
  concerns: Concern[];
}

// The changed files of the task: the merge-base diff names and the untracked files, the set the reviewer input is built from.
function changedFiles(root: string, mergeBase: string): string[] {
  const tracked = git(root, ['diff', '--name-only', '--no-renames', '-z', mergeBase, '--', '.', ...OMC_STATE_EXCLUDES]);
  const untracked = git(root, ['ls-files', '--others', '--exclude-standard', '-z', '--', '.', ...OMC_STATE_EXCLUDES]);
  if (tracked.status !== 0 || untracked.status !== 0) throw new GateExit(EXTRAGOAL_EXIT.CONFIG, 'cannot list the changed files');
  return [...tracked.stdout.split('\0'), ...untracked.stdout.split('\0')].filter((name) => name.length > 0);
}

// What the reviewer input leaves out: the files the builder dropped or cut, the changed files it does not name at all, and
// a cut by the hard cap of the whole input. An empty list is the only input the gate may approve.
function incompleteInput(meta: { files: string[]; omitted: string[]; hardTrimmed: boolean }, changed: string[]): string[] {
  const gaps = [...meta.omitted];
  for (const file of changed) {
    if (!meta.files.includes(file)) gaps.push(`${file} (not in the input)`);
  }
  if (meta.hardTrimmed) gaps.push('the whole input was cut to the hard cap');
  return gaps;
}

// Maps the parsed answer to a gate outcome. A GO that is not backed by a valid citation or that carries a CRITICAL or
// HIGH concern is not a pass; a stale diff (or one that cannot be compared) never passes.
function judge(parsed: ParsedAnswer, validation: CitationValidation, stale: boolean | null, round: number): Judgment {
  if (parsed.state !== 'ok' || !parsed.verdict) return { status: 'no-advice', code: EXTRAGOAL_EXIT.NO_VERDICT, concerns: [] };
  if (stale !== false) return { status: 'stale', code: EXTRAGOAL_EXIT.NO_VERDICT, concerns: [] };
  const concerns: Concern[] = parsed.concerns.map((text, index) => ({
    id: `R${round}-${index + 1}`,
    weight: weightOf(text),
    text: text.trim(),
  }));
  if (parsed.verdict === 'STOP') return { status: 'stop', code: EXTRAGOAL_EXIT.CHANGES_REQUESTED, concerns };
  if (validation.valid.length < 1 || validation.invalid.length > 0) {
    return { status: 'invalid-citations', code: EXTRAGOAL_EXIT.NO_VERDICT, concerns: [] };
  }
  if (concerns.some((c) => c.weight === 'CRITICAL' || c.weight === 'HIGH')) {
    return { status: 'high-concern-with-go', code: EXTRAGOAL_EXIT.NO_VERDICT, concerns: [] };
  }
  // A GO with a concern whose weight cannot be read is not a pass: the gate cannot tell whether it is blocking.
  if (concerns.some((c) => c.weight === 'UNSPECIFIED')) {
    return { status: 'unweighted-concern-with-go', code: EXTRAGOAL_EXIT.NO_VERDICT, concerns: [] };
  }
  return { status: 'ok', code: EXTRAGOAL_EXIT.APPROVED, concerns };
}

// The provider's own run, from the sidecar the advisor script writes next to the artifact for the gate (OMC_ASK_ARTIFACT_JSON=1).
interface ProviderRun {
  stdout: string;
  stderr: string;
  exitCode: number | null;
}

function readProviderRun(artifact: string | null): ProviderRun | null {
  if (!artifact) return null;
  try {
    const sidecar = JSON.parse(readFileSync(artifact.replace(/\.md$/, '.json'), 'utf8')) as { stdout?: unknown; stderr?: unknown; exitCode?: unknown };
    return {
      stdout: typeof sidecar.stdout === 'string' ? sidecar.stdout : '',
      stderr: typeof sidecar.stderr === 'string' ? sidecar.stderr : '',
      exitCode: typeof sidecar.exitCode === 'number' ? sidecar.exitCode : null,
    };
  } catch {
    return null;
  }
}

function checkProvider(provider: string | undefined, options: Options): string {
  if (!provider) throw new GateExit(EXTRAGOAL_EXIT.CONFIG, '--provider is required');
  if (provider === SAME_FAMILY_PROVIDER) {
    if (!options.allowSameFamily) {
      throw new GateExit(EXTRAGOAL_EXIT.CONFIG, `provider ${provider} is the authoring family; use another provider or --allow-same-family`);
    }
  } else if (!READONLY_PROVIDERS.includes(provider)) {
    throw new GateExit(EXTRAGOAL_EXIT.CONFIG, `provider ${provider} has no read-only mode in omc ask; use ${READONLY_PROVIDERS.join(' or ')}`);
  }
  return provider;
}

function runReview(args: readonly string[]): number {
  const options = parseOptions(args);
  const provider = checkProvider(options.provider, options);
  const cwd = process.cwd();
  const root = getGitTopLevel(cwd);
  if (!root) throw new GateExit(EXTRAGOAL_EXIT.CONFIG, 'not inside a git repository');

  const branch = currentBranch(root);
  if (branch === defaultBranch(root)) {
    throw new GateExit(EXTRAGOAL_EXIT.CONFIG, `refusing to review the default branch ${branch}; review a feature branch`);
  }
  if (!options.base) throw new GateExit(EXTRAGOAL_EXIT.CONFIG, '--base is required');
  const base = options.base;
  gitText(root, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`], `base not found: ${base}`);
  // The gate's own state and the provider artifacts under .omc/ are excluded from the dirty check, like from the diff.
  if (gitText(root, ['status', '--porcelain', '--', '.', ...OMC_STATE_EXCLUDES], 'cannot read the working tree status').length > 0) {
    throw new GateExit(EXTRAGOAL_EXIT.CONFIG, 'uncommitted changes: commit the work before the review');
  }
  const mergeBase = gitText(root, ['merge-base', base, 'HEAD'], `no merge-base between ${base} and HEAD`);

  const path = statePath(root, branch);
  return withStateLock(path, () => reviewRound(root, provider, options, branch, base, mergeBase, path));
}

// One review round, run under the state lock of the branch (see withStateLock).
function reviewRound(root: string, provider: string, options: Options, branch: string, base: string, mergeBase: string, path: string): number {
  const state = loadState(path, branch, base);
  if (state.round >= MAX_ROUNDS) {
    throw new GateExit(EXTRAGOAL_EXIT.ROUND_LIMIT, `round limit reached (${MAX_ROUNDS} rounds for base ${base}); escalate to the user`);
  }
  const dispositions = state.round >= 1
    ? (() => {
        if (!options.dispositions) throw new GateExit(EXTRAGOAL_EXIT.CONFIG, 'round 2 and later need --dispositions <file.json>');
        return dispositionLines(root, state, options.dispositions);
      })()
    : [];

  const diff = advisorInput.collectTaskDiff(root, mergeBase);
  if (!diff.ok) throw new GateExit(EXTRAGOAL_EXIT.CONFIG, 'cannot read the task diff');
  const hits = advisorInput.secretsInText(diff.text);
  if (hits.length > 0) {
    throw new GateExit(EXTRAGOAL_EXIT.SECRET, `secret-like text in the diff (${hits.length} match(es)); the provider was not called`);
  }

  const roundNumber = state.round + 1;
  const lastHead = [...state.rounds].reverse().find((r) => r.round !== null)?.head ?? null;
  const delta = lastHead
    ? git(root, ['diff', '--stat', lastHead, 'HEAD']).stdout.trim() || 'no changes since the previous round'
    : 'first round: no previous review';
  const question = [
    `DECISION: decide GO or STOP for the diff of branch ${branch} against ${base}. Any CRITICAL or HIGH concern is STOP.`,
    `EVIDENCE: round ${roundNumber} of ${MAX_ROUNDS}`,
    ...dispositions,
    delta,
  ].join('\n');

  const role = readFileSync(join(getPackageRoot(), ROLE_TEMPLATE), 'utf8').trim();
  const roleBytes = Buffer.byteLength(role);
  const token = advisorVerdict.controlToken();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OMC_TEAM_WORKTREE_PATH: root,
    OMC_PROVIDER_FILE_ROOT: root,
    OMC_PROVIDER_ADVISOR_DIFF_BASE: mergeBase,
    OMC_PROVIDER_ADVISOR_INPUT: '1',
    OMC_PROVIDER_ADVISOR_PROTOCOL: 'final',
    OMC_PROVIDER_ADVISOR_CAP_INPUT: String(PROMPT_BYTES - roleBytes - 2),
  };
  const built = advisorInput.buildInput({ env, question, token });
  if (built.refused) throw new GateExit(EXTRAGOAL_EXIT.CONFIG, built.message);
  // A partial review must not approve: a changed file the reviewer did not see in full refuses the gate before any provider call.
  const gaps = incompleteInput(built.meta, changedFiles(root, mergeBase));
  if (gaps.length > 0) {
    throw new GateExit(
      EXTRAGOAL_EXIT.INCOMPLETE_INPUT,
      `review incomplete, not sent to the provider; the reviewer would not see these in full: ${gaps.join('; ')}. `
      + 'Split the branch so that every file fits the input budget (100 KB in total, 24 000 characters per file; OMC_PROVIDER_ADVISOR_CAP_DIFF_FILE raises the per-file limit), or review the omitted parts by hand.',
    );
  }
  const prompt = `${role}\n\n${built.prompt}`;
  // The input cap counts characters; PROMPT_BYTES is the review budget for the whole prompt, counted in bytes. A prompt over
  // the byte limit is not sent: the review is incomplete, not failed.
  if (Buffer.byteLength(prompt) > PROMPT_BYTES) {
    throw new GateExit(
      EXTRAGOAL_EXIT.INCOMPLETE_INPUT,
      `review incomplete, not sent to the provider: the prompt is over ${PROMPT_BYTES} bytes (100000 bytes in total, the input cap counts characters). `
      + 'Split the branch so that the review fits.',
    );
  }

  const startHash = createHash('sha256').update(diff.text).digest('hex');
  const cli = process.argv[1];
  if (!cli) throw new GateExit(EXTRAGOAL_EXIT.CONFIG, 'cannot locate the omc entry point');
  const ask = spawnSync(
    process.execPath,
    [...process.execArgv, cli, 'ask', provider, '--read-only', '--prompt-stdin'],
    { cwd: root, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024, input: prompt, env: { ...process.env, OMC_ASK_ARTIFACT_JSON: '1' }, timeout: ASK_TIMEOUT_MS },
  );
  const artifact = (ask.stdout ?? '').split('\n').map((line) => line.trim()).filter((line) => line.endsWith('.md')).at(-1) ?? null;
  const run = readProviderRun(artifact);
  // A failed run is explained even when the advisor wrote an artifact (auth, quota or model errors): the reason the provider
  // gave is on its stderr; without it a config problem and a bad answer look the same.
  // Only a run that exited 0 gives an answer: an answer written before a failed exit (an auth or cleanup error) is not a verdict.
  const failed = !run || ask.status !== 0 || run.exitCode !== 0 || run.stdout.trim() === '';
  if (failed) {
    const reason = ask.error ? ask.error.message : `exit status ${run?.exitCode ?? ask.status ?? ask.signal}`;
    const providerStderr = (run?.stderr ?? '').slice(-PROVIDER_STDERR_TAIL);
    process.stderr.write(`[extragoal] provider ${provider} produced no answer (${reason}).\n${ask.stderr ?? ''}${providerStderr}`);
  }
  const answer = !failed && run ? run.stdout : '';

  // Any change of the diff while the reviewer ran (a file written by the reviewer, a new commit) makes the verdict stale.
  const stale = advisorInput.compareDiffHash({ base: root, diffBase: mergeBase, startHash, startHead: built.meta.head });
  const parsed = advisorVerdict.parse(answer, { protocol: 'final', token });
  const validation = advisorVerdict.validateCitations(parsed.citations, built.meta.shown);
  const judgment = judge(parsed, validation, stale, roundNumber);

  const counted = judgment.code === EXTRAGOAL_EXIT.APPROVED || judgment.code === EXTRAGOAL_EXIT.CHANGES_REQUESTED;
  state.rounds.push({
    round: counted ? roundNumber : null,
    status: judgment.status,
    code: judgment.code,
    head: built.meta.head,
    provider,
    artifact,
    concerns: judgment.concerns,
    at: new Date().toISOString(),
  });
  if (counted) state.round = roundNumber;
  saveState(path, state);

  console.log(JSON.stringify({ status: judgment.status, code: judgment.code, round: state.round, concerns: judgment.concerns }, null, 2));
  return judgment.code;
}

function runStatus(): number {
  const root = getGitTopLevel(process.cwd());
  if (!root) throw new GateExit(EXTRAGOAL_EXIT.CONFIG, 'not inside a git repository');
  const branch = currentBranch(root);
  const path = statePath(root, branch);
  const state: GateState = existsSync(path)
    ? readStateFile(path)
    : { branch, base: '', round: 0, rounds: [] };
  console.log(JSON.stringify(state, null, 2));
  return EXTRAGOAL_EXIT.APPROVED;
}

export async function extragoalCommand(args: string[]): Promise<void> {
  const [subcommand = 'help', ...rest] = args;
  try {
    if (subcommand === 'help' || subcommand === '--help' || subcommand === '-h') {
      console.log(EXTRAGOAL_HELP);
      return;
    }
    if (subcommand === 'review') {
      process.exitCode = runReview(rest);
      return;
    }
    if (subcommand === 'status') {
      process.exitCode = runStatus();
      return;
    }
    throw new GateExit(EXTRAGOAL_EXIT.CONFIG, `unknown subcommand ${subcommand}\n${EXTRAGOAL_HELP}`);
  } catch (error) {
    if (error instanceof GateExit) {
      console.error(`[extragoal] ${error.message}`);
      process.exitCode = error.code;
      return;
    }
    throw error;
  }
}
