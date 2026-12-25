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

describe('brace sequences in the words an option, a command name or a git option reads', () => {
  it('refuses a sequence that becomes an option once the comma groups are expanded', () => {
    for (const cmd of [
      'find . {,-}{d..d}elete', 'find . {x,-}delet{e..e}', 'find . {.,-}delet{e..e}', 'find . {,}-{d..d}elete',
      'find . -{d..d}elete', 'find . -del{e..e}te', 'find . {-,-}-del{e..e}te', 'find . {,-}-del{e..e}te',
      'find . {-,}{d..d}elete', 'find . {-dele,-prin}t{e..e}',
    ]) {
      expect(readonly(cmd)).toBe(false);
      expect(verify(cmd)).toBe(false);
    }
  });

  it('refuses a sequence in a git option, after the comma groups are expanded', () => {
    for (const cmd of [
      'git diff --out{p..p}ut=x', 'git log --outpu{t..t}=x', 'git show --outpu{t..t}=x',
      'git diff {,-}-output={a..a}', 'git diff {--output=x,}', 'git diff --{o..o}utput=x',
    ]) {
      expect(readonly(cmd)).toBe(false);
      expect(verify(cmd)).toBe(false);
    }
  });

  it('refuses a sequence in a sort option (readonly) and in a command name (both profiles)', () => {
    expect(readonly('sort a {x,-}-outpu{t..t}=x')).toBe(false);
    expect(readonly('{r..r}m -rf x')).toBe(false);
    expect(verify('{r..r}m -rf x')).toBe(false);
  });

  it('refuses a sequence that makes an operand of uniq, and allows the sequences of paths and revisions', () => {
    expect(readonly('uniq x{+1..2}')).toBe(false);
    expect(readonly('uniq x{1..+3}')).toBe(false);
    expect(readonly('uniq x{1..3..+1}')).toBe(false);
    expect(verify('uniq x{1..2}')).toBe(true);
    expect(readonly('git diff {a,b}.txt')).toBe(true);
    expect(verify('git log HEAD~{1..3}')).toBe(true);
    expect(verify('pytest tests/test_{1..3}.py')).toBe(true);
  });
});

describe('git global options read before brace expansion', () => {
  it('refuses a list in a global option or in the subcommand, in both profiles', () => {
    for (const cmd of [
      "git -C '{.,status}' push", "git -C '{.,log}' commit -m x", "git -C'{.,status}' push", "git --namespace '{status,x}' push",
      'git --namespace status push', 'git --super-prefix status push', 'git {status,x} push', 'git {--output=x,} log',
    ]) {
      expect(readonly(cmd)).toBe(false);
      expect(verify(cmd)).toBe(false);
    }
  });

  it('refuses a global option that sets the config, the exec path or a git directory, in both forms', () => {
    for (const cmd of ['git -c core.pager=x log', 'git --config-env=core.pager=X log', 'git --exec-path=/tmp log', 'git --git-dir=x log', 'git --git-dir x log', 'git --work-tree=x log']) {
      expect(readonly(cmd)).toBe(false);
      expect(verify(cmd)).toBe(false);
    }
  });

  it('allows a directory, a value in the same word, and the expanded lists after the subcommand', () => {
    for (const cmd of ['git -C dir status', 'git --namespace=x log', 'git --no-pager log', 'git diff {a,b}.txt', 'git log HEAD~{1..3}']) {
      expect(readonly(cmd)).toBe(true);
      expect(verify(cmd)).toBe(true);
    }
  });
});
