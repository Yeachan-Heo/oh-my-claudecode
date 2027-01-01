import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCheckpoint } from '../../features/checkpoint/index.js';
import { checkpointCommand } from '../checkpoint.js';

vi.mock('../../features/checkpoint/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../features/checkpoint/index.js')>();
  return { ...actual, createCheckpoint: vi.fn(() => 'abc123def456') };
});

describe('omc checkpoint create', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.mocked(createCheckpoint).mockClear();
  });

  it('gives the snapshot the time limit of the background warm-up', async () => {
    vi.stubEnv('OMC_AUTO_CHECKPOINT', '');
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await checkpointCommand().parseAsync(['node', 'checkpoint', 'create']);
    } finally {
      log.mockRestore();
    }

    expect(createCheckpoint).toHaveBeenCalledWith(process.cwd(), 'manual', { gitTimeoutMs: 300_000, shadowFallback: false });
  });
});
