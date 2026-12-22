import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { observeCommand, observerEnabled } from '../commands/observe.js';
import { runSlackAdd, slackNotice } from '../../features/chat-observer/sources/slack-add.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';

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
      sourcesFile: join(getOmcRoot(root), 'observer', 'slack.json'),
    });
  });

  it('refuses --dry-run or --root given before `slack add`, and saves nothing', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      for (const parentArgs of [['--dry-run'], ['--root', root]]) {
        process.exitCode = undefined;
        await observeCommand().parseAsync([...parentArgs, 'slack', 'add', '--name', 'Eng', '--channel', 'C1', '--members-notified'], { from: 'user' });
        expect(process.exitCode).toBe(2);
      }
      expect(runSlackAdd).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
      process.exitCode = undefined;
    }
  });
});

describe('omc observe refusals before any read or network call (06.6)', () => {
  let errors: string[];
  let errorSpy: { mockRestore(): void };

  beforeEach(() => {
    errors = [];
    errorSpy = vi.spyOn(console, 'error').mockImplementation((message: unknown) => {
      errors.push(String(message));
    });
    vi.mocked(runSlackAdd).mockClear();
  });

  afterEach(() => {
    errorSpy.mockRestore();
    vi.unstubAllEnvs();
    process.exitCode = undefined;
  });

  it.each([
    ['--replay', ['--replay', 'chat.jsonl']],
    ['--source imessage', ['--source', 'imessage']],
    ['--source slack', ['--source', 'slack', '--slack-source', 'Eng']],
    ['setup imessage', ['setup', 'imessage']],
    ['slack add', ['slack', 'add', '--name', 'Eng', '--channel', 'C1', '--members-notified']],
  ])('%s exits 2 unless OMC_OBSERVER is exactly 1', async (_label, args) => {
    for (const value of ['', '0', 'true']) {
      vi.stubEnv('OMC_OBSERVER', value);
      process.exitCode = undefined;
      errors.length = 0;
      await observeCommand().parseAsync(args, { from: 'user' });
      expect(process.exitCode).toBe(2);
      expect(errors.join('\n')).toContain('OMC_OBSERVER=1');
    }
    expect(runSlackAdd).not.toHaveBeenCalled();
  });

  it('refuses --dry-run with a live source before it reads anything', async () => {
    vi.stubEnv('OMC_OBSERVER', '1');
    await observeCommand().parseAsync(['--source', 'imessage', '--dry-run'], { from: 'user' });
    expect(process.exitCode).toBe(2);
    expect(errors.join('\n')).toContain('--dry-run works only with --replay');
  });

  it('refuses a saved Slack source that is not confirmed, whose notice does not match, or whose addedAt is not a date', async () => {
    const root = mkdtempSync(join(tmpdir(), 'observe-slack-'));
    vi.stubEnv('OMC_STATE_DIR', root);
    vi.stubEnv('OMC_OBSERVER', '1');
    vi.stubEnv('OMC_OBSERVER_SLACK_TOKEN', 'xoxb-test');
    const file = join(getOmcRoot(root), 'observer', 'slack.json');
    const write = (record: Record<string, unknown>): void => {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify({ sources: [record] }));
    };
    const base = { name: 'Eng', channels: [{ id: 'C1', name: 'eng' }], backfillDays: 30, addedAt: '2026-12-01T00:00:00.000Z' };
    const sha = createHash('sha256').update(slackNotice({ name: 'Eng', backfillDays: 30 })).digest('hex');
    const run = async (): Promise<void> => {
      process.exitCode = undefined;
      errors.length = 0;
      await observeCommand().parseAsync(['--source', 'slack', '--slack-source', 'Eng', '--root', root], { from: 'user' });
    };

    try {
      write({ ...base, membersNotified: false, noticeSha256: sha });
      await run();
      expect(process.exitCode).toBe(1);
      expect(errors.join('\n')).toContain('--members-notified');

      write({ ...base, membersNotified: true, noticeSha256: '0'.repeat(64) });
      await run();
      expect(process.exitCode).toBe(1);
      expect(errors.join('\n')).toContain('does not match its saved notice');

      write({ ...base, addedAt: 'not a date', membersNotified: true, noticeSha256: sha });
      await run();
      expect(process.exitCode).toBe(1);
      expect(errors.join('\n')).toContain('valid addedAt');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
