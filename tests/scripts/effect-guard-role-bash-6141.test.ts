import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { evaluateEffectGuard } from '../../scripts/lib/effect-guard.mjs';
import { evaluateRoleBash } from '../../scripts/lib/role-bash-guard.mjs';

const readonly = (command: string) => evaluateRoleBash(command, 'readonly').ok;
const verify = (command: string) => evaluateRoleBash(command, 'verify').ok;

describe('brace sequences are read as the shell expands them', () => {
  it('allows ordinary read and test commands with a sequence', () => {
    expect(readonly('cat file{1..3}.txt')).toBe(true);
    expect(readonly('ls log.{1..3}')).toBe(true);
    expect(readonly('git log HEAD~{1..3}')).toBe(true);
    expect(verify('cat file{1..3}.txt')).toBe(true);
    expect(verify('git log HEAD~{1..3}')).toBe(true);
    expect(verify('pytest tests/test_{1..3}.py')).toBe(true);
  });

  it('refuses a sequence that makes an option or an extra operand', () => {
    expect(readonly('find . -{d..d}elete')).toBe(false);
    expect(verify('find . -{d..d}elete')).toBe(false);
    expect(readonly('uniq x{1..2}')).toBe(false);
    expect(readonly('uniq x{+1..2}')).toBe(false);
  });

  it('keeps the comma rules and leaves quoted braces literal', () => {
    expect(readonly('find . {-delete,-print}')).toBe(false);
    expect(readonly("grep '{1..2}' a.txt")).toBe(true);
  });
});

describe('braces next to a dollar sign and a quote', () => {
  it('refuses a rm or find -delete behind a parameter expansion with a hash mark', () => {
    expect(readonly('ls ${x:- #} && rm -rf zz')).toBe(false);
    expect(verify('ls ${x:- #} && rm -rf zz')).toBe(false);
    expect(readonly('ls ${x:- #}; find . -delete')).toBe(false);
    expect(verify('ls ${x:- #}; find . -delete')).toBe(false);
  });

  it("refuses find -{delete,-print} after a $$' quote", () => {
    expect(readonly("echo $$'\\'; find . -{delete,-print}")).toBe(false);
  });
});

describe('wget long options', () => {
  const root = mkdtempSync(join(tmpdir(), 'g6141-test-'));
  const omc = join(root, '.omc');
  mkdirSync(omc, { recursive: true });
  writeFileSync(join(omc, 'effect-accept.json'), JSON.stringify([{ tool: 'Bash', match: 'gh release create', effect_kind: 'release' }]));
  const refused = (command: string) => Boolean(evaluateEffectGuard('Bash', { command }, omc, root)?.reason);

  it('allows the long options of wget --help that take no value', () => {
    for (const flag of ['--no-proxy', '--no-verbose', '--no-clobber', '--no-parent', '--no-directories', '--no-host-directories']) {
      expect(refused(`cd .omc && wget ${flag} -qO- http://h/x`)).toBe(false);
    }
  });

  it('refuses the options that take a value and then write the file', () => {
    expect(refused('cd .omc/state/effects && wget --hsts-file -qO- http://h/000000000001.json')).toBe(true);
    expect(refused('cd .omc/state/effects && wget --max-redirect -qO- http://h/000000000001.json')).toBe(true);
  });
});
