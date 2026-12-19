/* global console, process */
// Records one reconcile run of a PR program under .omc/state/pr-program/<id>/:
// baseline.json (last complete snapshot) and monitor.json (run counters).
// Writes are refused unless git ignores the state directory.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { assertSnapshot, diff, resultHash } from './diff-snapshot.mjs';

const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const INTERVAL_PATTERN = /^([1-9]\d*)([smhd])$/;
const UNIT_MS = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 };

export class NotIgnoredError extends Error {
  constructor(path) {
    super(`not_ignored: ${path} is not ignored by git; add .omc/ to .gitignore first`);
    this.name = 'NotIgnoredError';
    this.code = 'not_ignored';
  }
}

export function parseInterval(text) {
  const match = INTERVAL_PATTERN.exec(String(text));
  if (!match) throw new Error(`invalid interval: ${text} (use Ns, Nm, Nh or Nd)`);
  return Number(match[1]) * UNIT_MS[match[2]];
}

export function stateDirFor(root, id) {
  if (!ID_PATTERN.test(id)) throw new Error('invalid program id: use lowercase letters, digits and dashes');
  return join(root, '.omc', 'state', 'pr-program', id);
}

function assertIgnored(root, path) {
  const target = relative(root, path);
  const result = spawnSync('git', ['-C', root, 'check-ignore', '-q', '--', target], { stdio: 'ignore' });
  if (result.status !== 0) throw new NotIgnoredError(target);
}

function readJson(path) {
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
}

function writeJson(path, value) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`);
  renameSync(tmp, path);
}

export function recordRun({ root, id, current, every = null, resetBaseline = false, now = new Date() }) {
  assertSnapshot(current, 'current');
  const nextDueAt = every === null ? null : new Date(now.getTime() + parseInterval(every)).toISOString();
  const dir = stateDirFor(root, id);
  const monitorPath = join(dir, 'monitor.json');
  const baselinePath = join(dir, 'baseline.json');
  assertIgnored(root, monitorPath);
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

function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      root: { type: 'string' },
      id: { type: 'string' },
      current: { type: 'string' },
      every: { type: 'string' },
      'reset-baseline': { type: 'boolean' },
    },
    strict: true,
  });
  if (!values.id || !values.current) throw new Error('--id and --current are required');
  const { delta, report } = recordRun({
    root: values.root ?? process.cwd(),
    id: values.id,
    current: JSON.parse(readFileSync(values.current, 'utf8')),
    every: values.every ?? null,
    resetBaseline: values['reset-baseline'] === true,
  });
  // A quiet run prints nothing; it only increments consecutive_no_change.
  if (report) process.stdout.write(`${JSON.stringify(delta, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
}
