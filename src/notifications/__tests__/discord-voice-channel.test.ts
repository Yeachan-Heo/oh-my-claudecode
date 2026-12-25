import { afterEach, describe, expect, it, vi } from 'vitest';

const discord = vi.hoisted(() => ({
  discordVoiceEnabled: vi.fn(() => true),
  discordVoiceConfigFromEnv: vi.fn((_env: unknown, _ids: unknown, _token: unknown) => ({ channels: [] as string[] })),
  productionDeps: vi.fn(() => ({ marker: 'production', log: (_message: string) => {} })),
  startDiscordVoice: vi.fn(async (_config: unknown, _deps: unknown): Promise<unknown> => null),
}));
vi.mock('../../meetings/discord-voice.js', () => discord);

import { startDiscordVoiceChannel } from '../reply-listener.js';

const on = { OMC_MEETINGS: '1', OMC_DISCORD_VOICE: '1' };
type StartDeps = { marker: string; log: (message: string) => void };

afterEach(() => {
  vi.clearAllMocks();
});

describe('startDiscordVoiceChannel', () => {
  it('starts the channel with the token, the allow-list and a logger that reaches the daemon log', async () => {
    const session = { connections: () => [], stop: () => {} };
    discord.startDiscordVoice.mockResolvedValueOnce(session);
    const logged: string[] = [];
    const result = await startDiscordVoiceChannel('bot-token', ['42'], on, (message) => logged.push(message));

    expect(result).toBe(session);
    expect(discord.discordVoiceConfigFromEnv).toHaveBeenCalledWith(on, ['42'], 'bot-token');
    const deps = (discord.startDiscordVoice.mock.calls[0] as unknown as [unknown, StartDeps])[1];
    expect(deps.marker).toBe('production');
    deps.log('speech recognition failed');
    expect(logged).toEqual(['speech recognition failed']);
  });

  it('does not start without the token or with either switch unset', async () => {
    expect(await startDiscordVoiceChannel('bot-token', [], { OMC_MEETINGS: '1' }, () => {})).toBeNull();
    expect(await startDiscordVoiceChannel('bot-token', [], { OMC_DISCORD_VOICE: '1' }, () => {})).toBeNull();
    expect(await startDiscordVoiceChannel(undefined, [], on, () => {})).toBeNull();
    expect(discord.discordVoiceConfigFromEnv).not.toHaveBeenCalled();
    expect(discord.startDiscordVoice).not.toHaveBeenCalled();
  });

  it('stays off when the module reports the channel disabled', async () => {
    discord.discordVoiceEnabled.mockReturnValueOnce(false);
    expect(await startDiscordVoiceChannel('bot-token', [], on, () => {})).toBeNull();
    expect(discord.startDiscordVoice).not.toHaveBeenCalled();
  });

  it('logs a failed start and resolves null, so the poll loop goes on', async () => {
    discord.startDiscordVoice.mockRejectedValueOnce(new Error('gateway refused'));
    const logged: string[] = [];
    expect(await startDiscordVoiceChannel('bot-token', [], on, (message) => logged.push(message))).toBeNull();
    expect(logged).toEqual(['WARN: Discord voice channel not started: gateway refused']);
  });
});
