import { describe, expect, it } from 'vitest';
import { evaluateStopGate } from '../stop-gate.js';

const base = {
  report: '',
  agentType: 'oh-my-claudecode:critic',
  attempts: 0,
  abnormal: false,
  openTasks: [] as string[],
};

describe('stop gate: the reminder of owned background jobs', () => {
  it('cuts a long multibyte description to 200 bytes, ends it with ..., and keeps valid UTF-8', () => {
    const verdict = evaluateStopGate({ ...base, ownedJobs: [{ id: 't1', description: 'é'.repeat(512) }] });

    expect(verdict.decision).toBe('remind');
    const reason = verdict.decision === 'remind' ? verdict.reason : '';
    expect(reason).toContain('t1');
    expect(reason).toContain('...');
    expect(Buffer.from(reason, 'utf8').toString('utf8')).toBe(reason);
    expect(Buffer.byteLength(reason, 'utf8')).toBeLessThanOrEqual(600);
    expect(reason).not.toContain('\uFFFD');
  });

  it('lists at most the jobs that fit and says how many more there are', () => {
    const ownedJobs = Array.from({ length: 20 }, (_, index) => ({ id: `t${index}`, description: `npm run job-${index} ${'x'.repeat(60)}` }));
    const verdict = evaluateStopGate({ ...base, ownedJobs });

    expect(verdict.decision).toBe('remind');
    const reason = verdict.decision === 'remind' ? verdict.reason : '';
    expect(reason).toMatch(/and \d+ more/);
    expect(Buffer.byteLength(reason, 'utf8')).toBeLessThanOrEqual(600);
  });

  it('gives an empty owned-jobs list the same verdict as no list', () => {
    expect(evaluateStopGate({ ...base, ownedJobs: [] })).toEqual(evaluateStopGate(base));
  });
});
