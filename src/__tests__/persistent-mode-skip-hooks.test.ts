import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'persistent-mode.mjs');

describe('persistent-mode Stop hook skipped by OMC_SKIP_HOOKS', () => {
  // The skip path answers from the top level of the module, before its later declarations are reached.
  it.each(['persistent-mode', 'stop-continuation'])('releases the Stop when %s is skipped', (name) => {
    const home = mkdtempSync(join(tmpdir(), 'persistent-mode-skip-'));
    try {
      const result = spawnSync(process.execPath, [SCRIPT], {
        cwd: home,
        input: '{}',
        encoding: 'utf-8',
        env: { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), DISABLE_OMC: '', OMC_SKIP_HOOKS: name },
      });

      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout.trim())).toMatchObject({ continue: true });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
