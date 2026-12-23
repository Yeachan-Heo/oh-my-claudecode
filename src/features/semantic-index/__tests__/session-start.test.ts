import { describe, expect, it } from 'vitest';
import { SEMANTIC_INDEX_BUILD_FLAG, startSemanticIndexBuild } from '../../../../scripts/lib/semantic-index-start.mjs';

/** A spawn stand-in that records its call and returns a child that accepts `on` and `unref`. */
function fakeSpawn() {
  const calls: Array<{ command: string; args: string[]; options: Record<string, unknown> }> = [];
  const spawn = (command: string, args: string[], options: Record<string, unknown>) => {
    calls.push({ command, args, options });
    return { on: () => undefined, unref: () => undefined };
  };
  return { calls, spawn };
}

describe('startSemanticIndexBuild', () => {
  it('starts no process while OMC_SEMANTIC_INDEX is not 1', () => {
    const { calls, spawn } = fakeSpawn();

    expect(startSemanticIndexBuild('/work/project', { env: {}, script: '/plugin/scripts/session-start.mjs', spawn })).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('starts no process while OMC_DISABLE_TOOLS names the semantic group', () => {
    const { calls, spawn } = fakeSpawn();
    const env = { OMC_SEMANTIC_INDEX: '1', OMC_DISABLE_TOOLS: 'semantic' };

    expect(startSemanticIndexBuild('/work/project', { env, script: '/plugin/scripts/session-start.mjs', spawn })).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('starts no process inside a background child, so the build does not start another one', () => {
    const { calls, spawn } = fakeSpawn();
    const env = { OMC_SEMANTIC_INDEX: '1', OMC_HOOK_BACKGROUND_CHILD: '1' };

    expect(startSemanticIndexBuild('/work/project', { env, script: '/plugin/scripts/session-start.mjs', spawn })).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it('starts one detached child running the build flag for the project, with the background mark', () => {
    const { calls, spawn } = fakeSpawn();
    const env = { OMC_SEMANTIC_INDEX: '1' };

    expect(
      startSemanticIndexBuild('/work/project', { env, execPath: '/usr/bin/node', script: '/plugin/scripts/session-start.mjs', spawn }),
    ).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].command).toBe('/usr/bin/node');
    expect(calls[0].args).toEqual(['/plugin/scripts/session-start.mjs', SEMANTIC_INDEX_BUILD_FLAG, '/work/project']);
    expect(calls[0].options).toMatchObject({ detached: true, stdio: 'ignore' });
    expect((calls[0].options.env as Record<string, string>).OMC_HOOK_BACKGROUND_CHILD).toBe('1');
  });

  it('reports false when the process cannot be started, and does not throw', () => {
    const spawn = () => {
      throw new Error('spawn failed');
    };

    expect(startSemanticIndexBuild('/work/project', { env: { OMC_SEMANTIC_INDEX: '1' }, script: 'x', spawn })).toBe(false);
  });
});
