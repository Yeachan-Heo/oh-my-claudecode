import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { channelCommand } from '../commands/channel.js';
import { observeContact } from '../../notifications/observed-contacts.js';

describe('omc channel directory', () => {
  let dir: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-channel-directory-'));
    for (const key of ['OMC_HOME', 'OMC_CHANNELS_OPS']) saved[key] = process.env[key];
    process.env.OMC_HOME = dir;
    process.env.OMC_CHANNELS_OPS = '1';
    process.exitCode = undefined;
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    process.exitCode = undefined;
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('lists the group chat the reply listener observed, without message text', async () => {
    observeContact({ platform: 'telegram', kind: 'group', chatId: '-1', userId: '42', label: 'Ala' });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await channelCommand().parseAsync(['directory', 'groups', '--json'], { from: 'user' });

    const entries = JSON.parse(String(log.mock.calls[0][0])) as Array<Record<string, unknown>>;
    expect(entries).toEqual([expect.objectContaining({ platform: 'telegram', chatId: '-1' })]);
    expect(JSON.stringify(entries)).not.toMatch(/text|content/);
  });

  it('keeps peers and groups apart', async () => {
    observeContact({ platform: 'telegram', kind: 'peer', chatId: '42' });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});

    await channelCommand().parseAsync(['directory', 'groups', '--json'], { from: 'user' });
    expect(JSON.parse(String(log.mock.calls[0][0]))).toEqual([]);

    await channelCommand().parseAsync(['directory', 'peers', '--json'], { from: 'user' });
    const peers = JSON.parse(String(log.mock.calls[1][0])) as Array<{ chatId: string }>;
    expect(peers.map((peer) => peer.chatId)).toEqual(['42']);
  });

  it('refuses unless OMC_CHANNELS_OPS=1', async () => {
    delete process.env.OMC_CHANNELS_OPS;
    await channelCommand().parseAsync(['directory', 'peers'], { from: 'user' });
    expect(process.exitCode).toBe(1);
  });
});
