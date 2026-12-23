import { describe, expect, it, vi } from 'vitest';

// The reply listener loads feishu, slack, graph and the state root at import. A plain `omc` run must not load it.
vi.mock('../../notifications/reply-listener.js', () => {
  throw new Error('the reply listener was loaded with the command module');
});

describe('omc watch command loading', () => {
  it('loads the command module without loading the reply listener', async () => {
    await expect(import('../commands/watch.js')).resolves.toHaveProperty('watchCommand');
  });
});
