import { describe, expect, it } from 'vitest';
import { explicitWorkerRole } from '../scaling.js';

describe('explicitWorkerRole (scale-up role for OMC_TEAM_ROLE)', () => {
  it('takes the role the first owned task names, normalized as the start path does', () => {
    expect(explicitWorkerRole([{ role: 'quality-reviewer' }, { role: 'executor' }])).toBe('code-reviewer');
    expect(explicitWorkerRole([{ role: 'executor' }])).toBe('executor');
  });

  it('gives no role for a task that names none', () => {
    expect(explicitWorkerRole([{ role: undefined }])).toBeUndefined();
    expect(explicitWorkerRole([])).toBeUndefined();
  });

  it('gives no role when the first task names a role outside the canonical set', () => {
    expect(explicitWorkerRole([{ role: 'my-custom-role' }])).toBeUndefined();
  });

  it('gives no role from a later task when the first task names none', () => {
    expect(explicitWorkerRole([{}, { role: 'executor' }])).toBeUndefined();
  });
});
