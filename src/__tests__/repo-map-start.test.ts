import { describe, expect, it } from 'vitest';
import { refreshRepoMapInBackground } from '../../scripts/lib/repo-map-start.mjs';

// The background build is a detached child; the test records the spawn calls instead of starting one.
function recordingSpawn() {
  const calls: { command: string; args: string[]; options: Record<string, unknown> }[] = [];
  const spawnFn = (command: string, args: string[], options: Record<string, unknown>) => {
    calls.push({ command, args, options });
    return { unref() {} };
  };
  return { calls, spawnFn };
}

describe('refreshRepoMapInBackground', () => {
  it('starts exactly one detached child that builds the map for the directory', () => {
    const { calls, spawnFn } = recordingSpawn();

    const started = refreshRepoMapInBackground('/work/project', '/plugin', { env: {}, spawnFn });

    expect(started).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].options).toMatchObject({ detached: true, stdio: 'ignore' });
    expect(calls[0].args.join(' ')).toContain('/plugin/dist/tools/repo-map-tools.js');
    expect(calls[0].args.join(' ')).toContain('/work/project');
  });

  it('starts nothing inside a background child', () => {
    const { calls, spawnFn } = recordingSpawn();

    const started = refreshRepoMapInBackground('/work/project', '/plugin', {
      env: { OMC_HOOK_BACKGROUND_CHILD: '1' },
      spawnFn,
    });

    expect(started).toBe(false);
    expect(calls).toHaveLength(0);
  });
});
