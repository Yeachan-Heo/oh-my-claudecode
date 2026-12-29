import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { getRuntimePackageRoot } from '../../utils/package-dir.js';
import { atomicWriteJsonSync } from '../../lib/atomic-write.js';
import { getGlobalOmcStatePath } from '../../utils/paths.js';

const SCAN_TIMEOUT_MS = 30_000;
const MAX_SCANNER_OUTPUT_BYTES = 16 * 1024 * 1024;
const REMEMBER_NAME = /^[A-Za-z0-9._-]{1,64}$/;

export interface SkillScanOptions {
  /** Directory the target is resolved against; defaults to the process working directory. */
  cwd?: string;
  /** Scanner script to run; defaults to scripts/skill-scan.mjs of the installed package. */
  scanner?: string;
  /** Time limit for the scanner run in milliseconds; defaults to 30 s. */
  timeoutMs?: number;
}

interface ScanFinding {
  path: string;
  line: number;
  rule: string;
  severity: string;
}

interface ScanRun {
  path: string;
  line: number;
  kind: string;
}

interface ScanFile {
  path: string;
  sha256: string;
}

interface ScanResult {
  complete: boolean;
  findings: ScanFinding[];
  runs: ScanRun[];
  files: ScanFile[];
}

type ScanOutcome =
  | { complete: true; result: ScanResult; notes: string[] }
  | { complete: false; reason: string; result: ScanResult | null; notes: string[] };

interface Remembrance {
  name: string;
  /** False on the first scan under this name: nothing to compare with. */
  baseline: boolean;
  /** The earlier record could not be read; this scan replaces it. */
  unreadable: boolean;
  count: number;
  new: string[];
  changed: string[];
  removed: string[];
}

interface ScanArgs {
  target: string;
  json: boolean;
  remember: string | null;
}

// `omc skills scan <dir|file> [--json] [--remember <name>]`. Returns the usage error as a string.
function parseScanArgs(args: string[]): ScanArgs | string {
  let target: string | null = null;
  let json = false;
  let remember: string | null = null;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--json') {
      json = true;
    } else if (arg === '--remember') {
      const name = args[index + 1];
      if (name === undefined || name.startsWith('--')) return '--remember expects a name';
      if (!REMEMBER_NAME.test(name) || /^\.+$/.test(name)) {
        return `--remember expects 1-64 letters, digits, '.', '_' or '-': ${JSON.stringify(name)}`;
      }
      remember = name;
      index += 1;
    } else if (arg.startsWith('--')) {
      return `Unknown option for scan: ${arg}`;
    } else if (arg === '') {
      return 'omc skills scan needs a directory or file';
    } else if (target !== null) {
      return 'omc skills scan takes one directory or file';
    } else {
      target = arg;
    }
  }
  if (target === null) return 'omc skills scan needs a directory or file';
  return { target, json, remember };
}

function parseScanStdout(stdout: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch {
    return null;
  }
}

function isScanResult(value: unknown): value is ScanResult {
  if (typeof value !== 'object' || value === null) return false;
  const result = value as Partial<ScanResult>;
  return (
    typeof result.complete === 'boolean' &&
    Array.isArray(result.findings) &&
    Array.isArray(result.runs) &&
    Array.isArray(result.files)
  );
}

// Anything but a finished run with a complete scan result is incomplete: a timeout, a signal, another exit code, or bad output.
function runScanner(target: string, scanner: string, timeoutMs: number): ScanOutcome {
  const run = spawnSync(process.execPath, [scanner, target], {
    encoding: 'utf8',
    shell: false,
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
    maxBuffer: MAX_SCANNER_OUTPUT_BYTES,
  });
  const notes = (run.stderr ?? '').split('\n').filter((line) => line !== '');
  const incomplete = (reason: string, result: ScanResult | null = null): ScanOutcome => ({
    complete: false,
    reason,
    result,
    notes,
  });
  const error: NodeJS.ErrnoException | undefined = run.error;
  if (error) {
    if (error.code === 'ETIMEDOUT') return incomplete(`timed out after ${timeoutMs / 1000} s`);
    return incomplete(`the scanner could not finish (${error.code ?? 'error'})`);
  }
  if (run.signal) return incomplete(`the scanner was stopped by ${run.signal}`);
  if (run.status !== 0 && run.status !== 1 && run.status !== 2) return incomplete(`the scanner exited with ${run.status}`);
  const parsed = parseScanStdout(run.stdout ?? '');
  if (!isScanResult(parsed)) return incomplete('the scanner output is not a scan result');
  // The scanner exits 2 for an incomplete scan; its findings so far are still shown.
  if (run.status === 2 || !parsed.complete) return incomplete('the scanner did not read every file', parsed);
  return { complete: true, result: parsed, notes };
}

function exitCodeOf(outcome: ScanOutcome): number {
  if (!outcome.complete) return 2;
  return outcome.result.findings.some((finding) => finding.severity !== 'info') ? 1 : 0;
}

function rememberedFile(name: string): string {
  return getGlobalOmcStatePath('skill-scan', `${name}.json`);
}

// The hashes of the earlier --remember under this name. A missing record is no baseline; one that cannot be parsed is flagged.
function readRemembered(file: string): { previous: Map<string, string> | null; unreadable: boolean } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
    return { previous: null, unreadable: !missing };
  }
  const files = (parsed as { files?: unknown } | null)?.files;
  if (typeof files !== 'object' || files === null || !Object.values(files).every((hash) => typeof hash === 'string')) {
    return { previous: null, unreadable: true };
  }
  return { previous: new Map(Object.entries(files)), unreadable: false };
}

// Stores the hashes of a complete scan and returns what changed since the earlier scan under the same name.
function rememberScan(name: string, files: ScanFile[]): Remembrance {
  const { previous, unreadable } = readRemembered(rememberedFile(name));
  const sorted = files.map((entry) => [entry.path, entry.sha256] as const).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const current = new Map(sorted);
  atomicWriteJsonSync(rememberedFile(name), { version: 1, files: Object.fromEntries(sorted) });

  const remembrance: Remembrance = {
    name,
    baseline: previous !== null,
    unreadable,
    count: current.size,
    new: [],
    changed: [],
    removed: [],
  };
  if (previous === null) return remembrance;
  remembrance.new = [...current.keys()].filter((path) => !previous.has(path));
  remembrance.changed = [...current].filter(([path, hash]) => previous.has(path) && previous.get(path) !== hash).map(([path]) => path);
  remembrance.removed = [...previous.keys()].filter((path) => !current.has(path)).sort();
  return remembrance;
}

function listOf(paths: string[]): string {
  return paths.length > 0 ? paths.join(', ') : 'none';
}

function printText(outcome: ScanOutcome, remembrance: Remembrance | null): void {
  if (outcome.result) {
    console.log('Findings:');
    if (outcome.result.findings.length === 0) console.log('  none');
    for (const finding of outcome.result.findings) {
      console.log(`  ${finding.path}:${finding.line}  ${finding.severity}  ${finding.rule}`);
    }
    console.log('Can run without a prompt:');
    if (outcome.result.runs.length === 0) console.log('  none');
    for (const run of outcome.result.runs) console.log(`  ${run.path}:${run.line}  ${run.kind}`);
  }
  if (outcome.notes.length > 0) {
    console.log('Not read:');
    for (const note of outcome.notes) console.log(`  ${note}`);
  }
  if (remembrance) {
    if (remembrance.unreadable) console.log(`the earlier record under ${remembrance.name} cannot be read and is replaced`);
    if (!remembrance.baseline) {
      console.log(`remembered ${remembrance.count} files under ${remembrance.name} (first scan under this name)`);
    } else {
      console.log(`changes since the last scan under ${remembrance.name}:`);
      console.log(`  new: ${listOf(remembrance.new)}`);
      console.log(`  changed: ${listOf(remembrance.changed)}`);
      console.log(`  removed: ${listOf(remembrance.removed)}`);
    }
  }
  // Only a complete scan reaches this line; an incomplete one is reported on stderr and never reads as a clean result.
  if (outcome.complete) console.log('No findings do not prove that the package is safe.');
}

/**
 * `omc skills scan`: runs scripts/skill-scan.mjs on a foreign skill, plugin or package and prints what it found.
 * Exit 0: complete and no finding above info. Exit 1: findings. Exit 2: incomplete, which is never reported as clean.
 */
export function skillScanCommand(args: string[], options: SkillScanOptions = {}): void {
  const parsed = parseScanArgs(args);
  if (typeof parsed === 'string') {
    console.error(`[skills] ${parsed}`);
    process.exitCode = 1;
    return;
  }

  const scanner = options.scanner ?? join(getRuntimePackageRoot(), 'scripts', 'skill-scan.mjs');
  const target = resolve(options.cwd ?? process.cwd(), parsed.target);
  const outcome = runScanner(target, scanner, options.timeoutMs ?? SCAN_TIMEOUT_MS);

  let remembrance: Remembrance | null = null;
  if (parsed.remember !== null && outcome.complete) {
    try {
      remembrance = rememberScan(parsed.remember, outcome.result.files);
    } catch (error) {
      console.error(`[skills] could not store the scan: ${(error as NodeJS.ErrnoException).code ?? 'error'}`);
      process.exitCode = 1;
      return;
    }
  }

  if (parsed.json) {
    const result = outcome.result ?? { complete: false, findings: [], runs: [], files: [] };
    console.log(
      JSON.stringify(
        {
          complete: outcome.complete,
          ...(outcome.complete ? {} : { reason: outcome.reason }),
          findings: result.findings,
          runs: result.runs,
          files: result.files,
          notes: outcome.notes,
          remembered: remembrance,
        },
        null,
        2,
      ),
    );
  } else {
    printText(outcome, remembrance);
  }

  if (!outcome.complete) {
    console.error(`[skills] scan incomplete: ${outcome.reason}`);
    if (parsed.remember !== null) console.error('[skills] nothing remembered: the scan is incomplete');
  }
  process.exitCode = exitCodeOf(outcome);
}
