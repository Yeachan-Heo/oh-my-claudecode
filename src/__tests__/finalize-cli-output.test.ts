import { afterAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finalizeCheck, finalizeInit } from '../cli/commands/finalize.js';

const TMP = mkdtempSync(join(tmpdir(), 'omc-finalize-cli-'));

afterAll(() => {
  rmSync(TMP, { recursive: true, force: true });
});

function projectDir(name: string): string {
  const dir = join(TMP, name);
  mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  return dir;
}

describe('omc finalize init strips control characters from the package.json read error', () => {
  it('prints the read error as one line without control characters', () => {
    const cwd = projectDir('init-control');
    writeFileSync(join(cwd, 'package.json'), '{"scripts": \u0007}');
    const lines: string[] = [];
    expect(finalizeInit({ cwd, out: (line) => lines.push(line) })).toBe(1);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('cannot be read');
    expect(lines[0]).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
  });
});

describe('omc finalize check with a bad --lanes list and --json', () => {
  it('prints a BLOCKED verdict with the unknown lane as its reason', () => {
    const cwd = projectDir('check-unknown-lane');
    const lines: string[] = [];
    expect(finalizeCheck({ cwd, lanes: ['units'], json: true, out: (line) => lines.push(line) })).toBe(1);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toEqual({
      verdict: 'BLOCKED',
      reasons: ['unknown lane units; use unit, types-lint, qa, code-review, architect-review.'],
      missing: [],
    });
  });

  it('prints a BLOCKED verdict with the empty-list reason for --lanes with no lane', () => {
    const cwd = projectDir('check-empty-lanes');
    const lines: string[] = [];
    expect(finalizeCheck({ cwd, lanes: [], json: true, out: (line) => lines.push(line) })).toBe(1);
    expect(JSON.parse(lines.join('\n'))).toEqual({
      verdict: 'BLOCKED',
      reasons: ['--lanes needs at least one lane name.'],
      missing: [],
    });
  });
});
