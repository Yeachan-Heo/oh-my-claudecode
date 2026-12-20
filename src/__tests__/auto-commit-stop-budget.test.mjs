// The Stop hook that commits the turn is killed by run.cjs at its hook timeout. The git commit inside it must give up before
// that, so the failure cleanup (unstaging the turn's files) and the notice still run.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as autoCommit from '../../scripts/lib/auto-commit.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('turn commit inside the Stop hook budget', () => {
  it('gives the git commit less time than the Stop auto-commit hook timeout', () => {
    const hooks = JSON.parse(readFileSync(join(ROOT, 'hooks', 'hooks.json'), 'utf8'));
    const entries = hooks.hooks.Stop.flatMap((group) => group.hooks);
    const entry = entries.find((hook) => hook.args?.some((arg) => arg.endsWith('/scripts/auto-commit.mjs')));
    expect(entry).toBeDefined();
    expect(autoCommit.COMMIT_TIMEOUT_MS).toBeGreaterThan(0);
    expect(autoCommit.COMMIT_TIMEOUT_MS).toBeLessThanOrEqual((entry.timeout - 2) * 1000);
  });
});
