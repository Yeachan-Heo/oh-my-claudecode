import { describe, expect, it } from 'vitest';
import { evaluateRoleBash } from '../../scripts/lib/role-bash-guard.mjs';

describe('read-only role bash guard', () => {
  it('find with a brace-expanded -delete is refused under the readonly profile', () => {
    expect(evaluateRoleBash('find . -delete', 'readonly').ok).toBe(false);
    expect(evaluateRoleBash('find . {-delete,-print}', 'readonly').ok).toBe(false);
  });

  it('a brace group without a comma is not expanded', () => {
    expect(evaluateRoleBash('find . {-delete}', 'readonly').reason ?? '').not.toMatch(/forbidden option -delete/);
  });

  it('a brace expansion that makes too many words is refused', () => {
    expect(evaluateRoleBash(`ls ${'{a,b}'.repeat(40)}`, 'readonly').ok).toBe(false);
  });
});

describe('role bash guard: NUL bytes and shell options before -c', () => {
  it.each(['readonly', 'verify'])('refuses a command with a NUL byte under the %s profile', (profile) => {
    for (const command of ['ls\0', 'echo a\0b', 'r\0m -rf x', 'echo $\0(touch x)']) {
      const verdict = evaluateRoleBash(command, profile);
      expect(verdict.ok, JSON.stringify(command)).toBe(false);
      expect(verdict.reason, JSON.stringify(command)).toMatch(/NUL byte/);
    }
  });

  it('judges a command without a NUL byte as before', () => {
    expect(evaluateRoleBash('echo ok', 'readonly').ok).toBe(true);
    expect(evaluateRoleBash('npm test', 'verify').ok).toBe(true);
  });

  it.each([
    "bash -login -c 'rm -rf x'",
    "bash -posix -c 'rm -rf x'",
    "bash -noprofile -c 'rm -rf x'",
    "zsh -oerrexit -c 'rm -rf x'",
    "zsh -oclobber -c 'rm -rf x'",
    "bash -Ocheckwinsize -c 'rm -rf x'",
    "bash -o pipefail -c 'rm -rf x'",
    "sh -eo pipefail -c 'rm -rf x'",
  ])('verify reads the text after -c of a shell whose options come before it: %s', (command) => {
    expect(evaluateRoleBash(command, 'verify').ok).toBe(false);
  });

  it.each(["bash -login -c 'echo ok'", "zsh -oerrexit -c 'npm test'", "bash -o pipefail -c 'echo ok'"])('lets a harmless shell text with the same options through: %s', (command) => {
    expect(evaluateRoleBash(command, 'verify').ok).toBe(true);
  });
});
