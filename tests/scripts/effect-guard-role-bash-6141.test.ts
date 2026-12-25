import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { evaluateEffectGuard } from '../../scripts/lib/effect-guard.mjs';
import { evaluateRoleBash } from '../../scripts/lib/role-bash-guard.mjs';

const RELEASE_RULE = { tool: 'Bash', match: 'gh release create', effect_kind: 'release' };
const RECORD = '.omc/state/effects/000000000001.json';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'guard-6141-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** The refusal reason of the effect guard for a command, in a project whose .omc holds a rules file (so the journal is guarded). */
function journalReason(tool: string, command: string): string | undefined {
  const root = join(dir, 'repo');
  const omc = join(root, '.omc');
  mkdirSync(omc, { recursive: true });
  writeFileSync(join(omc, 'effect-accept.json'), JSON.stringify([RELEASE_RULE]));
  return evaluateEffectGuard(tool, { command }, omc, root)?.reason;
}

describe('effect guard, .NET writes with a quoted type name', () => {
  it.each([
    [`New-Object 'System.IO.StreamWriter' '${RECORD}'`],
    [`New-Object "System.IO.StreamWriter" "${RECORD}"`],
    [`New-Object -TypeName 'System.IO.StreamWriter' -ArgumentList '${RECORD}'`],
    [`New-Object -TypeName "System.IO.StreamWriter" -ArgumentList "${RECORD}"`],
    [`New-Object System.IO.StreamWriter '${RECORD}'`],
  ])('refuses %s', (command) => {
    expect(journalReason('PowerShell', command), command).toContain('effect journal record');
  });

  it.each([
    [`New-Object 'System.Collections.Generic.List[string]' '${RECORD}'`],
    [`New-Object System.Collections.Generic.List[string] '${RECORD}'`],
  ])('allows %s', (command) => {
    expect(journalReason('PowerShell', command), command).toBeUndefined();
  });
});

describe('effect guard, pwsh by full path or behind command', () => {
  it.each([
    [`/usr/bin/pwsh -c "[IO.File]::WriteAllText('${RECORD}','x')"`],
    [`command pwsh -c "[IO.File]::WriteAllText('${RECORD}','x')"`],
    [`command -p pwsh -c "[IO.File]::WriteAllText('${RECORD}','x')"`],
  ])('refuses %s', (command) => {
    expect(journalReason('Bash', command), command).toContain('effect journal record');
  });

  it.each([
    [`/usr/bin/pwsh -c "Get-Content '${RECORD}'"`],
    [`command pwsh -c "Get-Content '${RECORD}'"`],
  ])('allows %s', (command) => {
    expect(journalReason('Bash', command), command).toBeUndefined();
  });
});

describe('effect guard, git restore with a value option and a short cluster', () => {
  it.each([
    [`git restore -sREBASE_HEAD ${RECORD}`],
    [`git restore -sS ${RECORD}`],
    [`git restore -sHEAD:S ${RECORD}`],
  ])('refuses %s', (command) => {
    expect(journalReason('Bash', command), command).toContain('effect journal record');
  });

  it('allows a restore of a source file whose tree-ish holds an S', () => {
    expect(journalReason('Bash', 'git restore -sREBASE_HEAD src/a.ts')).toBeUndefined();
  });
});

describe('effect guard, wget with an unknown long option before a dash word', () => {
  it('refuses a stdout download after an unknown long option that may take the dash word', () => {
    expect(journalReason('Bash', 'cd .omc/state/effects && wget --bogus-option -O- http://h/000000000001.json')).toContain('effect journal record');
    expect(journalReason('Bash', 'cd .omc/state/effects && wget --user -O- http://h/000000000001.json')).toContain('effect journal record');
  });

  it('allows a stdout download whose long option takes a plain word', () => {
    expect(journalReason('Bash', 'wget -O- --user alice http://h/x')).toBeUndefined();
  });

  it.each([
    ['cd .omc && wget --no-proxy -qO- http://h/x'],
    ['cd .omc && wget --no-cookies -qO- http://h/x'],
    ['cd .omc && wget --no-check-certificate -O- http://h/x'],
    ['cd .omc && wget --https-only --mirror -qO- http://h/x'],
  ])('allows %s: a listed flag takes no value', (command) => {
    expect(journalReason('Bash', command), command).toBeUndefined();
  });
});

describe('role bash guard, brace sequences in unquoted words', () => {
  it.each([['find . -{d..d}elete'], ['find . -{d..d}elete -print'], ['find . -{d..d}elete x']])('refuses %s under readonly and verify', (command) => {
    expect(evaluateRoleBash(command, 'readonly').ok, command).toBe(false);
    expect(evaluateRoleBash(command, 'verify').ok, command).toBe(false);
  });

  it('refuses uniq x{1..2} under readonly, where uniq takes one operand', () => {
    expect(evaluateRoleBash('uniq x{1..2}', 'readonly').ok).toBe(false);
  });

  it.each([['ls x{-01..2}'], ['ls x{1..3..0}'], ['ls x{1..99999}']])('refuses %s, a sequence this guard does not read', (command) => {
    expect(evaluateRoleBash(command, 'readonly').ok, command).toBe(false);
    expect(evaluateRoleBash(command, 'verify').ok, command).toBe(false);
  });

  it.each([
    ['cat file{1..3}.txt'],
    ['ls log.{1..3}'],
    ['git log HEAD~{1..3}'],
    ['grep x {a..c}.txt'],
    ['wc -l file{01..03}'],
    ['echo x{1..2}'],
    ['ls x{5..1}'],
    ['ls x{a..c}'],
    ['ls {a..5}'],
    ['ls {1..}'],
    ['grep \\{1..2\\} a.txt'],
  ])('allows %s under readonly and verify', (command) => {
    expect(evaluateRoleBash(command, 'readonly').ok, command).toBe(true);
    expect(evaluateRoleBash(command, 'verify').ok, command).toBe(true);
  });

  it('allows pytest tests/test_{1..3}.py under verify, and refuses it under readonly (pytest is not read-only)', () => {
    expect(evaluateRoleBash('pytest tests/test_{1..3}.py', 'verify').ok).toBe(true);
    expect(evaluateRoleBash('pytest tests/test_{1..3}.py', 'readonly').ok).toBe(false);
  });

  it.each([["uniq '{1..2}'"], ["grep '{1..2}' a.txt"], ["find . -name 'x{1..2}'"], ["find . '{-delete,-print}'"]])(
    'allows the quoted %s: quoted braces are not expanded',
    (command) => {
      expect(evaluateRoleBash(command, 'readonly').ok, command).toBe(true);
    },
  );

  it('still refuses a brace list that expands to -delete', () => {
    expect(evaluateRoleBash('find . -{delete,}', 'readonly').ok).toBe(false);
  });
});
