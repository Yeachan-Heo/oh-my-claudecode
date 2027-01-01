import { describe, expect, it, vi } from 'vitest';
import { resolveWorkerPermission } from '../worker-permissions.js';

// The worker's folder is resolved with `path.resolve`. A drive path resolves the Windows way and a POSIX path the POSIX way on any
// host, so this test reproduces a Windows state root on Linux and macOS too, and a POSIX root on Windows. Any other path keeps the
// host's resolution.
vi.mock('path', async (importOriginal) => {
  const actual = await importOriginal<typeof import('path')>();
  const resolve = (...segments: string[]): string => {
    const first = segments[0] ?? '';
    if (/^[A-Za-z]:[\\/]/.test(first)) return actual.win32.resolve(...segments);
    if (first.startsWith('/')) return actual.posix.resolve(...segments);
    return actual.resolve(...segments);
  };
  return { ...actual, resolve };
});

const GUARDED_ENV: NodeJS.ProcessEnv = {
  OMC_TEAM_WORKER_PERMISSIONS: 'guarded',
  // An empty plugin root makes resolveOmcCliPrefix return the `omc` binary, so the rules are deterministic.
  CLAUDE_PLUGIN_ROOT: '',
};

/** The Edit rules of a read-role Claude worker whose protocol folder is under `stateRoot`. */
function editRules(stateRoot: string): string[] {
  const permission = resolveWorkerPermission({
    agentType: 'claude',
    role: 'architect',
    workerName: 'w',
    cwd: '/tmp',
    stateRoot,
    env: GUARDED_ENV,
  });
  return permission.flags.filter((flag) => flag.startsWith('Edit('));
}

describe('read-role worker Edit rule for its protocol folder', () => {
  it('names a drive path in the absolute form and keeps a POSIX path in the same form', () => {
    expect(editRules('C:\\omc\\state')).toEqual(['Edit(//c/omc/state/workers/w/**)']);
    expect(editRules('/srv/omc/state')).toEqual(['Edit(//srv/omc/state/workers/w/**)']);
  });
});
