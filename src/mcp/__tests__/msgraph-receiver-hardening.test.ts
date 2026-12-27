import { describe, expect, it, vi } from 'vitest';
import { type MsgraphReceiverConfig, readReceiverConfig, startReceiver } from '../sources/msgraph.js';

const config: MsgraphReceiverConfig = {
  clientState: 'state-1',
  acceptedResources: ['communications/*'],
  allowedCidrs: [],
  bind: '127.0.0.1',
  port: 0,
  path: '/msgraph',
  maxBodyBytes: 1024 * 1024,
};

function batch(id: string): string {
  return JSON.stringify({
    value: [{ id, resource: "users/USER-1/onlineMeetings('M')/transcripts('T')", changeType: 'created', clientState: 'state-1' }],
  });
}

describe('receiver answers 5xx when a notification cannot be taken', () => {
  it('answers 500 and forgets the id when the handler rejects, so the redelivery is taken', async () => {
    let failNext = true;
    const onNotification = vi.fn(async () => {
      if (failNext) {
        failNext = false;
        throw new Error('disk full');
      }
    });
    const receiver = await startReceiver({ config, onNotification, onLifecycle: vi.fn() });
    try {
      const url = `http://127.0.0.1:${receiver.port}/msgraph`;
      const headers = { 'Content-Type': 'application/json' };
      expect((await fetch(url, { method: 'POST', headers, body: batch('n-1') })).status).toBe(500);
      expect((await fetch(url, { method: 'POST', headers, body: batch('n-1') })).status).toBe(202);
      expect(onNotification).toHaveBeenCalledTimes(2);
    } finally {
      await receiver.close();
    }
  });
});

describe('readReceiverConfig refuses an allowed-peer entry with an empty prefix', () => {
  it('names the entry that ends in a slash', () => {
    expect(() =>
      readReceiverConfig({
        OMC_MSGRAPH_CLIENT_STATE: 'state-1',
        OMC_MSGRAPH_ACCEPTED_RESOURCES: 'communications/*',
        OMC_MSGRAPH_PORT: '8080',
        OMC_MSGRAPH_BIND: '0.0.0.0',
        OMC_MSGRAPH_ALLOWED_CIDRS: '20.190.0.0/',
      }),
    ).toThrow('20.190.0.0/');
  });
});
