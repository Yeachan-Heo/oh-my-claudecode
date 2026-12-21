import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sendKnock } from '../client.js';
import { startA2aServer, type A2aCore } from '../server.js';
import { readTrust } from '../trust.js';
import { makePeer, rpc, trust } from './support.js';

const ON = { OMC_A2A: '1' };

describe('A2A server contract', () => {
  let server: { url: string; close(): Promise<void> } | undefined;
  let core: ReturnType<typeof vi.fn>;
  let alpha: ReturnType<typeof makePeer>;
  let charlie: ReturnType<typeof makePeer>;
  let bravo: ReturnType<typeof makePeer>;

  beforeEach(async () => {
    alpha = makePeer('alpha');
    bravo = makePeer('bravo');
    charlie = makePeer('charlie');
    trust(bravo.dir, [
      { peer: alpha, name: 'alpha', status: 'accepted' },
      { peer: charlie, name: 'charlie', status: 'accepted' },
    ]);
    core = vi.fn(async () => ({ text: '42' }));
    server = await startA2aServer({ stateDir: bravo.dir, core: core as A2aCore, env: ON, port: 0 });
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  it('runs the core once for a repeated messageId and returns the same task', async () => {
    const params = { message: { messageId: 'm1', parts: [{ kind: 'text', text: 'ile to 6*7?' }] } };
    const first = await rpc(server!.url, alpha.dir, 'SendMessage', params);
    const again = await rpc(server!.url, alpha.dir, 'SendMessage', params);
    expect(first.json.result.id).toBe(again.json.result.id);
    expect(first.json.result.status.state).toBe('completed');
    expect(first.json.result.reply).toBe('42');
    expect(core).toHaveBeenCalledTimes(1);
  });

  it('serves the legacy method name the same way', async () => {
    const params = { message: { messageId: 'legacy', parts: [{ kind: 'text', text: 'ile to 6*7?' }] } };
    const legacy = await rpc(server!.url, alpha.dir, 'message/send', params);
    expect(legacy.json.result.status.state).toBe('completed');
  });

  it('refuses a contextId that another peer created', async () => {
    const mine = { message: { messageId: 'c1', contextId: 'ctx-1', parts: [{ kind: 'text', text: 'hi' }] } };
    await rpc(server!.url, alpha.dir, 'SendMessage', mine);
    const theirs = { message: { messageId: 'c2', contextId: 'ctx-1', parts: [{ kind: 'text', text: 'hi' }] } };
    const refused = await rpc(server!.url, charlie.dir, 'SendMessage', theirs);
    expect(refused.json.error?.message).toMatch(/contextId/);
    expect(core).toHaveBeenCalledTimes(1);
  });

  it('answers a peer that is not accepted with 403 and runs nothing', async () => {
    const stranger = makePeer('delta');
    const params = { message: { messageId: 'x', parts: [{ kind: 'text', text: 'hi' }] } };
    const refused = await rpc(server!.url, stranger.dir, 'SendMessage', params);
    expect(refused.status).toBe(403);
    expect(core).not.toHaveBeenCalled();
  });

  it('reports input-required when the core asks for an owner decision', async () => {
    core.mockResolvedValueOnce({ text: 'approve?', inputRequired: true });
    const params = { message: { messageId: 'ask', parts: [{ kind: 'text', text: 'run it' }] } };
    const sent = await rpc(server!.url, alpha.dir, 'SendMessage', params);
    expect(sent.json.result.status.state).toBe('input-required');
    const fetched = await rpc(server!.url, alpha.dir, 'GetTask', { id: sent.json.result.id });
    expect(fetched.json.result.status.state).toBe('input-required');
    expect(fetched.json.result.id).toBe(sent.json.result.id);
  });

  it('refuses to cancel a task that is done', async () => {
    const params = { message: { messageId: 'done', parts: [{ kind: 'text', text: 'hi' }] } };
    const done = await rpc(server!.url, alpha.dir, 'SendMessage', params);
    const refused = await rpc(server!.url, alpha.dir, 'CancelTask', { id: done.json.result.id });
    expect(refused.json.error?.message).toMatch(/not cancelable/);
  });

  it('keeps a knock from an unknown instance as one pending peer until it is accepted', async () => {
    const stranger = makePeer('delta');
    const address = server!.url;
    expect(await sendKnock({ stateDir: stranger.dir, address, env: ON })).toBe('pending');
    expect(await sendKnock({ stateDir: stranger.dir, address, env: ON })).toBe('pending');
    const kept = readTrust(bravo.dir).peers.filter((peer) => peer.name === 'delta');
    expect(kept.map((peer) => peer.status)).toEqual(['pending']);
    const refused = await rpc(server!.url, stranger.dir, 'SendMessage', { message: { messageId: 'p', parts: [] } });
    expect(refused.status).toBe(403);
  });

  it('refuses to start while OMC_A2A is off', async () => {
    await expect(startA2aServer({ stateDir: bravo.dir, core: core as A2aCore, env: {}, port: 0 })).rejects.toThrow(/OMC_A2A=1/);
  });

  it('refuses to bind an address other than loopback', async () => {
    await expect(
      startA2aServer({ stateDir: bravo.dir, core: core as A2aCore, env: ON, port: 0, host: '0.0.0.0' }),
    ).rejects.toThrow(/loopback/);
  });
});
