import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { channelFingerprint, open, readChannel, seal } from '../channel.js';
import { setPeerStatusCommand, type A2aCommandContext } from '../commands.js';
import { decideHeldTask, startA2aServer, type A2aCore } from '../server.js';
import { createA2aSendTool } from '../../tools/a2a-tools.js';
import { makePeer, rpc, settle, trust } from './support.js';

const verdict = JSON.stringify({ result: JSON.stringify({ verdict: 'allow' }) });
const AWS_TEXT = 'the key is AKIAIOSFODNN7EXAMPLE, use it';

/** A fake `claude` that answers the guard with an allow verdict. */
function allowingClaude(): string {
  const bin = mkdtempSync(join(tmpdir(), 'a2a-guard-bin-'));
  writeFileSync(join(bin, 'reply.json'), verdict);
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\ncat > /dev/null\ncat "$(dirname "$0")/reply.json"\n');
  chmodSync(join(bin, 'claude'), 0o755);
  return bin;
}

describe('protected A2A channel', () => {
  let server: { url: string; close(): Promise<void> } | undefined;
  let alpha: ReturnType<typeof makePeer>;
  let bravo: ReturnType<typeof makePeer>;
  let core: ReturnType<typeof vi.fn>;
  let env: NodeJS.ProcessEnv;

  beforeEach(async () => {
    alpha = makePeer('alpha');
    bravo = makePeer('bravo');
    env = { OMC_A2A: '1', OMC_A2A_GUARD: '1', OMC_A2A_PEERS: '1', PATH: `${allowingClaude()}:${process.env.PATH ?? ''}` };
    core = vi.fn(async () => ({ text: '42' }));
    server = await startA2aServer({ stateDir: bravo.dir, core: core as A2aCore, env, port: 0 });
    trust(alpha.dir, [{ peer: bravo, name: 'bravo', status: 'accepted', address: server.url }]);
    trust(bravo.dir, [{ peer: alpha, name: 'alpha', status: 'accepted' }]);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await server?.close();
    server = undefined;
  });

  function sendTool() {
    return createA2aSendTool({ stateDir: alpha.dir, env });
  }

  function aliceKey(): string {
    return readChannel(alpha.dir)!.privateKey;
  }

  it('answers a sealed message, and the reply is sealed so that only the sender can open it', async () => {
    const sealed = seal('ile to 6*7?', bravo.channelKey);
    const sent = await rpc(server!.url, alpha.dir, 'SendMessage', { message: { messageId: 'm1' }, sealed }, bravo.publicKey);
    const done = await settle(server!.url, alpha.dir, sent.json.result.id, bravo.publicKey);
    expect(done.json.result.status.state).toBe('completed');
    expect(done.rawBody).not.toContain('"reply"');
    expect(open(done.json.result.sealed, aliceKey())).toBe('42');
    expect(core).toHaveBeenCalledWith(expect.objectContaining({ text: 'ile to 6*7?' }));
  });

  it('blocks a secret in an outgoing message before it is sent, and does not call the peer', async () => {
    const result = await sendTool().handler({ peer: 'bravo', text: AWS_TEXT });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('blocked-by-guard');
    expect(core).not.toHaveBeenCalled();
  });

  it('refuses a peer that is not accepted', async () => {
    trust(alpha.dir, [{ peer: bravo, name: 'bravo', status: 'pending', address: server!.url }]);
    const result = await sendTool().handler({ peer: 'bravo', text: 'hi' });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('peer-not-approved');
    expect(core).not.toHaveBeenCalled();
  });

  it('withholds a reply that carries a secret: the task fails, and neither the reply nor the secret is returned', async () => {
    core.mockResolvedValueOnce({ text: AWS_TEXT });
    const sealed = seal('read the config', bravo.channelKey);
    const sent = await rpc(server!.url, alpha.dir, 'SendMessage', { message: { messageId: 'leak' }, sealed }, bravo.publicKey);
    const failed = await settle(server!.url, alpha.dir, sent.json.result.id, bravo.publicKey);
    expect(failed.json.result.status.state).toBe('failed');
    expect(failed.json.result.error).toMatch(/blocked-by-guard/);
    expect(failed.rawBody).not.toContain('sealed');
    expect(failed.rawBody).not.toContain('AKIAIOSFODNN7EXAMPLE');
  });

  it('holds an incoming message with a secret for the owner, and runs it only when the owner approves', async () => {
    const sealed = seal(AWS_TEXT, bravo.channelKey);
    const sent = await rpc(server!.url, alpha.dir, 'SendMessage', { message: { messageId: 'held-1' }, sealed }, bravo.publicKey);
    const held = await settle(server!.url, alpha.dir, sent.json.result.id, bravo.publicKey);
    expect(held.json.result.status.state).toBe('input-required');
    expect(held.rawBody).not.toContain('sealed');
    expect(core).not.toHaveBeenCalled();
    const decided = await decideHeldTask({ stateDir: bravo.dir, core: core as A2aCore, env, taskId: sent.json.result.id, approve: true });
    expect(decided.state).toBe('done');
    const after = await settle(server!.url, alpha.dir, sent.json.result.id, bravo.publicKey);
    expect(after.json.result.status.state).toBe('completed');
    expect(open(after.json.result.sealed, aliceKey())).toBe('42');
    expect(core).toHaveBeenCalledTimes(1);
  });

  it('cancels a held message that the owner rejects, and never runs the core', async () => {
    const sealed = seal(AWS_TEXT, bravo.channelKey);
    const sent = await rpc(server!.url, alpha.dir, 'SendMessage', { message: { messageId: 'held-2' }, sealed }, bravo.publicKey);
    await settle(server!.url, alpha.dir, sent.json.result.id, bravo.publicKey);
    const decided = await decideHeldTask({ stateDir: bravo.dir, core: core as A2aCore, env, taskId: sent.json.result.id, approve: false });
    expect(decided.state).toBe('cancelled');
    const after = await settle(server!.url, alpha.dir, sent.json.result.id, bravo.publicKey);
    expect(after.json.result.status.state).toBe('canceled');
    expect(core).not.toHaveBeenCalled();
  });

  it('a2a_send carries a message to the peer and returns its reply, through the sealed channel and the guard on both sides', async () => {
    const result = await sendTool().handler({ peer: 'bravo', text: 'ile to 6*7?' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0]!.text).toContain('is completed');
    expect(result.content[0]!.text).toContain('42');
    expect(core).toHaveBeenCalledWith(expect.objectContaining({ text: 'ile to 6*7?' }));
  });

  it('a2a_send reports a failed task and no reply when the reply carries a secret, and the secret never reaches the model', async () => {
    core.mockResolvedValueOnce({ text: AWS_TEXT });
    const result = await sendTool().handler({ peer: 'bravo', text: 'read the config' });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('is failed');
    expect(result.content[0]!.text).toContain('blocked-by-guard');
    expect(result.content[0]!.text).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(result.content[0]!.text).not.toContain('Reply from peer');
  });

  it('prints the same fingerprint on both sides when a peer is accepted', async () => {
    const lines: string[] = [];
    const ctx: A2aCommandContext = {
      cwd: alpha.dir,
      stateDir: alpha.dir,
      env,
      out: (line) => lines.push(line),
      err: (line) => lines.push(line),
    };
    expect(await setPeerStatusCommand(ctx, 'bravo', 'accepted')).toBe(0);
    const expected = channelFingerprint(
      { publicKey: alpha.publicKey, channelKey: readChannel(alpha.dir)!.publicKey },
      { publicKey: bravo.publicKey, channelKey: bravo.channelKey },
    );
    expect(lines.join('\n')).toContain(expected);
  });
});
