import { describe, expect, it } from 'vitest';
import { CLASSIFY_LIMIT, commandFamilies, discoverTotals, formatDiscover } from '../features/session-history-search/discover.js';

describe('commandFamilies', () => {
  it('names a plain command by its first word', () => {
    expect(commandFamilies('rtk git log')).toEqual(['rtk']);
    expect(commandFamilies('pwd')).toEqual(['pwd']);
  });

  it('adds the subcommand for git, npm, pnpm, cargo, go and docker', () => {
    expect(commandFamilies('git status')).toEqual(['git status']);
    expect(commandFamilies('git -C repo log --oneline')).toEqual(['git log']);
    expect(commandFamilies('npm test')).toEqual(['npm test']);
    expect(commandFamilies('docker --context prod ps')).toEqual(['docker ps']);
  });

  it('leaves out environment assignments and the wrappers of DEV_WRAPPERS', () => {
    expect(commandFamilies('FOO=1 BAR=2 nice -n 5 npm test')).toEqual(['npm test']);
    expect(commandFamilies('/usr/bin/env -i A=1 timeout 5 cargo build')).toEqual(['cargo build']);
    expect(commandFamilies('sudo -u root systemctl restart app')).toEqual(['systemctl']);
  });

  it('gives one family per segment of a joined command', () => {
    expect(commandFamilies('cd repo && git status; ls -la | wc -l')).toEqual(['cd', 'git status', 'ls', 'wc']);
  });

  it('does not split on an operator inside quotes, and leaves redirections out', () => {
    expect(commandFamilies('echo "a && b"')).toEqual(['echo']);
    expect(commandFamilies('git status >out.txt 2>&1')).toEqual(['git status']);
  });

  it('names a command with only assignments, and an unreadable text, and an empty text', () => {
    expect(commandFamilies('FOO=1')).toEqual(['(assignment)']);
    expect(commandFamilies('echo "unterminated')).toEqual(['unparsed']);
    expect(commandFamilies('')).toEqual([]);
  });

  it('prints a subcommand only as a plain word, so a URL, a path or a token with credentials stays out', () => {
    expect(commandFamilies('npm --registry https://user:TOKEN@host/ install')).toEqual(['npm install']);
    expect(commandFamilies('npm --prefix /home/u/secret-proj test')).toEqual(['npm test']);
    expect(commandFamilies('npm -w pkg run build')).toEqual(['npm run']);
    expect(commandFamilies('npm https://user:TOKEN@host/')).toEqual(['npm']);
    expect(commandFamilies('cargo +nightly build')).toEqual(['cargo']);
  });

  it('leaves the shell keywords of a loop and a conditional out of the families', () => {
    expect(commandFamilies('for f in *; do rm $f; done')).toEqual(['rm']);
    expect(commandFamilies('if test -f x; then npm test; fi')).toEqual(['test', 'npm test']);
  });

  it('gives the result bytes of a joined command to the first family that is not a state change', () => {
    const totals = discoverTotals([{ command: 'cd repo && npm test', resultBytes: 500 }], null);
    expect(totals.families).toEqual([
      { name: 'npm test', commands: 1, bytes: 500 },
      { name: 'cd', commands: 1, bytes: 0 },
    ]);
  });

  it('counts the distinct commands and the unanswered ones, and says when only the heaviest were asked', () => {
    const calls = Array.from({ length: CLASSIFY_LIMIT + 1 }, (_, index) => ({ command: `cmd-${index}`, resultBytes: index + 1 }));
    const verdicts = new Map<string, boolean | null>(
      calls.slice(0, CLASSIFY_LIMIT).map((call): [string, boolean | null] => [call.command, call.command === 'cmd-1' ? null : true]),
    );
    const totals = discoverTotals(calls, verdicts);
    expect(totals.distinct).toBe(CLASSIFY_LIMIT + 1);
    expect(totals.unanswered).toBe(1);
    const text = formatDiscover({ ...totals, sessions: 1, podagenci: { commands: 0, resultBytes: 0 } });
    expect(text).toContain(`first ${CLASSIFY_LIMIT} of ${CLASSIFY_LIMIT + 1} distinct commands asked`);
    expect(text).toContain('1 not answered by rtk');
  });
});
