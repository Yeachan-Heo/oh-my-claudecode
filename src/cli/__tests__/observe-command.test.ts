import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { observeCommand, observerEnabled } from '../commands/observe.js';
import { runSlackAdd } from '../../features/chat-observer/sources/slack-add.js';

vi.mock('../../features/chat-observer/sources/slack-add.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../features/chat-observer/sources/slack-add.js')>()),
  runSlackAdd: vi.fn(async () => 0),
}));

describe('omc observe switch', () => {
  it('is off by default', () => {
    expect(observerEnabled({})).toBe(false);
  });

  it('turns on only when OMC_OBSERVER is exactly 1', () => {
    expect(observerEnabled({ OMC_OBSERVER: '1' })).toBe(true);
    expect(observerEnabled({ OMC_OBSERVER: '0' })).toBe(false);
    expect(observerEnabled({ OMC_OBSERVER: 'true' })).toBe(false);
  });
});

describe('omc observe slack add options', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'observe-command-'));
    // A non-git root under the temp dir has no state of its own: its state goes to the home directory. Pin the state
    // root to the test root so the source file is checked where --root points.
    vi.stubEnv('OMC_STATE_DIR', root);
    vi.stubEnv('OMC_OBSERVER', '1');
    vi.mocked(runSlackAdd).mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  it('hands --dry-run, --members-notified and --root given after `slack add` to slack add, not to observe', async () => {
    await observeCommand().parseAsync(
      ['slack', 'add', '--name', 'Eng', '--channel', 'C1', '--dry-run', '--members-notified', '--root', root],
      { from: 'user' },
    );
    expect(runSlackAdd).toHaveBeenCalledTimes(1);
    expect(vi.mocked(runSlackAdd).mock.calls[0][0]).toMatchObject({
      name: 'Eng',
      channelIds: ['C1'],
      dryRun: true,
      membersNotified: true,
      sourcesFile: expect.stringContaining(root),
    });
  });
});
