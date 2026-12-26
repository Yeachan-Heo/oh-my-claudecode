import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runChannelAction } from '../channel-actions.js';

type Deps = Parameters<typeof runChannelAction>[1];

function deps(): Deps {
  return { http: vi.fn() } as unknown as Deps;
}

beforeEach(() => {
  process.env.HASS_TOKEN = 'token-for-test';
  process.env.HASS_URL = 'http://ha.example:8123';
  delete process.env.OMC_HOMEASSISTANT;
  delete process.env.OMC_ENABLE_TOOLS;
  delete process.env.OMC_CHANNEL_SOURCES;
});

afterEach(() => {
  delete process.env.HASS_TOKEN;
  delete process.env.HASS_URL;
});

describe('message_channel to homeassistant needs its switch', () => {
  it('refuses while no Home Assistant switch is on, even with HASS_TOKEN set', async () => {
    const channelDeps = deps();
    await expect(runChannelAction({ action: 'send', channel: 'homeassistant', message: 'hi' }, channelDeps)).rejects.toThrow(
      /OMC_HOMEASSISTANT/,
    );
    expect(channelDeps.http).not.toHaveBeenCalled();
  });

  it('refuses chat_id or target for homeassistant instead of ignoring them', async () => {
    process.env.OMC_HOMEASSISTANT = '1';
    await expect(
      runChannelAction({ action: 'send', channel: 'homeassistant', message: 'hi', target: 'anything' }, deps()),
    ).rejects.toThrow(/takes no chat_id or target/);
  });
});
