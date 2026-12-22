import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { confirmedOwnedJobs, type HostBackgroundTask, type OwnedTask } from '../owned-jobs.js';

const sha = (command: string) => createHash('sha256').update(command).digest('hex');

describe('confirmedOwnedJobs', () => {
  it('confirms two shell jobs with the same command as two different host jobs', () => {
    const owned: OwnedTask[] = [
      { type: 'shell', description: 'npm run watch', command_sha256: sha('npm run watch') },
      { type: 'shell', description: 'npm run watch', command_sha256: sha('npm run watch') },
    ];
    const host: HostBackgroundTask[] = [
      { id: 'b1', type: 'shell', status: 'running', command: 'npm run watch' },
      { id: 'b2', type: 'shell', status: 'running', command: 'npm run watch' },
    ];

    expect(confirmedOwnedJobs(owned, host).map((job) => job.id)).toEqual(['b1', 'b2']);
  });

  it('matches a long shell command by its hash, not by the bounded description', () => {
    const command = `curl ${'x'.repeat(1000)}`;
    const owned: OwnedTask[] = [{ type: 'shell', description: command.slice(0, 200), command_sha256: sha(command) }];
    const host: HostBackgroundTask[] = [{ id: 'b9', type: 'shell', status: 'running', command }];

    expect(confirmedOwnedJobs(owned, host).map((job) => job.id)).toEqual(['b9']);
  });

  it('confirms a task job by the tool-use id the host lists it under', () => {
    const owned: OwnedTask[] = [{ id: 't9', type: 'task', description: 'index repo' }];
    const host: HostBackgroundTask[] = [{ id: 't9', type: 'task', status: 'running' }];

    expect(confirmedOwnedJobs(owned, host).map((job) => job.id)).toEqual(['t9']);
  });

  it('does not confirm a task job whose id the host does not list', () => {
    const owned: OwnedTask[] = [{ id: 't9', type: 'task', description: 'index repo' }];
    const host: HostBackgroundTask[] = [{ id: 'a7f3', type: 'agent', status: 'running' }];

    expect(confirmedOwnedJobs(owned, host)).toEqual([]);
  });

  it('ignores a host job that is not running', () => {
    const owned: OwnedTask[] = [{ type: 'shell', description: 'npm run watch', command_sha256: sha('npm run watch') }];
    const host: HostBackgroundTask[] = [{ id: 'b1', type: 'shell', status: 'completed', command: 'npm run watch' }];

    expect(confirmedOwnedJobs(owned, host)).toEqual([]);
  });
});
