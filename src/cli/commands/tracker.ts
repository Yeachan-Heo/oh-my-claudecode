/**
 * `omc tracker`: triage of a draft issue against the repository's issues, read with gh. Off unless OMC_TRACKER=1.
 *
 *   omc tracker dupcheck --title <text> --body-file <file> [--frames <file>] [--component <name>] [--path <path>] [--repo <owner/name>] [--json]
 *   omc tracker calibrate                 fit the duplicate verdict to issues labelled duplicate (.omc/tracker/fit.json)
 *   omc tracker bisect --good <ref> --bad <ref> [--frames <file>] [--component <name>] [--json]
 *
 * Exit codes: 0 answered; 1 gh or git failed (a degraded result is printed where there is one); 2 switch off or
 * unreadable input; 3 gh is not installed or not on PATH.
 */

import { Command } from 'commander';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { BISECT_LABEL, rankCandidates, type BisectCandidate } from '../../lib/tracker/bisect.js';
import { calibrate, loadModel, type LogisticModel } from '../../lib/tracker/calibrate.js';
import { dupcheck, type DupcheckInput, type DupcheckResult } from '../../lib/tracker/dupcheck.js';
import { GH_INSTALL_HINT, GhMissingError, defaultGhRunner, parseRepoArg, type GhRunner } from '../../lib/tracker/gh.js';

export const TRACKER_SWITCH = 'OMC_TRACKER';

export interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface TrackerDeps {
  cwd: string;
  env: NodeJS.ProcessEnv;
  run: GhRunner;
}

export interface BisectCliOptions {
  good: string;
  bad: string;
  frames?: string;
  component?: string;
  json?: boolean;
}

export interface DupcheckCliOptions {
  title: string;
  bodyFile: string;
  frames?: string;
  component?: string;
  path?: string;
  repo?: string;
  json?: boolean;
}

/** The switch is read from the environment passed in, so tests can set it without touching process.env. */
export function trackerSwitchOn(env: NodeJS.ProcessEnv): boolean {
  return env[TRACKER_SWITCH] === '1';
}

const SWITCH_OFF: CliResult = { exitCode: 2, stdout: '', stderr: `omc tracker is off. Set ${TRACKER_SWITCH}=1 to use it.\n` };

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function readLines(file: string): string[] {
  return readFileSync(file, 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

function exitCodeOf(result: DupcheckResult): number {
  if (result.epistemic === 'unavailable') return 3;
  if (result.epistemic === 'degraded') return 1;
  return 0;
}

function renderText(result: DupcheckResult): string {
  const lines = [`verdict: ${result.verdict}`, `epistemic: ${result.epistemic}`];
  for (const item of result.items) {
    const label = item.kind === 'pr' ? `PR #${item.number}` : `#${item.number}`;
    lines.push(`${label} [${item.confidence}] ${item.title} ${item.url} (${item.reasons.join(', ')})`);
  }
  return `${lines.join('\n')}\n`;
}

export async function runDupcheckCommand(options: DupcheckCliOptions, deps: TrackerDeps): Promise<CliResult> {
  if (!trackerSwitchOn(deps.env)) return SWITCH_OFF;
  let input: DupcheckInput;
  let repo: string | undefined;
  try {
    repo = options.repo === undefined ? undefined : parseRepoArg(options.repo);
    input = {
      title: options.title,
      body: readFileSync(resolve(deps.cwd, options.bodyFile), 'utf8'),
      frames: options.frames ? readLines(resolve(deps.cwd, options.frames)) : [],
      component: options.component,
      path: options.path,
    };
  } catch (error) {
    return { exitCode: 2, stdout: '', stderr: `omc tracker dupcheck: ${message(error)}\n` };
  }
  let model: LogisticModel | undefined;
  try {
    model = loadModel(deps.cwd);
  } catch (error) {
    return { exitCode: 1, stdout: '', stderr: `omc tracker dupcheck: ${message(error)}\n` };
  }
  const result = await dupcheck(input, { run: deps.run, model, repo });
  return {
    exitCode: exitCodeOf(result),
    stdout: options.json ? `${JSON.stringify(result, null, 2)}\n` : renderText(result),
    stderr: result.warning ? `${result.warning}\n` : '',
  };
}

export async function runCalibrateCommand(deps: TrackerDeps): Promise<CliResult> {
  if (!trackerSwitchOn(deps.env)) return SWITCH_OFF;
  try {
    const result = await calibrate(deps.run, deps.cwd);
    return {
      exitCode: 0,
      stdout: `calibrated on ${result.duplicatePairs} duplicate-labelled issues (${result.model.samples} samples, accuracy ${result.accuracy.toFixed(3)}); model: ${result.file}\n`,
      stderr: '',
    };
  } catch (error) {
    if (error instanceof GhMissingError) return { exitCode: 3, stdout: '', stderr: `${GH_INSTALL_HINT}\n` };
    return { exitCode: 1, stdout: '', stderr: `omc tracker calibrate: ${message(error)}\n` };
  }
}

function renderBisect(candidates: BisectCandidate[]): string {
  const lines = [BISECT_LABEL];
  candidates.forEach((candidate, index) => {
    lines.push(`${index + 1}. ${candidate.sha.slice(0, 12)} score ${candidate.score} ${candidate.subject} (files: ${candidate.files.join(', ')})`);
  });
  return `${lines.join('\n')}\n`;
}

export async function runBisectCommand(options: BisectCliOptions, deps: Omit<TrackerDeps, 'run'>): Promise<CliResult> {
  if (!trackerSwitchOn(deps.env)) return SWITCH_OFF;
  try {
    const frames = options.frames ? readLines(resolve(deps.cwd, options.frames)) : [];
    const result = await rankCandidates({ cwd: deps.cwd, good: options.good, bad: options.bad, frames, component: options.component });
    return {
      exitCode: 0,
      stdout: options.json ? `${JSON.stringify({ label: BISECT_LABEL, ...result }, null, 2)}\n` : renderBisect(result.candidates),
      stderr: result.warning ? `${result.warning}\n` : '',
    };
  } catch (error) {
    return { exitCode: 1, stdout: '', stderr: `omc tracker bisect: ${message(error)}\n` };
  }
}

function emit(result: CliResult): void {
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exitCode = result.exitCode;
}

export function trackerCommand(): Command {
  const cmd = new Command('tracker');
  cmd.description(`Triage of draft issues against the repository's issues, read with gh (needs ${TRACKER_SWITCH}=1)`);

  cmd
    .command('dupcheck')
    .description('Find a duplicate, a related issue, or a fix already in flight for a draft')
    .requiredOption('--title <text>', 'draft title')
    .requiredOption('--body-file <file>', 'draft body (Markdown)')
    .option('--frames <file>', 'stack frames, one per line, most important first')
    .option('--component <name>', 'component name (a label or a word in the issue)')
    .option('--path <path>', 'path the fix would change')
    .option('--repo <owner/name>', 'repository to search (owner/name or host/owner/name); default: the one in the working directory')
    .option('--json', 'print the result as JSON')
    .action(async (options: DupcheckCliOptions) => {
      emit(await runDupcheckCommand(options, { cwd: process.cwd(), env: process.env, run: defaultGhRunner }));
    });

  cmd
    .command('bisect')
    .description('Rank the first-parent commits between two refs by the frames of a report; a ranking, not a reproduction')
    .requiredOption('--good <ref>', 'a ref where the problem is absent')
    .requiredOption('--bad <ref>', 'a ref where the problem is present')
    .option('--frames <file>', 'stack frames, one per line, most important first')
    .option('--component <name>', 'component directory name')
    .option('--json', 'print the ranking as JSON')
    .action(async (options: BisectCliOptions) => {
      emit(await runBisectCommand(options, { cwd: process.cwd(), env: process.env }));
    });

  cmd
    .command('calibrate')
    .description('Fit the duplicate verdict to issues labelled duplicate; writes .omc/tracker/fit.json')
    .action(async () => {
      emit(await runCalibrateCommand({ cwd: process.cwd(), env: process.env, run: defaultGhRunner }));
    });

  return cmd;
}
