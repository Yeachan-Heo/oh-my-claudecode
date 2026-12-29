import { describe, expect, it } from 'vitest';
import { explicitWorkerRole } from '../scaling.js';

describe('explicitWorkerRole (the one rule for OMC_TEAM_ROLE and the permission profile)', () => {
  it('gives the role when every owned task names the same role, normalized as the start path does', () => {
    expect(explicitWorkerRole([{ role: 'quality-reviewer' }, { role: 'reviewer' }])).toBe('code-reviewer');
    expect(explicitWorkerRole([{ role: 'executor' }])).toBe('executor');
  });

  it('gives no role for a task that names none', () => {
    expect(explicitWorkerRole([{ role: undefined }])).toBeUndefined();
    expect(explicitWorkerRole([])).toBeUndefined();
  });

  it('gives no role when the first task names a role outside the canonical set', () => {
    expect(explicitWorkerRole([{ role: 'my-custom-role' }])).toBeUndefined();
  });

  it('gives no role when a later task names none, in either order', () => {
    expect(explicitWorkerRole([{}, { role: 'executor' }])).toBeUndefined();
    expect(explicitWorkerRole([{ role: 'executor' }, {}])).toBeUndefined();
  });

  it('gives no role for mixed explicit roles, so the hook and the read profile agree', () => {
    expect(explicitWorkerRole([{ role: 'architect' }, { role: 'executor' }])).toBeUndefined();
    expect(explicitWorkerRole([{ role: 'executor' }, { role: 'architect' }])).toBeUndefined();
  });
});
