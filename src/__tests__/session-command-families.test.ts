import { describe, expect, it } from 'vitest';
import { commandFamilies } from '../features/session-history-search/discover.js';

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
});
