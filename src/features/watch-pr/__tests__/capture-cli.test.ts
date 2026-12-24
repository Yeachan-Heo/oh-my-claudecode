import { describe, expect, it, vi } from 'vitest';

const hardenWindowsExeSearch = vi.hoisted(() => vi.fn());
vi.mock('../../../utils/windows-search.js', () => ({ hardenWindowsExeSearch }));

describe('capture CLI standalone entry point', () => {
  it('hardens the Windows executable search when the module is loaded', async () => {
    vi.resetModules();
    await import('../capture-cli.js');
    expect(hardenWindowsExeSearch).toHaveBeenCalledTimes(1);
  });
});
