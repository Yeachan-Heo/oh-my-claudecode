// Build mode only: `npm run build` writes bridge/cli.cjs. The bundled CLI imports refine.ts, which imports scripts/rubric-score.mjs at load.
// When the bundle is the entry script, the rubric module's entry guard must stay false: otherwise the rubric CLI runs on the omc arguments.
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();
const bundle = join(root, 'bridge', 'cli.cjs');

describe.runIf(existsSync(bundle))('bundled CLI does not run the rubric CLI', () => {
  it('prints nothing from rubric-score when the bundle is the entry script', () => {
    const result = spawnSync(process.execPath, [bundle, '--help'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 120_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stderr).not.toContain('rubric-score');
    expect(result.stdout).not.toContain('rubric-score');
  });
});
