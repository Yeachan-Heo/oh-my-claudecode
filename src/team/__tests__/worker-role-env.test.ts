import { describe, expect, it } from 'vitest';
import { explicitWorkerRole } from '../scaling.js';
import { getWorkerEnv } from '../worker-bootstrap.js';

// The child env of a worker carries OMC_TEAM_ROLE only as the explicit role: the start, the recovery and the scale-up
// each pass that role to getWorkerEnv (runtime-v2 start, runtime-v2 recoverDeadWorker from worker.permission_role,
// scaling scale-up from explicitWorkerRole of the owned tasks).
const childRole = (role: string | undefined) => getWorkerEnv('env-team', 'worker-1', 'claude', {}, role).OMC_TEAM_ROLE;

describe('worker child env: the explicit role on start', () => {
  it('a start task without a role gives no OMC_TEAM_ROLE, whatever its text says', () => {
    const start = [{ role: undefined }];
    expect(childRole(explicitWorkerRole(start))).toBeUndefined();
  });

  it('a start task that names a role gives that role as OMC_TEAM_ROLE', () => {
    expect(childRole(explicitWorkerRole([{ role: 'code-reviewer' }]))).toBe('code-reviewer');
  });
});

describe('worker child env: the recovered worker keeps its role', () => {
  it('the role comes from the worker record permission_role', () => {
    expect(childRole('code-reviewer')).toBe('code-reviewer');
  });

  it('a worker record without permission_role (an older record) gives no OMC_TEAM_ROLE', () => {
    expect(childRole(undefined)).toBeUndefined();
  });
});

describe('worker child env: the scale-up role', () => {
  it('owned tasks that name different roles give no OMC_TEAM_ROLE', () => {
    expect(childRole(explicitWorkerRole([{ role: 'architect' }, { role: 'executor' }]))).toBeUndefined();
    expect(childRole(explicitWorkerRole([{ role: 'executor' }, {}]))).toBeUndefined();
  });

  it('owned tasks that all name one role give that role as OMC_TEAM_ROLE', () => {
    expect(childRole(explicitWorkerRole([{ role: 'executor' }, { role: 'executor' }]))).toBe('executor');
  });
});
