/* global console, process */
// Records one reconcile run of a PR program under <omc root>/state/pr-program/<id>/:
// baseline.json (last complete snapshot) and monitor.json (run counters).
// The omc root comes from resolveOmcStateRoot, the same resolver as the other skill scripts.
// Writes are refused when the state directory is inside a git repository that does not ignore it.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { resolveOmcStateRoot } from '../../../scripts/lib/state-root.mjs';
import { hardenWindowsExeSearch } from '../../../scripts/lib/windows-search.mjs';
import { assertSnapshot, diff, resultHash } from './diff-snapshot.mjs';

hardenWindowsExeSearch();

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const INTERVAL_PATTERN = /^([1-9]\d*)([smhd])$/;
const UNIT_MS = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

export class NotIgnoredError extends Error {
  constructor(path) {
    super(`not_ignored: ${path} is inside a git repository that does not ignore it; add its state directory to that repository's .gitignore first`);
    this.name = 'NotIgnoredError';
    this.code = 'not_ignored';
  }
}

export function parseInterval(text) {
  const match = INTERVAL_PATTERN.exec(String(text));
  if (!match) throw new Error(`invalid interval: ${text} (use Ns, Nm, Nh or Nd)`);
  return Number(match[1]) * UNIT_MS[match[2]];
}

export function stateDirFor(omcRoot, id) {
  if (!ID_PATTERN.test(id)) throw new Error('invalid program id: use lowercase letters, digits and dashes');
  return join(omcRoot, 'state', 'pr-program', id);
}

function nearestExistingDir(path) {
  let cursor = path;
  while (!existsSync(cursor) && dirname(cursor) !== cursor) cursor = dirname(cursor);
  return cursor;
}

// git decides ignores in the repository that contains the state directory. A directory outside every work tree
// (OMC_STATE_DIR, a workspace without a repository, ~/.omc) is never committed, so there is nothing to ignore.
function assertIgnored(path) {
  const base = nearestExistingDir(dirname(path));
  const env = { ...process.env, LC_ALL: 'C' };
  const probe = spawnSync('git', ['-C', base, 'rev-parse', '--is-inside-work-tree'], { encoding: 'utf8', env });
  if (probe.error) throw new Error(`git is needed to check that ${path} is ignored: ${probe.error.message}`);
  if (probe.status === 128 && /not a git repository/.test(probe.stderr)) return;
  if (probe.status !== 0) throw new Error(`git rev-parse failed in ${base}: ${probe.stderr.trim()}`);
  if (probe.stdout.trim() !== 'true') return;
  const target = relative(base, path);
  const check = spawnSync('git', ['-C', base, 'check-ignore', '-q', '--', target], { stdio: 'ignore', env });
  if (check.status === 0) return;
  if (check.status === 1) throw new NotIgnoredError(path);
  throw new Error(`git check-ignore failed in ${base} (exit ${check.status})`);
}

function readJson(path) {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
}

function writeJson(path, value) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
}

export async function recordRun({ root, id, current, every = null, resetBaseline = false, now = new Date() }) {
  assertSnapshot(current, 'current');
  const nextDueAt = every === null ? null : new Date(now.getTime() + parseInterval(every)).toISOString();
  const omcRoot = await resolveOmcStateRoot(root);
  const dir = stateDirFor(omcRoot, id);
  const monitorPath = join(dir, 'monitor.json');
  const baselinePath = join(dir, 'baseline.json');
  assertIgnored(monitorPath);
  mkdirSync(dir, { recursive: true });
  if (resetBaseline) rmSync(baselinePath, { force: true });

  const delta = diff(readJson(baselinePath), current);
  if (delta.baselineAdvance) writeJson(baselinePath, current);

  const materialChange = delta.material.length > 0 || delta.scopeChanged;
  const monitorBefore = readJson(monitorPath);
  const monitor = {
    last_checked_at: now.toISOString(),
    next_due_at: nextDueAt,
    result_hash: resultHash(current),
    consecutive_no_change: materialChange ? 0 : (monitorBefore?.consecutive_no_change ?? 0) + 1,
    material_change: materialChange,
  };
  writeJson(monitorPath, monitor);
  return { delta, monitor, report: materialChange };
}

async function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      root: { type: 'string' },
      id: { type: 'string' },
      current: { type: 'string' },
      every: { type: 'string' },
      'reset-baseline': { type: 'boolean' },
      'print-state-dir': { type: 'boolean' },
    },
    strict: true,
  });
  const root = values.root ?? process.cwd();
  // The skill asks for the state directory first, so current.json is written where the monitor reads it.
  if (values['print-state-dir']) {
    if (!values.id) throw new Error('--id is required');
    process.stdout.write(`${stateDirFor(await resolveOmcStateRoot(root), values.id)}\n`);
    return;
  }
  if (!values.id || !values.current) throw new Error('--id and --current are required');
  const { delta, report } = await recordRun({
    root,
    id: values.id,
    current: JSON.parse(readFileSync(values.current, 'utf8')),
    every: values.every ?? null,
    resetBaseline: values['reset-baseline'] === true,
  });
  // A quiet run prints nothing; it only increments consecutive_no_change.
  if (report) process.stdout.write(`${JSON.stringify(delta, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exit(1);
  });
}
