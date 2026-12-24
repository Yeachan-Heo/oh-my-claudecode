#!/usr/bin/env node
/**
 * One-shot live capture CLI. Reads explicit targets from `gh`, prints exactly
 * one validated observation JSON, and exits. It never polls, discovers PRs,
 * merges, authenticates, or persists state. Readiness is not decided here:
 * pipe the output to the existing `cli.ts --status-only` for a verdict.
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hardenWindowsExeSearch } from '../../utils/windows-search.js';
import { captureGithubObservation, createGhProcessExecutor, type GhTarget } from './github-reader.js';
import { MAX_OBSERVATION_BYTES, type WatchObservation } from './snapshots.js';

hardenWindowsExeSearch();

const USAGE =
  'usage: watch-pr-capture --repo <owner/repo> --pr <number> [--pr <number> ...] ' +
  '[--mode single|stack|queued-stack] [--timeout <seconds>]';
const MODES = ['single', 'stack', 'queued-stack'] as const;
const OWNER = /^[a-zA-Z0-9-]+$/;
const REPO = /^[a-zA-Z0-9_.-]+$/;

export interface CaptureCliOptions {
  readonly targets: readonly GhTarget[];
  readonly mode: WatchObservation['mode'];
  readonly timeoutSeconds?: number;
}

/** Strict argv boundary. Repeated --pr flags define the explicit stack order. */
export function parseCaptureArgs(args: readonly string[]): CaptureCliOptions {
  let repo: string | null = null;
  let mode: WatchObservation['mode'] = 'single';
  let timeout: number | undefined;
  const numbers: number[] = [];
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    const value = args[index + 1];
    if (value === undefined) throw new RangeError(`${flag ?? ''} requires a value`);
    if (flag === '--repo') {
      if (repo !== null) throw new RangeError('--repo may be supplied once');
      repo = value;
    } else if (flag === '--pr') {
      const number = /^\d+$/.test(value) ? Number(value) : Number.NaN;
      if (!Number.isSafeInteger(number) || number < 1) throw new RangeError(`--pr requires a positive integer, got ${JSON.stringify(value)}`);
      numbers.push(number);
    } else if (flag === '--mode') {
      if (!(MODES as readonly string[]).includes(value)) throw new RangeError(`--mode must be one of ${MODES.join(', ')}`);
      mode = value as WatchObservation['mode'];
    } else if (flag === '--timeout') {
      const seconds = /^\d+(?:\.\d+)?$/.test(value) ? Number(value) : Number.NaN;
      if (!Number.isFinite(seconds) || seconds <= 0) throw new RangeError(`--timeout requires a positive number of seconds, got ${JSON.stringify(value)}`);
      timeout = seconds;
    } else {
      throw new RangeError(`unknown argument ${JSON.stringify(flag)}`);
    }
  }
  if (repo === null) throw new RangeError('--repo <owner/repo> is required');
  const [owner, name, ...rest] = repo.split('/');
  if (rest.length || !owner || !name || !OWNER.test(owner) || !REPO.test(name))
    throw new RangeError(`--repo must be <owner>/<repo>, got ${JSON.stringify(repo)}`);
  if (numbers.length === 0) throw new RangeError('at least one --pr is required');
  if (mode === 'single' && numbers.length !== 1) throw new RangeError('--mode single accepts exactly one --pr');
  const targets = numbers.map((number) => ({ owner, repo: name, number }));
  const seen = new Set<number>();
  for (const target of targets) {
    if (seen.has(target.number)) throw new RangeError(`duplicate --pr ${target.number}`);
    seen.add(target.number);
  }
  return { targets, mode, ...(timeout !== undefined ? { timeoutSeconds: timeout } : {}) };
}

function emit(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

export async function runCaptureCli(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  now: () => number = Date.now,
  signal?: AbortSignal,
): Promise<number> {
  let options: CaptureCliOptions;
  try {
    options = parseCaptureArgs(args);
  } catch (error) {
    emit({
      schemaVersion: 1, kind: 'ERROR', reason: 'invalid-arguments', terminal: true, exitCode: 1,
      mergeAuthorized: false, queueComplete: false,
      detail: (error instanceof Error ? error.message : String(error)).slice(0, 4096),
      usage: USAGE,
    });
    return 1;
  }
  try {
    const ghBinary = env.GH_BINARY?.trim() || 'gh';
    const executor = createGhProcessExecutor({
      ghBinary, timeoutMs: (options.timeoutSeconds ?? 60) * 1000, ...(signal ? { signal } : {}),
    });
    const observation = await captureGithubObservation({
      targets: options.targets, mode: options.mode, now, executor, ...(signal ? { signal } : {}),
    });
    if (signal?.aborted) throw Object.assign(new Error('capture cancelled'), { failure: { kind: 'command-exit', retryable: true, code: 130, detail: 'capture cancelled by signal' } });
    const output = `${JSON.stringify(observation)}\n`;
    if (Buffer.byteLength(output, 'utf8') > MAX_OBSERVATION_BYTES) {
      emit({
        schemaVersion: 1, kind: 'ERROR', reason: 'output-too-large', terminal: true, exitCode: 1,
        mergeAuthorized: false, queueComplete: false,
        detail: `capture output exceeds ${MAX_OBSERVATION_BYTES} bytes`,
      });
      return 1;
    }
    process.stdout.write(output);
    return 0;
  } catch (error) {
    const failure = (error as { failure?: unknown }).failure;
    emit({
      schemaVersion: 1, kind: 'ERROR', reason: 'read-failure', terminal: true, exitCode: 1,
      mergeAuthorized: false, queueComplete: false,
      detail: (error instanceof Error ? error.message : String(error)).slice(0, 4096),
      ...(failure ? { failure } : {}),
    });
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  process.on('SIGINT', abort);
  process.on('SIGTERM', abort);
  try {
    process.exitCode = await runCaptureCli(process.argv.slice(2), process.env, Date.now, controller.signal);
  } finally {
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
  }
}
