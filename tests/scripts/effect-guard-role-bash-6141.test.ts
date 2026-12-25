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

/** A project whose .omc holds effect state (a rules file), so the journal is guarded. */
function setup(): { root: string; omc: string } {
  const root = join(dir, 'repo');
  const omc = join(root, '.omc');
  mkdirSync(omc, { recursive: true });
  writeFileSync(join(omc, 'effect-accept.json'), JSON.stringify([RELEASE_RULE]));
  return { root, omc };
}

function journalReason(tool: string, command: string): string | undefined {
  const { root, omc } = setup();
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
    expect(journalReason('Bash', `cd .omc/state/effects && wget --user -O- http://h/000000000001.json`)).toContain('effect journal record');
  });

  it('allows a stdout download whose unknown long option takes a plain word', () => {
    expect(journalReason('Bash', 'wget -O- --user alice http://h/x')).toBeUndefined();
  });
});

describe('role bash guard, brace sequences in unquoted words', () => {
  it.each([
    ['find . -{d..d}elete'],
    ['uniq x{1..2}'],
    ['find . -{d..d}elete -print'],
  ])('refuses %s under readonly and verify', (command) => {
    expect(evaluateRoleBash(command, 'readonly').ok, command).toBe(false);
    expect(evaluateRoleBash(command, 'verify').ok, command).toBe(false);
  });

  it.each([
    ["uniq '{1..2}'"],
    ["grep '{1..2}' a.txt"],
    ["find . -name 'x{1..2}'"],
  ])('allows the quoted %s', (command) => {
    expect(evaluateRoleBash(command, 'readonly').ok, command).toBe(true);
    expect(evaluateRoleBash(command, 'verify').ok, command).toBe(true);
  });

  it.each([['echo x{1..2}'], ['echo {1..2}'], ['printf "%s\\n" {1..2}']])('allows the echo or printf %s', (command) => {
    expect(evaluateRoleBash(command, 'readonly').ok, command).toBe(true);
    expect(evaluateRoleBash(command, 'verify').ok, command).toBe(true);
  });
});
