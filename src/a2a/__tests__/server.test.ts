import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sendKnock } from '../client.js';
import { claudeCore, sessionIdFor } from '../core.js';
import { A2A_PATH, signedHeaders, verifyReply } from '../request-sig.js';
import { startA2aServer, type A2aCore } from '../server.js';
import { tasksFileOf } from '../tasks.js';
import { readIdentity, readTrust, writeTrust } from '../trust.js';
import { makePeer, rpc, settle, trust } from './support.js';

const ON = { OMC_A2A: '1' };
const text = (value: string) => ({ kind: 'text', text: value });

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

  it('accepts a message at once as working, completes it, and returns the same task for a repeated messageId', async () => {
    const params = { message: { messageId: 'm1', parts: [text('ile to 6*7?')] } };
    const first = await rpc(server!.url, alpha.dir, 'SendMessage', params, bravo.publicKey);
    expect(first.json.result.status.state).toBe('working');
    const done = await settle(server!.url, alpha.dir, first.json.result.id, bravo.publicKey);
    expect(done.json.result.status.state).toBe('completed');
    expect(done.json.result.reply).toBe('42');
    const again = await rpc(server!.url, alpha.dir, 'SendMessage', params, bravo.publicKey);
    expect(again.json.result.id).toBe(first.json.result.id);
    expect(core).toHaveBeenCalledTimes(1);
  });

  it('answers 413 to a body over the limit, on a live socket', async () => {
    const response = await fetch(`${server!.url}${A2A_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: 'x'.repeat(1024 * 1024 + 1),
    });
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ error: 'body-too-large' });
  });

  it('serves the legacy method name the same way', async () => {
    const legacy = await rpc(
      server!.url,
      alpha.dir,
      'message/send',
      { message: { messageId: 'legacy', parts: [text('ile to 6*7?')] } },
      bravo.publicKey,
    );
    const done = await settle(server!.url, alpha.dir, legacy.json.result.id, bravo.publicKey);
    expect(done.json.result.status.state).toBe('completed');
  });

  it('hands the core the context, and resumes that context on the next turn', async () => {
    const first = await rpc(
      server!.url,
      alpha.dir,
      'SendMessage',
      { message: { messageId: 't1', contextId: 'd1b9f2a3-4c5d-4e6f-9a71-b2c3d4e5f607', parts: [text('one')] } },
      bravo.publicKey,
    );
    await settle(server!.url, alpha.dir, first.json.result.id, bravo.publicKey);
    const second = await rpc(
      server!.url,
      alpha.dir,
      'SendMessage',
      { message: { messageId: 't2', contextId: 'd1b9f2a3-4c5d-4e6f-9a71-b2c3d4e5f607', parts: [text('two')] } },
      bravo.publicKey,
    );
    await settle(server!.url, alpha.dir, second.json.result.id, bravo.publicKey);
    expect(core.mock.calls[0]![0]).toMatchObject({ text: 'one', contextId: 'd1b9f2a3-4c5d-4e6f-9a71-b2c3d4e5f607', peer: 'alpha', resume: false });
    expect(core.mock.calls[1]![0]).toMatchObject({ text: 'two', contextId: 'd1b9f2a3-4c5d-4e6f-9a71-b2c3d4e5f607', resume: true });
  });

  it('refuses a contextId that another peer created', async () => {
    const mine = { message: { messageId: 'c1', contextId: 'c0a8e1f2-3b4c-4d5e-8f60-a1b2c3d4e5f6', parts: [text('hi')] } };
    const sent = await rpc(server!.url, alpha.dir, 'SendMessage', mine, bravo.publicKey);
    await settle(server!.url, alpha.dir, sent.json.result.id, bravo.publicKey);
    const theirs = { message: { messageId: 'c2', contextId: 'c0a8e1f2-3b4c-4d5e-8f60-a1b2c3d4e5f6', parts: [text('hi')] } };
    const refused = await rpc(server!.url, charlie.dir, 'SendMessage', theirs, bravo.publicKey);
    expect(refused.json.error?.message).toMatch(/contextId/);
    expect(core).toHaveBeenCalledTimes(1);
  });

  it('answers a peer that is not accepted with 403 and runs nothing', async () => {
    const stranger = makePeer('delta');
    const params = { message: { messageId: 'x', parts: [text('hi')] } };
    const refused = await rpc(server!.url, stranger.dir, 'SendMessage', params, bravo.publicKey);
    expect(refused.status).toBe(403);
    expect(core).not.toHaveBeenCalled();
  });

  it('keeps a task the core left for the owner until its sender cancels it', async () => {
    core.mockResolvedValueOnce({ text: 'approve?', inputRequired: true });
    const sent = await rpc(
      server!.url,
      alpha.dir,
      'SendMessage',
      { message: { messageId: 'ask', parts: [text('run it')] } },
      bravo.publicKey,
    );
    const asked = await settle(server!.url, alpha.dir, sent.json.result.id, bravo.publicKey);
    expect(asked.json.result.status.state).toBe('input-required');
    expect(asked.json.result.id).toBe(sent.json.result.id);
    const canceled = await rpc(server!.url, alpha.dir, 'CancelTask', { id: sent.json.result.id }, bravo.publicKey);
    expect(canceled.json.result.status.state).toBe('canceled');
  });

  it('refuses to cancel a task that is done', async () => {
    const params = { message: { messageId: 'done', parts: [text('hi')] } };
    const sent = await rpc(server!.url, alpha.dir, 'SendMessage', params, bravo.publicKey);
    await settle(server!.url, alpha.dir, sent.json.result.id, bravo.publicKey);
    const refused = await rpc(server!.url, alpha.dir, 'CancelTask', { id: sent.json.result.id }, bravo.publicKey);
    expect(refused.json.error?.message).toMatch(/not cancelable/);
  });

  it('lets only the peer that sent a task read or cancel it', async () => {
    core.mockResolvedValueOnce({ text: 'approve?', inputRequired: true });
    const sent = await rpc(
      server!.url,
      alpha.dir,
      'SendMessage',
      { message: { messageId: 'owned', parts: [text('run it')] } },
      bravo.publicKey,
    );
    const id = sent.json.result.id;
    await settle(server!.url, alpha.dir, id, bravo.publicKey);
    const peeked = await rpc(server!.url, charlie.dir, 'GetTask', { id }, bravo.publicKey);
    expect(peeked.json.error?.message).toBe('no such task');
    const cancelled = await rpc(server!.url, charlie.dir, 'CancelTask', { id }, bravo.publicKey);
    expect(cancelled.json.error?.message).toBe('no such task');
    const still = await rpc(server!.url, alpha.dir, 'GetTask', { id }, bravo.publicKey);
    expect(still.json.result.status.state).toBe('input-required');
  });

  it('refuses a request signed with another key than the accepted peer\'s', async () => {
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'SendMessage',
      params: { message: { messageId: 'forged', parts: [text('hi')] } },
    });
    const headers = signedHeaders(readIdentity(charlie.dir)!, A2A_PATH, body, bravo.publicKey);
    const response = await fetch(`${server!.url}${A2A_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers, 'x-a2a-peer': 'alpha' },
      body,
    });
    expect(response.status).toBe(403);
    expect(core).not.toHaveBeenCalled();
  });

  it('refuses a signature that was made for another body', async () => {
    const signedBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'SendMessage',
      params: { message: { messageId: 'swap-a', parts: [text('hi')] } },
    });
    const sentBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'SendMessage',
      params: { message: { messageId: 'swap-b', parts: [text('hi')] } },
    });
    const headers = signedHeaders(readIdentity(alpha.dir)!, A2A_PATH, signedBody, bravo.publicKey);
    const response = await fetch(`${server!.url}${A2A_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: sentBody,
    });
    expect(response.status).toBe(403);
    expect(core).not.toHaveBeenCalled();
  });

  it('refuses a request signed for another addressee, so it cannot be replayed to a second instance', async () => {
    const params = { message: { messageId: 'to-charlie', parts: [text('hi')] } };
    const refused = await rpc(server!.url, alpha.dir, 'SendMessage', params, charlie.publicKey);
    expect(refused.status).toBe(403);
    expect(core).not.toHaveBeenCalled();
  });

  it('refuses a request whose time is outside the signature window', async () => {
    const params = { message: { messageId: 'old', parts: [text('hi')] } };
    const stale = await rpc(server!.url, alpha.dir, 'SendMessage', params, bravo.publicKey, Date.now() - 10 * 60_000);
    expect(stale.status).toBe(403);
    expect(core).not.toHaveBeenCalled();
  });

  it('signs each reply with the server key, bound to the request it answers', async () => {
    const params = { message: { messageId: 'signed', parts: [text('ile to 6*7?')] } };
    const sent = await rpc(server!.url, alpha.dir, 'SendMessage', params, bravo.publicKey);
    expect(sent.replySignature).toBeDefined();
    expect(verifyReply(bravo.publicKey, sent.requestSignature, sent.rawBody, sent.replySignature!)).toBe(true);
    expect(verifyReply(bravo.publicKey, 'another-request', sent.rawBody, sent.replySignature!)).toBe(false);
  });

  it('marks a task that was running when the server stopped as failed', async () => {
    core.mockImplementationOnce(() => new Promise<never>(() => undefined));
    const params = { message: { messageId: 'stuck', parts: [text('long run')] } };
    const sent = await rpc(server!.url, alpha.dir, 'SendMessage', params, bravo.publicKey);
    expect(sent.json.result.status.state).toBe('working');
    await server!.close();
    server = await startA2aServer({ stateDir: bravo.dir, core: core as A2aCore, env: ON, port: 0 });
    const after = await rpc(server!.url, alpha.dir, 'GetTask', { id: sent.json.result.id }, bravo.publicKey);
    expect(after.json.result.status.state).toBe('failed');
    expect(after.json.result.error).toMatch(/stopped/);
  });

  it('leaves the tasks of the running server alone when a second server cannot bind the port', async () => {
    core.mockImplementationOnce(() => new Promise<never>(() => undefined));
    const params = { message: { messageId: 'busy', parts: [text('long run')] } };
    const sent = await rpc(server!.url, alpha.dir, 'SendMessage', params, bravo.publicKey);
    expect(sent.json.result.status.state).toBe('working');
    const file = tasksFileOf(bravo.dir);
    const before = readFileSync(file, 'utf8');
    expect(JSON.parse(before).tasks[0].state).toBe('running');
    const port = Number(new URL(server!.url).port);
    await expect(startA2aServer({ stateDir: bravo.dir, core: core as A2aCore, env: ON, port })).rejects.toThrow(/EADDRINUSE/);
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('keeps a knock from an unknown instance as one pending peer until it is accepted', async () => {
    const stranger = makePeer('delta');
    const address = server!.url;
    expect(await sendKnock({ stateDir: stranger.dir, address, env: ON })).toBe('pending');
    expect(await sendKnock({ stateDir: stranger.dir, address, env: ON })).toBe('pending');
    const kept = readTrust(bravo.dir).peers.filter((peer) => peer.name === 'delta');
    expect(kept.map((peer) => peer.status)).toEqual(['pending']);
    const refused = await rpc(server!.url, stranger.dir, 'SendMessage', { message: { messageId: 'p', parts: [] } }, bravo.publicKey);
    expect(refused.status).toBe(403);
  });

  it('refuses a knock whose name is held by another key', async () => {
    const impostor = makePeer('alpha');
    await expect(sendKnock({ stateDir: impostor.dir, address: server!.url, env: ON })).rejects.toThrow(/belongs to another/);
    expect(readTrust(bravo.dir).peers.filter((peer) => peer.name === 'alpha')).toHaveLength(1);
  });

  it('refuses a knock once 20 peers wait as pending, and keeps the peers already waiting', async () => {
    const waiting = Array.from({ length: 20 }, (_, index) => ({
      name: `waiting-${index}`,
      publicKey: `waiting-key-${index}`,
      status: 'pending' as const,
    }));
    writeTrust(bravo.dir, { peers: [...readTrust(bravo.dir).peers, ...waiting] });
    const late = makePeer('late');
    await expect(sendKnock({ stateDir: late.dir, address: server!.url, env: ON })).rejects.toThrow(/too many pending/);
    expect(readTrust(bravo.dir).peers.map((peer) => peer.name)).not.toContain('late');
    expect(readTrust(bravo.dir).peers.filter((peer) => peer.status === 'pending')).toHaveLength(20);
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

describe('claudeCore run', () => {
  it('runs claude isolated with the message on stdin, and resumes the context session on a later turn', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'a2a-core-bin-'));
    writeFileSync(
      join(bin, 'claude'),
      `#!/bin/sh\ncat > "${bin}/stdin.txt"\nprintf '%s\\n' "$@" > "${bin}/argv.txt"\nprintf '%s' '{"result":"ok","is_error":false,"permission_denials":[]}'\n`,
    );
    chmodSync(join(bin, 'claude'), 0o755);
    const ask = claudeCore({ PATH: `${bin}:${process.env.PATH ?? ''}` });
    const answer = await ask({ text: 'ile to 6*7?', contextId: 'e2c0a3b4-5d6e-4f70-8b82-c3d4e5f60718', peer: 'alpha', resume: false, cwd: bin });
    expect(answer).toEqual({ text: 'ok', inputRequired: false });
    expect(readFileSync(join(bin, 'stdin.txt'), 'utf8')).toBe('ile to 6*7?');
    const first = readFileSync(join(bin, 'argv.txt'), 'utf8').split('\n');
    expect(first).toEqual(
      expect.arrayContaining(['--session-id', sessionIdFor('alpha', 'e2c0a3b4-5d6e-4f70-8b82-c3d4e5f60718'), '--setting-sources', '--strict-mcp-config', '--disable-slash-commands']),
    );
    expect(first).not.toContain('--resume');
    await ask({ text: 'and 7*6?', contextId: 'e2c0a3b4-5d6e-4f70-8b82-c3d4e5f60718', peer: 'alpha', resume: true, cwd: bin });
    const second = readFileSync(join(bin, 'argv.txt'), 'utf8').split('\n');
    expect(second).toEqual(expect.arrayContaining(['--resume', sessionIdFor('alpha', 'e2c0a3b4-5d6e-4f70-8b82-c3d4e5f60718')]));
    expect(second).not.toContain('--session-id');
  });
});
