import { beforeEach, describe, expect, it, vi } from 'vitest';
import { messageChannelTool } from '../../mcp/channel-message-tool.js';
import { runChannelAction } from '../channel-actions.js';
import type { HttpClient, HttpResponse } from '../channel-transports.js';
import type { NotificationConfig } from '../types.js';

const gate = vi.hoisted(() => ({ offRecord: false }));
vi.mock('../../../scripts/lib/off-record-gate.mjs', () => ({
  isOffRecordEgress: () => gate.offRecord,
}));

const TOKEN = 'abcdefghijklmnopqrstuvwxyz012345';
const config = { telegram: { enabled: true, botToken: '123456:TESTTOKEN', chatId: '42' } } as NotificationConfig;

function recordingHttp(sent: Array<{ url: string; body: string }>): HttpClient {
  return async (request): Promise<HttpResponse> => {
    sent.push({ url: request.url, body: String(request.body ?? '') });
    return { status: 200, body: JSON.stringify({ ok: true, result: { message_id: 7 } }) } as HttpResponse;
  };
}

describe('chat sends in off-record sessions', () => {
  beforeEach(() => {
    gate.offRecord = false;
  });

  it('refuses send, react and upload-file in an off-record session and calls no endpoint', async () => {
    gate.offRecord = true;
    const sent: Array<{ url: string; body: string }> = [];
    const deps = { config, http: recordingHttp(sent) };
    await expect(runChannelAction({ action: 'send', channel: 'telegram', target: '42', message: 'hi' }, deps)).rejects.toThrow('off-record');
    await expect(runChannelAction({ action: 'react', channel: 'telegram', target: '42', messageId: '7', emoji: 'ok' }, deps)).rejects.toThrow('off-record');
    await expect(runChannelAction({ action: 'upload-file', channel: 'telegram', target: '42', media: 'notes.txt' }, deps)).rejects.toThrow('off-record');
    expect(sent).toEqual([]);
  });

  it('refuses message_channel in an off-record session', async () => {
    gate.offRecord = true;
    const sent: Array<{ url: string; body: string }> = [];
    const tool = messageChannelTool({ config: () => config, http: recordingHttp(sent) });
    await expect(tool.handler({ action: 'send', channel: 'telegram', target: '42', message: 'hi' })).rejects.toThrow('off-record');
    expect(sent).toEqual([]);
  });

  it('sends a message in a normal session', async () => {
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
});
