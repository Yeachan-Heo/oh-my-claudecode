/**
 * `omc refine` - the refinement controller. Each subcommand reads or writes one run under .omc/refine/<run-id>/.
 *
 * init     freezes the rubric and copies the original; no model call
 * judge    reserves a judge pair, then asks the two pinned providers for a blind score (read-only)
 * record   scores a stored assessment, decides acceptance and stops the run when a rule fires
 * correct  replaces the frozen rubric with a new version; the original and the kept best must be scored again
 * status   reads the run's limits and state; no model call
 * stop     stops the run at once
 * report   writes report.md and trajectory.json
 * borda-open  draws and writes the presentation order of the next Borda round, before the panel judges
 * borda     records the panel's rankings for an open Borda round, by its number
 *
 * Exit codes: 0 ok, 1 refused or failed, 4 a rubric change without a correction.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';
import type { Command } from 'commander';
import { loadRubrics, profileRubric } from '../../../scripts/rubric-score.mjs';
import { recordAssessment } from '../../refine/accept.js';
import { bordaRound, openBordaRound } from '../../refine/borda.js';
import { askWithOmc, runJudgePair } from '../../refine/judges.js';
import { correctRubric, initRun, loadRun, RefineError, runStatus, stopRun, type RunStatus } from '../../refine/ledger.js';
import { writeReport } from '../../refine/report.js';
import { getOmcRoot, resolveSessionStateAnchor } from '../../lib/worktree-paths.js';

// Run and pair ids name files under the run directory: a plain word, no separator and no dot-dot.
const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function safeId(id: string, what: string): string {
  if (!SAFE_ID.test(id) || id.includes('..')) throw new RefineError('invalid-input', `${what} must be 1 to 64 letters, digits, dots, dashes or underscores`);
  return id;
}

// The runs live under the omc state root of the project (getOmcRoot), as the other state of the project does, so a sub-directory or a
// sibling repository of a workspace sees the same runs.
function runsRoot(): string {
  return join(getOmcRoot(resolveSessionStateAnchor(process.cwd())), 'refine');
}

function resolveRun(runId: string): string {
  const dir = join(runsRoot(), safeId(runId, 'run-id'));
  if (!existsSync(join(dir, 'run.json'))) throw new RefineError('no-run', `no run ${runId} under ${runsRoot()}`);
  return dir;
}

export function renderRefineStatus(status: RunStatus, options: { json: boolean }): string {
  if (options.json) return `${JSON.stringify(status, null, 2)}\n`;
  const lines = [
    `run ${status.runId}`,
    `profile ${status.profile}, goal ${status.goal}, rubric version ${status.rubricVersion} (sha256 ${status.rubricSha256})`,
    `calls ${status.callsUsed}/${status.maxCalls} used, ${status.callsRemaining} left`,
    `rounds ${status.rounds}/${status.maxRounds}`,
    `deadline ${status.deadline} (${status.minutesRemaining} min left)`,
    status.stop ? `stopped: ${status.stop.reason} at ${status.stop.at}` : 'running',
  ];
  if (status.rescoreRequired.length > 0) lines.push(`rescore required: ${status.rescoreRequired.join(', ')}`);
  return `${lines.join('\n')}\n`;
}

// Runs one step and turns a refusal into a message and an exit code, so a refused step never prints a stack.
function guarded(step: () => void): void {
  try {
    step();
  } catch (error) {
    if (error instanceof RefineError) {
      console.error(`omc refine: ${error.code}: ${error.message}`);
      process.exitCode = error.code === 'rubric-changed' ? 4 : 1;
      return;
    }
    throw error;
  }
}

async function guardedAsync(step: () => Promise<void>): Promise<void> {
  try {
    await step();
  } catch (error) {
    if (error instanceof RefineError) {
      console.error(`omc refine: ${error.code}: ${error.message}`);
      process.exitCode = error.code === 'rubric-changed' ? 4 : 1;
      return;
    }
    throw error;
  }
}

function positiveInteger(value: string, name: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed)) throw new RefineError('invalid-input', `${name} must be an integer`);
  return parsed;
}

function roundNumber(value: string): number {
  const parsed = positiveInteger(value, '--round');
  if (parsed < 0) throw new RefineError('invalid-input', '--round must be 0 or more');
  return parsed;
}

export function refineCommand(program: Command): Command {
  const cmd = program
    .command('refine')
    .description('Refine an artifact against a frozen rubric: two blind judges, acceptance on conservative gain');

  cmd
    .command('init')
    .description('Create a run: copy the original, freeze the rubric, set the absolute deadline (no model call)')
    .requiredOption('--target <file>', 'artifact to refine; the original is never overwritten')
    .option('--profile <name>', 'rubric profile', 'general-artifact')
    .option('--goal <n>', 'aggregate target from 0 to 100', '95')
    .option('--max-rounds <n>', 'candidate rounds, 1 to 5', '5')
    .option('--max-minutes <n>', 'absolute run deadline in minutes', '30')
    .option('--max-calls <n>', 'model calls including judge pairs (two per pair)', '14')
    .option('--judges <a,b>', 'two different judge providers, pinned for the run', 'claude,codex')
    .option('--review-only', 'score the original only; accept no candidate')
    .addHelpText('after', '\nExamples:\n  $ omc refine init --target plan.md --profile plan\n  $ omc refine init --target report.md --max-rounds 3 --review-only')
    .action((options: { target: string; profile: string; goal: string; maxRounds: string; maxMinutes: string; maxCalls: string; judges: string; reviewOnly?: boolean }) =>
      guarded(() => {
        const run = initRun({
          runsRoot: runsRoot(),
          target: options.target,
          profile: options.profile,
          goal: positiveInteger(options.goal, '--goal'),
          maxRounds: positiveInteger(options.maxRounds, '--max-rounds'),
          maxMinutes: Number(options.maxMinutes),
          maxCalls: positiveInteger(options.maxCalls, '--max-calls'),
          judges: options.judges.split(',').map((value) => value.trim()),
          reviewOnly: options.reviewOnly ?? false,
        });
        console.log(JSON.stringify({ runId: run.runId, dir: run.dir, deadline: run.deadline, rubricSha256: run.rubricSha256 }, null, 2));
      }),
    );

  cmd
    .command('judge <run-id> <pair-id>')
    .description('Reserve a judge pair, then ask both pinned judges for a blind score; writes assessments/<pair-id>.json')
    .requiredOption('--candidate <file>', 'artifact to score (the original or a candidate copy)')
    .action((runId: string, pairId: string, options: { candidate: string }) =>
      guardedAsync(async () => {
        const runDir = resolveRun(runId);
        const run = loadRun(runDir);
        const assessment = await runJudgePair({
          runDir,
          pairId: safeId(pairId, 'pair-id'),
          candidatePath: options.candidate,
          providers: run.judges,
          ask: askWithOmc,
        });
        mkdirSync(join(runDir, 'assessments'), { recursive: true });
        const path = join(runDir, 'assessments', `${pairId}.json`);
        writeFileSync(path, `${JSON.stringify(assessment, null, 2)}\n`);
        console.log(path);
      }),
    );

  cmd
    .command('record <run-id> <assessment-file>')
    .description('Score a stored assessment against the frozen rubric and decide acceptance (round 0 is the original)')
    .requiredOption('--round <n>', '0 for the original, 1 and up for candidates')
    .requiredOption('--candidate <file>', 'bytes that were scored; their sha256 must match the assessment')
    .requiredOption('--guards <pass|fail>', 'whether the guards in guards.md passed for this candidate')
    .option('--kind <kind>', 'candidate (default) or best, to rescore the kept candidate after a correction')
    .action((runId: string, assessmentFile: string, options: { round: string; candidate: string; guards: string; kind?: string }) =>
      guarded(() => {
        if (options.guards !== 'pass' && options.guards !== 'fail') throw new RefineError('invalid-input', '--guards must be pass or fail');
        if (options.kind !== undefined && options.kind !== 'candidate' && options.kind !== 'best') {
          throw new RefineError('invalid-input', '--kind must be candidate or best');
        }
        const runDir = resolveRun(runId);
        const assessment = JSON.parse(readFileSync(assessmentFile, 'utf8'));
        const row = recordAssessment({
          runDir,
          round: roundNumber(options.round),
          kind: options.kind as 'candidate' | 'best' | undefined,
          candidatePath: options.candidate,
          assessment,
          guardsPassed: options.guards === 'pass',
        });
        console.log(JSON.stringify(row, null, 2));
      }),
    );

  cmd
    .command('correct <run-id> <prev-sha256> <reason>')
    .description('Replace the frozen rubric with its current profile version; prev-sha256 must match the frozen one')
    .action((runId: string, prevSha256: string, reason: string) =>
      guarded(() => {
        const runDir = resolveRun(runId);
        const run = loadRun(runDir);
        const rubric = profileRubric(run.profile, loadRubrics());
        const updated = correctRubric(runDir, { prevSha256, reason, rubric });
        console.log(JSON.stringify({ rubricSha256: updated.rubricSha256, rubricVersion: updated.rubricVersion, rescoreRequired: updated.rescoreRequired }, null, 2));
      }),
    );

  cmd
    .command('status <run-id>')
    .description('Show the run limits and state from files; sends no model request')
    .option('--json', 'Output as JSON')
    .action((runId: string, options: { json?: boolean }) =>
      guarded(() => {
        const runDir = resolveRun(runId);
        process.stdout.write(renderRefineStatus(runStatus(runDir), { json: options.json ?? false }));
      }),
    );

  cmd
    .command('stop <run-id>')
    .description('Stop the run now; no further pair is reserved')
    .action((runId: string) =>
      guarded(() => {
        stopRun(resolveRun(runId), 'stopped');
        console.log(`stopped ${runId}`);
      }),
    );

  cmd
    .command('report <run-id>')
    .description('Write report.md and trajectory.json for the run')
    .action((runId: string) =>
      guarded(() => {
        const paths = writeReport(resolveRun(runId));
        console.log(JSON.stringify(paths, null, 2));
      }),
    );

  cmd
    .command('borda-open <run-id>')
    .description('Draw the presentation order of the next Borda round and write it before the panel judges; repeating it shows the open round')
    .option('--seed <n>', 'seed for the presentation order (random when omitted; refused when it differs from the seed of the open round)')
    .action((runId: string, options: { seed?: string }) =>
      guarded(() => {
        const row = openBordaRound({
          runDir: resolveRun(runId),
          seed: options.seed === undefined ? undefined : positiveInteger(options.seed, '--seed'),
        });
        console.log(JSON.stringify(row, null, 2));
      }),
    );

  cmd
    .command('borda <run-id> <round> <ranks-file>')
    .description('Record the panel rankings for an open Borda round; ranks-file is a JSON array of 3 or 7 rankings, best label first')
    .action((runId: string, round: string, ranksFile: string) =>
      guarded(() => {
        const ranks = JSON.parse(readFileSync(ranksFile, 'utf8')) as string[][];
        const row = bordaRound({ runDir: resolveRun(runId), round: positiveInteger(round, '<round>'), ranks });
        console.log(JSON.stringify(row, null, 2));
      }),
    );

  return cmd;
}
