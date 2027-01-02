// Agents that Git starts serve every repository of the user. They are known by their command, also with options of Git before it.
import { describe, expect, it } from 'vitest';
import { isAgent, isWindowsAgent } from '../git-agents.js';

describe('agents that Git starts', () => {
  it.each([
    [['git', 'credential-cache--daemon', '/s'], true],
    [['/usr/bin/git', '-C', '/my repo', 'credential-cache--daemon', '/s'], true],
    [['git', '-c', 'a.b=c', '--git-dir', '/r/.git', '--no-pager', '--exec-path=/x', 'fsmonitor--daemon', 'run'], true],
    [['git', '-C', 'credential-cache--daemon', 'commit'], false],
    [['git', '--git-dir', 'fsmonitor--daemon', 'push'], false],
    [['git', 'log', '--', 'credential-cache--daemon'], false],
    [['git', '-C'], false],
    [['node', '-C', '/r', 'credential-cache--daemon'], false],
  ])('%j: %s', (command, expected) => {
    expect(isAgent(command)).toBe(expected);
  });

  it.each([
    ['git credential-cache--daemon C:\\s', true],
    ['"C:\\Program Files\\Git\\cmd\\git.exe" -C "C:\\my repo" credential-cache--daemon C:\\s', true],
    ['C:\\Program Files\\Git\\cmd\\git.exe -C C:\\r credential-cache--daemon C:\\s', true],
    ['git -c "a.b=c d" --git-dir C:\\r --no-pager --exec-path="C:\\x y" fsmonitor--daemon run', true],
    ['git -c a.b="c d" fsmonitor--daemon run', true],
    ['git -C credential-cache--daemon commit', false],
    ['git --git-dir fsmonitor--daemon push', false],
    ['git log -- credential-cache--daemon', false],
    [`git ${'-c a.b=c '.repeat(2000)}commit`, false],
  ])('on Windows, %s: %s', (commandLine, expected) => {
    const start = Date.now();
    expect(isWindowsAgent('git.exe', commandLine)).toBe(expected);
    expect(Date.now() - start).toBeLessThan(1_000);
  });
});
