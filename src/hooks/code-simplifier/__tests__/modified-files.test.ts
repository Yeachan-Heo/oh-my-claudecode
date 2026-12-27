import { describe, it, expect, vi, beforeEach } from 'vitest';

const { execFileSyncMock } = vi.hoisted(() => ({ execFileSyncMock: vi.fn() }));

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  execFileSync: execFileSyncMock,
}));

import { getModifiedFiles } from '../index.js';

describe('getModifiedFiles', () => {
  beforeEach(() => {
    execFileSyncMock.mockReset();
  });

  it('asks git for files that still exist (--diff-filter=d) and for unquoted paths (core.quotepath=false)', () => {
    execFileSyncMock.mockReturnValue('src/a.ts\n');
    getModifiedFiles('/repo');
    expect(execFileSyncMock).toHaveBeenCalledWith(
      'git',
      ['-c', 'core.quotepath=false', 'diff', 'HEAD', '--name-only', '--diff-filter=d'],
      expect.objectContaining({ cwd: '/repo' }),
    );
  });

  it('keeps a non-ASCII TypeScript path that git prints unquoted', () => {
    // git quotes non-ASCII paths unless core.quotepath=false is passed; the mock mirrors that.
    execFileSyncMock.mockImplementation((_cmd: string, args: string[]) =>
      args.includes('core.quotepath=false')
        ? 'src/café.ts\nsrc/notes.md\n'
        : '"src/caf\\303\\251.ts"\n"src/notes.md"\n',
    );
    expect(getModifiedFiles('/repo')).toEqual(['src/café.ts']);
  });
});
