import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// @ts-expect-error Local hook helper is a JS module loaded directly by the tests.
import { evaluateReadBudget } from '../../scripts/lib/read-budget-preflight.mjs';

describe('read budget preflight: a bare cat of a quoted path with a space', () => {
  let cwd: string;
  let stateDir: string;

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'omc-read-budget-quoted-'));
    stateDir = join(cwd, '.state');
    writeFileSync(join(cwd, 'my file.txt'), `${Array.from({ length: 2000 }, (_, i) => `line ${i}`).join('\n')}\n`);
    writeFileSync(join(cwd, 'plain.txt'), `${Array.from({ length: 2000 }, (_, i) => `line ${i}`).join('\n')}\n`);
    writeFileSync(join(cwd, 'my "file".txt'), `${Array.from({ length: 2000 }, (_, i) => `line ${i}`).join('\n')}\n`);
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
  });

  function evaluateBash(command: string) {
    return evaluateReadBudget({
      toolName: 'Bash',
      toolInput: { command },
      stateDir,
      env: {},
      loadOmcConfig: () => ({ context: { readBudget: { mode: 'deny', maxLines: 1500, maxBytes: 45000 } } }),
      cwd,
    });
  }

  it('blocks a double-quoted cat of a file whose name contains a space', () => {
    expect(evaluateBash('cat "my file.txt"')?.decision).toBe('block');
  });

  it('blocks a single-quoted cat of a file whose name contains a space', () => {
    expect(evaluateBash("cat 'my file.txt'")?.decision).toBe('block');
  });

  it('blocks a backslash-escaped cat of a file whose name contains a space', () => {
    expect(evaluateBash('cat my\\ file.txt')?.decision).toBe('block');
  });

  it('still blocks a double-quoted cat of a plain file name', () => {
    expect(evaluateBash('cat "plain.txt"')?.decision).toBe('block');
  });

  it('blocks a double-quoted cat whose file name holds escaped double quotes', () => {
    expect(evaluateBash('cat "my \\"file\\".txt"')?.decision).toBe('block');
  });

  it('does not budget a bare cat with two words, an unclosed quote or a trailing backslash', () => {
    expect(evaluateBash('cat my file.txt')?.decision ?? null).toBeNull();
    expect(evaluateBash('cat "my file.txt" plain.txt')?.decision ?? null).toBeNull();
    expect(evaluateBash('cat "my file.txt')?.decision ?? null).toBeNull();
    expect(evaluateBash('cat plain.txt\\')?.decision ?? null).toBeNull();
  });
});
