import { describe, expect, it } from 'vitest';
import { guardrailsVerdict } from '../../scripts/git-guardrails.mjs';

// The output of echo or printf is fed to bash, which reads its escapes; the guard must read them as bash does.
const fedToBash = (form: string) => ({
  tool_name: 'Bash',
  tool_input: { command: `${form} | bash` },
  cwd: process.cwd(),
});

const REFUSED = [
  String.raw`echo -e '\u0067it reset --hard'`,
  String.raw`echo -e '\U00000067it reset --hard'`,
  String.raw`printf '\u0067it reset --hard'`,
  String.raw`printf '\U00000067it reset --hard'`,
  String.raw`printf '%b' '\u0067it reset --hard'`,
  String.raw`printf '%b' '\U00000067it reset --hard'`,
  String.raw`echo -e 'git reset --hard\c'`,
  String.raw`echo -e 'git reset --hard\cjunk'`,
  String.raw`echo -e '\u0067it reset --hard\c'`,
  String.raw`printf '%b' 'git reset --hard\c'`,
  String.raw`printf '%b' '\x67it reset --hard'`,
  String.raw`printf '\147it reset --hard'`,
  String.raw`echo -e '\0147it reset --hard'`,
  String.raw`printf 'git reset --hard\c'`,
];

const ALLOWED = [
  String.raw`echo -e '\u0067it status'`,
  String.raw`echo -e 'git status\c'`,
  String.raw`echo -e 'a\c' 'b'`,
  String.raw`printf '%b' 'git status\c'`,
  String.raw`printf '\147it status'`,
  String.raw`echo -e '\u0067\u0069t status'`,
  String.raw`printf '%b' '\U00000067it status'`,
];

describe('git guardrails read the escapes of echo and printf as bash does', () => {
  it.each(REFUSED)('refuses %s fed to bash', async (form) => {
    expect((await guardrailsVerdict(fedToBash(form)))?.deny).toBeTruthy();
  });

  it.each(ALLOWED)('allows %s fed to bash', async (form) => {
    expect((await guardrailsVerdict(fedToBash(form)))?.deny).toBeFalsy();
  });
});
