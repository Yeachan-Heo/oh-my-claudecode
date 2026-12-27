import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createRecoveryHook, handleRecovery } from '../index.js';
import { handleContextWindowRecovery } from '../context-window.js';
import { handleEditErrorRecovery } from '../edit-error.js';
import { handleSessionRecovery } from '../session-recovery.js';

// The three handlers are replaced with stubs that never attempt recovery, so
// the tests only observe whether the dispatcher calls them. No storage is touched.
vi.mock('../context-window.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../context-window.js')>()),
  handleContextWindowRecovery: vi.fn(() => ({ attempted: false, success: false })),
}));

vi.mock('../session-recovery.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../session-recovery.js')>()),
  handleSessionRecovery: vi.fn(async () => ({ attempted: false, success: false })),
}));

vi.mock('../edit-error.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../edit-error.js')>()),
  handleEditErrorRecovery: vi.fn(() => ({ attempted: false, success: false })),
}));

const tokenLimitError = 'prompt is too long: 210000 tokens > 200000 maximum';
const thinkingError = 'thinking is disabled and cannot contain thinking blocks';
const editError = 'old_string not found';

describe('recovery config enable flags', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('runs every recovery branch when no config is given', async () => {
    await handleRecovery({ sessionId: 'sess-flags', error: tokenLimitError });
    await handleRecovery({ sessionId: 'sess-flags', error: thinkingError });
    await handleRecovery({ sessionId: 'sess-flags', toolName: 'Edit', toolOutput: editError });

    expect(handleContextWindowRecovery).toHaveBeenCalled();
    expect(handleSessionRecovery).toHaveBeenCalled();
    expect(handleEditErrorRecovery).toHaveBeenCalled();
  });

  it('skips context window recovery when contextWindowRecovery is false', async () => {
    await handleRecovery({
      sessionId: 'sess-flags',
      error: tokenLimitError,
      config: { contextWindowRecovery: false },
    });

    expect(handleContextWindowRecovery).not.toHaveBeenCalled();
  });

  it('skips session recovery when sessionRecovery is false', async () => {
    await handleRecovery({
      sessionId: 'sess-flags',
      error: thinkingError,
      config: { sessionRecovery: false },
    });

    expect(handleSessionRecovery).not.toHaveBeenCalled();
  });

  it('skips edit error recovery when editErrorRecovery is false', async () => {
    await handleRecovery({
      sessionId: 'sess-flags',
      toolName: 'Edit',
      toolOutput: editError,
      config: { editErrorRecovery: false },
    });

    expect(handleEditErrorRecovery).not.toHaveBeenCalled();
  });

  it('skips edit error recovery in the post-tool hook when editErrorRecovery is false', () => {
    const hook = createRecoveryHook({ editErrorRecovery: false });
    const result = hook.afterToolExecute({ tool: 'Edit', output: editError, sessionId: 'sess-flags' });

    expect(handleEditErrorRecovery).not.toHaveBeenCalled();
    expect(result).toEqual({ output: editError });
  });

  it('keeps edit error recovery in the post-tool hook when the flag is absent', () => {
    const hook = createRecoveryHook();
    hook.afterToolExecute({ tool: 'Edit', output: editError, sessionId: 'sess-flags' });

    expect(handleEditErrorRecovery).toHaveBeenCalledTimes(1);
  });
});
