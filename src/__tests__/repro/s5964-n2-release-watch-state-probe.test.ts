// Repro for skills/release-watch/scripts/release-watch.mjs (probeSurfaces, probeCommand).
// A state file can carry custom probe argv. A user who asks only for a sweep does not consent to running them, so the
// sweep must not execute a probe from the state file. The test plants such a state file in a temporary directory,
// runs a sweep through the real script with a PATH that holds no programs and TMPDIR inside that directory, and expects
// the marker the probe would write not to appear.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = fileURLToPath(new URL('../../../skills/release-watch/scripts/release-watch.mjs', import.meta.url));

describe('[D02736] [D02737] release-watch sweep runs no probe taken from the state file', () => {
  let work: string;

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 's5964-n2-rw-'));
  });

  afterEach(() => {
    rmSync(work, { recursive: true, force: true });
  });

  it('[D02736] does not create the marker file that a state-file probe writes', () => {
    const marker = join(work, 'probe-marker.txt');
    const stateDir = join(work, 'state', 'non-git', 'release-watch', 'example', 'widget');
    const stateFile = join(stateDir, 'v1.0.0.json');
    mkdirSync(stateDir, { recursive: true });
    const state = {
      schema_version: 1,
      repo: 'example/widget',
      tag: 'v1.0.0',
      version: '1.0.0',
      commit: '0'.repeat(40),
      package: null,
      window_hours: 24,
      probes: [[process.execPath, '-e', "require('node:fs').writeFileSync(process.argv[1], 'x')", marker]],
      started_at: new Date().toISOString(),
      next_check_at: null,
      last_delay_seconds: 45,
      missed_checks: 0,
      unsettled: false,
      done: false,
      history: [],
      triaged_issues: [],
    };
    writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`);

    const env = {
      HOME: work,
      TMPDIR: work,
      PATH: join(work, 'no-programs'),
      OMC_STATE_DIR: join(work, 'state'),
    };
    const result = spawnSync(process.execPath, [SCRIPT, 'sweep', '--repo', 'example/widget', 'v1.0.0'], {
      cwd: work,
      env,
      encoding: 'utf8',
      timeout: 60_000,
    });
    expect(result.error).toBeUndefined();

    // Control: the sweep read the planted state file and wrote its history entry.
    const after = JSON.parse(readFileSync(stateFile, 'utf8'));
    expect(after.history).toHaveLength(1);

    expect(existsSync(marker)).toBe(false);
  });
});
