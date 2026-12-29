import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ContextOwnershipError, MessageOwnershipError, TaskStore, toA2ATaskState } from '../tasks.js';

const CWD = '/work/project';

function storeFile(): string {
  return join(mkdtempSync(join(tmpdir(), 'a2a-tasks-')), 'tasks.json');
}

describe('task contract', () => {
  it('returns the same task for a repeated messageId and does not create a second one', () => {
    const store = new TaskStore(storeFile());
    const first = store.open({ peer: 'alpha', messageId: 'm1', cwd: CWD });
    const again = store.open({ peer: 'alpha', messageId: 'm1', cwd: CWD });
    expect(first.created).toBe(true);
    expect(again.created).toBe(false);
    expect(again.task.taskId).toBe(first.task.taskId);
  });

  it('refuses a messageId that another peer already used', () => {
    const store = new TaskStore(storeFile());
    store.open({ peer: 'alpha', messageId: 'm1', cwd: CWD });
    expect(() => store.open({ peer: 'bravo', messageId: 'm1', cwd: CWD })).toThrow(MessageOwnershipError);
  });

  it('pins a contextId to the peer that created it', () => {
    const store = new TaskStore(storeFile());
    store.open({ peer: 'alpha', messageId: 'm1', contextId: 'ctx-1', cwd: CWD });
    expect(() => store.open({ peer: 'bravo', messageId: 'm2', contextId: 'ctx-1', cwd: CWD })).toThrow(ContextOwnershipError);
    expect(store.open({ peer: 'alpha', messageId: 'm3', contextId: 'ctx-1', cwd: CWD }).created).toBe(true);
  });

  it('runs a later task of a context in the directory of the context, not in the one it arrived in', () => {
    const store = new TaskStore(storeFile());
    store.open({ peer: 'alpha', messageId: 'm1', contextId: 'ctx-1', cwd: CWD });
    const later = store.open({ peer: 'alpha', messageId: 'm2', contextId: 'ctx-1', cwd: '/elsewhere' });
    expect(later.task.cwd).toBe(CWD);
  });

  it('keeps tasks for the next store on the same file', () => {
    const file = storeFile();
    const taskId = new TaskStore(file).open({ peer: 'alpha', messageId: 'm1', cwd: CWD }).task.taskId;
    expect(new TaskStore(file).get(taskId)?.messageId).toBe('m1');
  });

  it('maps every local state and refuses an unknown one', () => {
    expect(toA2ATaskState('queued')).toBe('submitted');
    expect(toA2ATaskState('running')).toBe('working');
    expect(toA2ATaskState('input-required')).toBe('input-required');
    expect(toA2ATaskState('held')).toBe('input-required');
    expect(toA2ATaskState('done')).toBe('completed');
    expect(toA2ATaskState('cancelled')).toBe('canceled');
    expect(toA2ATaskState('failed')).toBe('failed');
    expect(() => toA2ATaskState('paused')).toThrow(/unknown task state/);
  });
});
