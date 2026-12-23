import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { observeCommand, observerEnabled } from '../commands/observe.js';
import { readSlackProgress, runSlackAdd, slackNotice } from '../../features/chat-observer/sources/slack-add.js';
import { extractNotes } from '../../features/chat-observer/extract.js';
import { getOmcRoot } from '../../lib/worktree-paths.js';

vi.mock('../../features/chat-observer/sources/slack-add.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../features/chat-observer/sources/slack-add.js')>()),
  runSlackAdd: vi.fn(async () => 0),
}));

vi.mock('../../features/chat-observer/extract.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../features/chat-observer/extract.js')>()),
  extractNotes: vi.fn(async () => null),
}));

// A failed write waits before its next try; the test does not wait for the real delay.
vi.mock('../../features/chat-observer/constants.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../features/chat-observer/constants.js')>()),
  RETRY_BASE_MS: 1,
}));

describe('omc observe run outcomes', () => {
  let root: string;
  let errors: string[];
  let errorSpy: { mockRestore(): void };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'observe-run-'));
    errors = [];
    errorSpy = vi.spyOn(console, 'error').mockImplementation((message: unknown) => {
      errors.push(String(message));
    });
    vi.stubEnv('OMC_STATE_DIR', root);
    vi.stubEnv('OMC_OBSERVER', '1');
    process.exitCode = undefined;
  });

  afterEach(() => {
    errorSpy.mockRestore();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(root, { recursive: true, force: true });
    process.exitCode = undefined;
  });

  it('exits 1 when a replayed window was not written because the model call failed', async () => {
    vi.mocked(extractNotes).mockRejectedValue(new Error('the model call exited with code 1'));
    const file = join(root, 'chat.jsonl');
    writeFileSync(file, `${JSON.stringify({ id: 'm1', chatId: 'chat-a', chatName: 'Weekend crew', author: '+15551230001', ts: '2026-12-18T10:00:00Z', text: 'Lunch on Saturday?', kind: 'message', direct: false })}\n`);
    await observeCommand().parseAsync(['--replay', file, '--root', root], { from: 'user' });
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('not written');
  });

  it('stores the Slack progress of a window the wiki wrote, and reads nothing before that', async () => {
    vi.mocked(extractNotes).mockResolvedValue(null);
    vi.stubEnv('OMC_OBSERVER_SLACK_TOKEN', 'xoxb-test');
    const addedAt = '2026-12-20T00:00:00.000Z';
    const file = join(getOmcRoot(root), 'observer', 'slack.json');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({
      sources: [{
        name: 'Eng',
        channels: [{ id: 'C1', name: 'general' }],
        backfillDays: 30,
        addedAt,
        membersNotified: true,
        noticeSha256: createHash('sha256').update(slackNotice({ name: 'Eng', backfillDays: 30 })).digest('hex'),
      }],
    }));
    const json = (body: unknown, scopes?: string): Response => new Response(JSON.stringify(body), {
      headers: { 'content-type': 'application/json', ...(scopes ? { 'x-oauth-scopes': scopes } : {}) },
    });
    vi.stubGlobal('fetch', vi.fn(async (rawUrl: string) => {
      const method = new URL(rawUrl).pathname.replace('/api/', '');
      if (method === 'auth.test') return json({ ok: true, user: 'omc-bot' }, 'channels:history,channels:read');
      if (method === 'conversations.info') return json({ ok: true, channel: { id: 'C1', name: 'general', is_member: true } });
      if (method === 'conversations.history') {
        // Stops the run once the history is read, as Ctrl+C would.
        process.emit('SIGINT');
        return json({ ok: true, messages: [{ ts: '1797588000.000100', user: 'U1', text: 'We decided on Friday' }] });
      }
      throw new Error(`unexpected Slack method ${method}`);
    }));
    await observeCommand().parseAsync(['--source', 'slack', '--slack-source', 'Eng', '--root', root], { from: 'user' });
    expect(readSlackProgress(join(getOmcRoot(root), 'observer', 'slack-progress.json'), 'Eng', addedAt)).toEqual({ C1: { top: 1797588000000, threads: {} } });
  });
});

describe('omc observe from a subdirectory of a repository', () => {
  let repo: string;
  let sub: string;

  beforeEach(() => {
    // Without OMC_STATE_DIR the state of a repository sits in its .omc: a run from a subdirectory must write there, not in a .omc of its own.
    vi.stubEnv('OMC_STATE_DIR', '');
    vi.stubEnv('OMC_OBSERVER', '1');
    repo = realpathSync(mkdtempSync(join(tmpdir(), 'observe-repo-')));
    execFileSync('git', ['init', '-q', repo], { stdio: 'ignore' });
    sub = join(repo, 'packages', 'app');
    mkdirSync(sub, { recursive: true });
    vi.mocked(runSlackAdd).mockClear();
    process.exitCode = undefined;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    rmSync(repo, { recursive: true, force: true });
    process.exitCode = undefined;
  });

  it('writes the replayed notes and chats.json into the repository root', async () => {
    vi.mocked(extractNotes).mockResolvedValue('- Lunch on Saturday');
    const file = join(repo, 'chat.jsonl');
    writeFileSync(file, `${JSON.stringify({ id: 'm1', chatId: 'chat-a', chatName: 'Weekend crew', author: '+15551230001', ts: '2026-12-18T10:00:00Z', text: 'Lunch on Saturday?', kind: 'message', direct: false })}\n`);
    await observeCommand().parseAsync(['--replay', file, '--root', sub], { from: 'user' });
    expect(process.exitCode).toBeUndefined();
    expect(existsSync(join(getOmcRoot(repo), 'observer', 'chats.json'))).toBe(true);
    expect(existsSync(join(getOmcRoot(repo), 'wiki'))).toBe(true);
    expect(existsSync(join(sub, '.omc'))).toBe(false);
  });

  it('stores the Slack progress in the repository root, and reads the source saved there', async () => {
    vi.mocked(extractNotes).mockResolvedValue(null);
    vi.stubEnv('OMC_OBSERVER_SLACK_TOKEN', 'xoxb-test');
    const addedAt = '2026-12-20T00:00:00.000Z';
    const file = join(getOmcRoot(repo), 'observer', 'slack.json');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({
      sources: [{
        name: 'Eng',
        channels: [{ id: 'C1', name: 'general' }],
        backfillDays: 30,
        addedAt,
        membersNotified: true,
        noticeSha256: createHash('sha256').update(slackNotice({ name: 'Eng', backfillDays: 30 })).digest('hex'),
      }],
    }));
    const json = (body: unknown, scopes?: string): Response => new Response(JSON.stringify(body), {
      headers: { 'content-type': 'application/json', ...(scopes ? { 'x-oauth-scopes': scopes } : {}) },
    });
    vi.stubGlobal('fetch', vi.fn(async (rawUrl: string) => {
      const method = new URL(rawUrl).pathname.replace('/api/', '');
      if (method === 'auth.test') return json({ ok: true, user: 'omc-bot' }, 'channels:history,channels:read');
      if (method === 'conversations.info') return json({ ok: true, channel: { id: 'C1', name: 'general', is_member: true } });
      if (method === 'conversations.history') {
        // Stops the run once the history is read, as Ctrl+C would.
        process.emit('SIGINT');
        return json({ ok: true, messages: [{ ts: '1797588000.000100', user: 'U1', text: 'We decided on Friday' }] });
      }
      throw new Error(`unexpected Slack method ${method}`);
    }));
    await observeCommand().parseAsync(['--source', 'slack', '--slack-source', 'Eng', '--root', sub], { from: 'user' });
    expect(readSlackProgress(join(getOmcRoot(repo), 'observer', 'slack-progress.json'), 'Eng', addedAt)).toEqual({ C1: { top: 1797588000000, threads: {} } });
    expect(existsSync(join(sub, '.omc'))).toBe(false);
  });

  it('saves the source of slack add in the repository root', async () => {
    await observeCommand().parseAsync(['slack', 'add', '--name', 'Eng', '--channel', 'C1', '--members-notified', '--root', sub], { from: 'user' });
    expect(runSlackAdd).toHaveBeenCalledTimes(1);
    expect(vi.mocked(runSlackAdd).mock.calls[0][0]).toMatchObject({ sourcesFile: join(getOmcRoot(repo), 'observer', 'slack.json') });
    expect(existsSync(join(sub, '.omc'))).toBe(false);
  });
});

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
