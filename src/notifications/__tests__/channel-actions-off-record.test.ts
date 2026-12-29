import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setOffRecord } from '../../../scripts/lib/off-record-gate.mjs';
import { notifyOwner } from '../../mail/trigger.js';
import { messageChannelTool } from '../../mcp/channel-message-tool.js';
import { runChannelAction } from '../channel-actions.js';
import type { HttpClient, HttpResponse } from '../channel-transports.js';
import type { NotificationConfig } from '../types.js';

const TOKEN = 'abcdefghijklmnopqrstuvwxyz012345';
const config = {
  telegram: { enabled: true, botToken: '123456:TESTTOKEN', chatId: '42' },
  'discord-bot': { enabled: true, botToken: 'discord-test-token', channelId: '43' },
} as NotificationConfig;

function recordingHttp(sent: Array<{ url: string; body: string }>): HttpClient {
  return async (request): Promise<HttpResponse> => {
    sent.push({ url: request.url, body: `${String(request.body ?? '')}${String(request.bytes ?? '')}` });
    return { status: 200, body: JSON.stringify({ ok: true, id: '7', result: { message_id: 7 } }) } as HttpResponse;
  };
}

describe('chat sends in off-record sessions', () => {
  let logDir: string;

  /** Switches the session of this process off-record with the marker file the gate reads. */
  function goOffRecord(sessionId: string): void {
    expect(setOffRecord({ sessionId, offRecord: true })).toBe(true);
  }

  beforeEach(() => {
    logDir = mkdtempSync(join(tmpdir(), 'omc-channel-off-record-'));
    vi.stubEnv('OMC_OFF_RECORD', '1');
    vi.stubEnv('OMC_JEV_LOG_DIR', logDir);
    vi.stubEnv('CLAUDE_CODE_SESSION_ID', 'channel-session');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(logDir, { recursive: true, force: true });
  });

  it('refuses the reply of a mail run in an off-record session', async () => {
    goOffRecord('channel-session');
    await expect(notifyOwner('reply', 'telegram')).rejects.toThrow(/off-record/);
  });

  it('refuses send, react and upload-file in an off-record session and calls no endpoint', async () => {
    goOffRecord('channel-session');
    const sent: Array<{ url: string; body: string }> = [];
    const deps = { config, http: recordingHttp(sent) };
    await expect(runChannelAction({ action: 'send', channel: 'telegram', target: '42', message: 'hi' }, deps)).rejects.toThrow('off-record');
    await expect(runChannelAction({ action: 'react', channel: 'telegram', target: '42', messageId: '7', emoji: 'ok' }, deps)).rejects.toThrow('off-record');
    await expect(runChannelAction({ action: 'upload-file', channel: 'discord-bot', target: '43', media: 'package.json' }, deps)).rejects.toThrow('off-record');
    expect(sent).toEqual([]);
  });

  it('refuses message_channel in an off-record session', async () => {
    goOffRecord('channel-session');
    const sent: Array<{ url: string; body: string }> = [];
    const tool = messageChannelTool({ config: () => config, http: recordingHttp(sent) });
    await expect(tool.handler({ action: 'send', channel: 'telegram', target: '42', message: 'hi' })).rejects.toThrow('off-record');
    expect(sent).toEqual([]);
  });

  it('refuses a homeassistant send in an off-record session and calls no endpoint', async () => {
    vi.stubEnv('OMC_HOMEASSISTANT', '1');
    vi.stubEnv('HASS_URL', 'http://ha.example:8123');
    vi.stubEnv('HASS_TOKEN', TOKEN);
    goOffRecord('channel-session');
    const sent: Array<{ url: string; body: string }> = [];
    await expect(runChannelAction({ action: 'send', channel: 'homeassistant', message: 'door open' }, { config: null, http: recordingHttp(sent) })).rejects.toThrow('off-record');
    expect(sent).toEqual([]);
  });

  it('sends a message when only another session is off-record', async () => {
    goOffRecord('another-session');
    const sent: Array<{ url: string; body: string }> = [];
    await expect(runChannelAction({ action: 'send', channel: 'telegram', target: '42', message: 'hi' }, { config, http: recordingHttp(sent) })).resolves.toBe('sent 7');
    expect(sent.map((s) => s.url)).toEqual(['https://api.telegram.org/bot123456:TESTTOKEN/sendMessage']);
  });

  it('masks a bearer token in the text before it is sent', async () => {
    const sent: Array<{ url: string; body: string }> = [];
    await runChannelAction({ action: 'send', channel: 'telegram', target: '42', message: `use Bearer ${TOKEN} now` }, { config, http: recordingHttp(sent) });
    expect(sent).toHaveLength(1);
    expect(sent[0].body).not.toContain(TOKEN);
  });

  it('masks a bearer token in the file name of an upload', async () => {
    const sent: Array<{ url: string; body: string }> = [];
    const result = await runChannelAction(
      { action: 'upload-file', channel: 'discord-bot', target: '43', media: 'package.json', filename: `Bearer ${TOKEN}.json` },
      { config, http: recordingHttp(sent) },
    );
    expect(sent).toHaveLength(1);
    expect(sent[0].body).toContain('filename="');
    expect(sent[0].body).not.toContain(TOKEN);
    expect(result).not.toContain(TOKEN);
  });
});
