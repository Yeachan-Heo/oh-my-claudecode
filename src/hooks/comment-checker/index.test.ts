import { describe, expect, it } from 'vitest';

import { createCommentCheckerHook } from './index.js';

const commentedWrite = {
  tool_name: 'Write',
  tool_input: {
    file_path: 'src/app.ts',
    content: '// unnecessary comment\nconst x = 1;\n',
  },
};

describe('createCommentCheckerHook', () => {
  it('flags a commented write when enabled is not set', () => {
    const hook = createCommentCheckerHook();

    const result = hook.postToolUse({
      ...commentedWrite,
      session_id: 'default-on',
    });

    expect(result).toContain('COMMENT/DOCSTRING DETECTED');
  });

  it('returns null for a commented write when enabled is false', () => {
    const hook = createCommentCheckerHook({ enabled: false });

    const result = hook.postToolUse({
      ...commentedWrite,
      session_id: 'disabled',
    });

    expect(result).toBeNull();
  });

  it('does not check a clean file against a stale queued call for another file', () => {
    const hook = createCommentCheckerHook();
    const session_id = 'stale-queue';

    hook.preToolUse({
      tool_name: 'Edit',
      session_id,
      tool_input: {
        file_path: 'a.ts',
        new_string: '// bad comment\nconst a = 1;',
      },
    });

    const result = hook.postToolUse({
      tool_name: 'Edit',
      session_id,
      tool_input: { file_path: 'b.ts', new_string: 'const b = 2;' },
    });

    expect(result).toBeNull();
  });

  it('checks the queued call that matches the posted file', () => {
    const hook = createCommentCheckerHook();
    const session_id = 'matching-queue';

    hook.preToolUse({
      tool_name: 'Edit',
      session_id,
      tool_input: {
        file_path: 'a.ts',
        new_string: '// bad comment\nconst a = 1;',
      },
    });

    const result = hook.postToolUse({
      tool_name: 'Edit',
      session_id,
      tool_input: {
        file_path: 'a.ts',
        new_string: '// bad comment\nconst a = 1;',
      },
    });

    expect(result).not.toBeNull();
  });

  it('checks the newest queued call for a file, not an older one that never posted', () => {
    const hook = createCommentCheckerHook();
    const session_id = 'two-queued-same-file';

    // The first Edit is queued, then fails or is denied, so its postToolUse never runs.
    hook.preToolUse({
      tool_name: 'Edit',
      session_id,
      tool_input: {
        file_path: 'a.ts',
        new_string: '// bad comment\nconst a = 1;',
      },
    });
    hook.preToolUse({
      tool_name: 'Edit',
      session_id,
      tool_input: {
        file_path: 'a.ts',
        new_string: 'const a = 2;',
      },
    });

    const result = hook.postToolUse({
      tool_name: 'Edit',
      session_id,
      tool_input: { file_path: 'a.ts', new_string: 'const a = 2;' },
    });

    expect(result).toBeNull();
  });
});
