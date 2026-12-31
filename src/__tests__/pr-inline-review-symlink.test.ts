// pr-inline-review.mjs must run its main when it is started through a symbolic link: Node keeps the link in
// process.argv[1] and gives import.meta.url the real path. Without usage arguments the script prints its usage and exits 1.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'skills', 'interrogate', 'scripts', 'pr-inline-review.mjs');

describe('pr-inline-review.mjs started through a symbolic link', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pr-inline-link-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it.skipIf(process.platform === 'win32')('runs main and prints the usage when invoked through a link', () => {
    const link = join(dir, 'pr-inline-review.mjs');
    symlinkSync(SCRIPT, link);

    const run = spawnSync(process.execPath, [link], {
      encoding: 'utf8',
      env: { ...process.env, HOME: dir, USERPROFILE: dir },
    });

    expect(run.status).toBe(1);
    expect(run.stderr).toContain('usage: pr-inline-review.mjs');
  });
});
