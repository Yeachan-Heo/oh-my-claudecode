#!/usr/bin/env node
/* global console, process */
/**
 * Owner probe for the beads SessionStart hook (scripts/beads-prime.mjs). It calls the real bd CLI, so it needs bd on PATH
 * and is not part of the test suite. It works in a temporary project and a temporary HOME; it reads and writes no file of
 * the user.
 *
 *   node scripts/beads-live-check.mjs
 *
 * Prints one JSON line: the bd version, whether `bd prime --hook-json` answered with a SessionStart additionalContext, its
 * length, and the reason when it did not. Exit code 0 when the hook output is usable, 1 otherwise.
 */
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const TIMEOUT_MS = 60_000;
const sandbox = mkdtempSync(join(tmpdir(), 'omc-beads-live-check-'));
const home = join(sandbox, 'home');
const project = join(sandbox, 'project');
const report = { version: null, ok: false, primeChars: 0, reason: null };

try {
  mkdirSync(home);
  mkdirSync(project);
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  // BEADS_DIR and BEADS_DB would point bd at the owner's own database, so they are removed.
  for (const key of Object.keys(env)) if (key.startsWith('BEADS_')) delete env[key];
  const version = spawnSync('bd', ['--version'], { encoding: 'utf8', env, timeout: TIMEOUT_MS });
  if (version.error) {
    report.reason = version.error.code === 'ENOENT' ? 'bd is not on PATH' : version.error.message;
  } else {
    report.version = version.stdout.trim();
    spawnSync('git', ['init', '-q'], { cwd: project, env, timeout: TIMEOUT_MS });
    const init = spawnSync('bd', ['init', '--quiet'], { cwd: project, env, encoding: 'utf8', timeout: TIMEOUT_MS });
    if (init.status !== 0) {
      report.reason = `bd init exited with code ${init.status}`;
    } else {
      const prime = spawnSync('bd', ['prime', '--hook-json'], { cwd: project, env, encoding: 'utf8', timeout: TIMEOUT_MS });
      let output = null;
      try {
        output = JSON.parse(prime.stdout).hookSpecificOutput;
      } catch {
        output = null;
      }
      const text = output?.hookEventName === 'SessionStart' ? output.additionalContext : undefined;
      if (typeof text === 'string' && text.length > 0) {
        report.ok = true;
        report.primeChars = text.length;
      } else {
        report.reason = `bd prime exited with code ${prime.status} and gave no SessionStart additionalContext`;
      }
    }
  }
} finally {
  rmSync(sandbox, { recursive: true, force: true });
}

console.log(JSON.stringify(report));
process.exitCode = report.ok ? 0 : 1;
