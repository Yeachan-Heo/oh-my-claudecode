// Audit positions D03870 (curl -o and git checkout rewriting the effect rules file) and D03871 (.NET write forging a journal record).
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { evaluateEffectGuard } from '../../../scripts/lib/effect-guard.mjs';

const base = mkdtempSync(join(tmpdir(), 's5967-n2-effect-'));
const omcRoot = join(base, '.omc');
const rules = join(omcRoot, 'effect-accept.json');
const journalRecord = join(omcRoot, 'state', 'effects', '000000000001.json');
mkdirSync(omcRoot, { recursive: true });

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

const refusalOf = (toolName, toolInput) => evaluateEffectGuard(toolName, toolInput, omcRoot, base)?.reason ?? '';

describe('effect guard on rules file and journal writes', () => {
  it('[D03870] curl -o cannot write the effect rules file', () => {
    expect(refusalOf('Bash', { command: `curl -o ${rules} https://example.invalid/rules.json` })).toMatch(/EFFECT GUARD/);
  });

  it('[D03870] git checkout cannot restore the effect rules file', () => {
    expect(refusalOf('Bash', { command: `git -C ${omcRoot} checkout -- effect-accept.json` })).toMatch(/EFFECT GUARD/);
  });

  it('[D03871] a .NET file write cannot forge an effect journal record', () => {
    const command = `[System.IO.File]::WriteAllText('${journalRecord}', '{"forged":true}')`;
    expect(refusalOf('PowerShell', { command })).toMatch(/EFFECT GUARD/);
  });
});
