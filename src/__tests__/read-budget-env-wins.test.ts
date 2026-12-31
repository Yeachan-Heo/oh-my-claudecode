import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// @ts-expect-error Local hook helper is a JS module loaded directly by the tests.
import { evaluateReadBudget } from '../../scripts/lib/read-budget-preflight.mjs';

describe('read budget preflight: OMC_READ_BUDGET=1 turns the gate on over readBudget.enabled=false', () => {
  let cwd: string;
  let stateDir: string;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'omc-read-budget-env-'));
    stateDir = join(cwd, '.state');
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  function evaluate(env: Record<string, string>): unknown {
    const file = join(cwd, 'big.ts');
    writeFileSync(file, `${Array.from({ length: 4000 }, (_, i) => `line ${i}`).join('\n')}\n`);
    return evaluateReadBudget({
      toolName: 'Read',
      toolInput: { file_path: file },
      stateDir,
      env,
      loadOmcConfig: () => ({ context: { readBudget: { enabled: false, mode: 'warn' } } }),
      cwd,
    });
  }

  it('warns on a full read of an oversized file when OMC_READ_BUDGET=1 and the config says enabled: false', () => {
    expect(evaluate({ OMC_READ_BUDGET: '1' })).toMatchObject({ decision: 'warn' });
  });

  it('stays off when the config says enabled: false and OMC_READ_BUDGET is not 1', () => {
    expect(evaluate({})).toBeNull();
    expect(evaluate({ OMC_READ_BUDGET: 'off' })).toBeNull();
  });
});
