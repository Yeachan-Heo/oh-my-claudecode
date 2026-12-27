import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { channelFingerprint, open, readChannel, seal } from '../channel.js';
import { PeerTextError, cancelA2aTask, sendA2aMessage, type A2aSendOptions } from '../client.js';
import { addPeerCommand, identityCommand, setPeerStatusCommand, type A2aCommandContext } from '../commands.js';
import { claudeCore } from '../core.js';
import { REPLY_SIGNATURE_HEADER, signReply } from '../request-sig.js';
import { decideHeldTask, startA2aServer, type A2aCore } from '../server.js';
import { readIdentity } from '../trust.js';
import { createA2aCancelTool, createA2aSendTool, createA2aStatusTool } from '../../tools/a2a-tools.js';
import { makePeer, rpc, sessionClaude, settle, trust } from './support.js';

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

const block = JSON.stringify({ result: JSON.stringify({ verdict: 'block' }) });
const TASK_ID = '6f1d2c3b-4a59-4e8f-8c7d-9e0f1a2b3c4d';
const CONTEXT_ID = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';

/** A fake `claude` for the guard: the first call allows and every later call blocks, so one text passes the sender and is held by the receiver. */
function countingClaude(): string {
  const bin = mkdtempSync(join(tmpdir(), 'a2a-guard-count-'));
  writeFileSync(join(bin, 'allow.json'), verdict);
  writeFileSync(join(bin, 'block.json'), block);
  writeFileSync(
    join(bin, 'claude'),
    '#!/bin/sh\ncat > /dev/null\ndir="$(dirname "$0")"\nn=$(cat "$dir/calls" 2>/dev/null || echo 0)\necho $((n + 1)) > "$dir/calls"\nif [ "$n" -eq 0 ]; then cat "$dir/allow.json"; else cat "$dir/block.json"; fi\n',
  );
  chmodSync(join(bin, 'claude'), 0o755);
  return bin;
}

interface FakeRequest {
  id: unknown;
  method: string;
  params: Record<string, unknown>;
}

interface FakeAnswer {
  status?: number;
  json?: unknown;
  raw?: string;
}

interface FakePeer {
  url: string;
  requests: FakeRequest[];
  close(): Promise<void>;
}

/**
 * A peer on loopback that answers each request with `answer(request, count)`. Its replies are signed with the key of `identityDir`,
 * as a real instance signs them, so the client takes them as genuine. What the answer says is up to the test.
 */
async function fakePeer(identityDir: string, answer: (request: FakeRequest, count: number) => FakeAnswer): Promise<FakePeer> {
  const identity = readIdentity(identityDir);
  if (!identity) throw new Error('no identity in the fake peer dir');
  const requests: FakeRequest[] = [];
  const server = createServer((incoming, outgoing) => {
    let body = '';
    incoming.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8');
    });
    incoming.on('end', () => {
      const request = JSON.parse(body) as FakeRequest;
      requests.push(request);
      const reply = answer(request, requests.length);
      const text = reply.raw ?? JSON.stringify(reply.json);
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      const requestSignature = incoming.headers['x-a2a-sig'];
      if (typeof requestSignature === 'string') {
        headers[REPLY_SIGNATURE_HEADER] = signReply(identity.privateKey, requestSignature, text);
      }
      outgoing.writeHead(reply.status ?? 200, headers);
      outgoing.end(text);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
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
    expect(decided.message).toBeUndefined();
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

  it('refuses a contextId that is not a UUID', async () => {
    const sealed = seal('ile to 6*7?', bravo.channelKey);
    const refused = await rpc(
      server!.url,
      alpha.dir,
      'SendMessage',
      { message: { messageId: 'bad-context', contextId: 'ctx-1' }, sealed },
      bravo.publicKey,
    );
    expect(refused.json.error?.message).toBe('contextId must be a UUID');
    expect(core).not.toHaveBeenCalled();
  });

  it('a2a_send reports a message that the peer guard holds for its owner, and the core never runs', async () => {
    const countingEnv: NodeJS.ProcessEnv = { ...env, PATH: `${countingClaude()}:${process.env.PATH ?? ''}` };
    await server?.close();
    server = await startA2aServer({ stateDir: bravo.dir, core: core as A2aCore, env: countingEnv, port: 0 });
    trust(alpha.dir, [{ peer: bravo, name: 'bravo', status: 'accepted', address: server.url }]);
    const result = await createA2aSendTool({ stateDir: alpha.dir, env: countingEnv }).handler({
      peer: 'bravo',
      text: 'ile to 6*7?',
    });
    expect(result.isError).toBeFalsy();
    expect(result.content[0]!.text).toContain('holds the message for its owner');
    expect(core).not.toHaveBeenCalled();
  });

  it("checks the reply of an approved held message even without the guard switch in the owner's shell", async () => {
    const sealed = seal(AWS_TEXT, bravo.channelKey);
    const sent = await rpc(server!.url, alpha.dir, 'SendMessage', { message: { messageId: 'held-approve' }, sealed }, bravo.publicKey);
    await settle(server!.url, alpha.dir, sent.json.result.id, bravo.publicKey);
    core.mockResolvedValueOnce({ text: AWS_TEXT });
    const decided = await decideHeldTask({
      stateDir: bravo.dir,
      core: core as A2aCore,
      env: { OMC_A2A: '1', PATH: process.env.PATH ?? '' },
      taskId: sent.json.result.id,
      approve: true,
    });
    expect(decided.state).toBe('failed');
    expect(decided.reply).toBeUndefined();
    expect(decided.note).toContain('blocked-by-guard');
    // The held text stays in `message` on purpose, so the owner can approve it again. Everything else must be free of it.
    expect(decided.message).toBe(AWS_TEXT);
    expect(JSON.stringify({ ...decided, message: undefined })).not.toContain('AKIAIOSFODNN7EXAMPLE');
  });

  it('keeps the held text of an approved run that failed, so the owner can approve it again, and drops it once a run succeeds', async () => {
    const sealed = seal(AWS_TEXT, bravo.channelKey);
    const sent = await rpc(server!.url, alpha.dir, 'SendMessage', { message: { messageId: 'held-retry' }, sealed }, bravo.publicKey);
    await settle(server!.url, alpha.dir, sent.json.result.id, bravo.publicKey);
    const taskId = sent.json.result.id;
    core.mockRejectedValueOnce(new Error('the core is down'));
    const failed = await decideHeldTask({ stateDir: bravo.dir, core: core as A2aCore, env, taskId, approve: true });
    expect(failed.state).toBe('failed');
    expect(failed.note).toBe('the core failed to answer this message');
    expect(failed.message).toBe(AWS_TEXT);
    core.mockResolvedValueOnce({ text: '42' });
    const done = await decideHeldTask({ stateDir: bravo.dir, core: core as A2aCore, env, taskId, approve: true });
    expect(done.state).toBe('done');
    expect(done.reply).toBe('42');
    expect(done.message).toBeUndefined();
    expect(core).toHaveBeenLastCalledWith(expect.objectContaining({ text: AWS_TEXT, cwd: process.cwd() }));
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

describe('omc a2a from identity to a2a_send, end to end', () => {
  it('two instances make their identities, add and accept each other, and a2a_send gets the reply through the guard', async () => {
    const alphaDir = mkdtempSync(join(tmpdir(), 'a2a-e2e-alpha-'));
    const bravoDir = mkdtempSync(join(tmpdir(), 'a2a-e2e-bravo-'));
    const env: NodeJS.ProcessEnv = {
      OMC_A2A: '1',
      OMC_A2A_PEERS: '1',
      OMC_A2A_GUARD: '1',
      PATH: `${allowingClaude()}:${process.env.PATH ?? ''}`,
    };
    const ctxOf = (stateDir: string, out: string[]): A2aCommandContext => ({
      cwd: stateDir,
      stateDir,
      env,
      out: (line) => out.push(line),
      err: (line) => out.push(line),
    });
    // The card of bravo carries its address, so the address is known before the server starts: a port that was free a moment ago.
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', () => resolve()));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const url = `http://127.0.0.1:${port}`;

    const aliceOut: string[] = [];
    const bobOut: string[] = [];
    const alice = ctxOf(alphaDir, aliceOut);
    const bob = ctxOf(bravoDir, bobOut);
    expect(await identityCommand(alice, { name: 'alpha' })).toBe(0);
    expect(await identityCommand(bob, { name: 'bravo', address: url })).toBe(0);
    const aliceCard = aliceOut[0]!;
    const bobCard = bobOut[0]!;

    const core = vi.fn(async () => ({ text: '42' }));
    const server = await startA2aServer({ stateDir: bravoDir, core: core as A2aCore, env, port });
    try {
      expect(await addPeerCommand(alice, bobCard)).toBe(0);
      expect(await addPeerCommand(bob, aliceCard)).toBe(0);
      expect(await setPeerStatusCommand(bob, 'alpha', 'accepted')).toBe(0);
      expect(await setPeerStatusCommand(alice, 'bravo', 'accepted')).toBe(0);

      const reply = await createA2aSendTool({ stateDir: alphaDir, env }).handler({ peer: 'bravo', text: 'ile to 6*7?' });
      expect(reply.isError).toBeFalsy();
      expect(reply.content[0]!.text).toContain('is completed');
      expect(reply.content[0]!.text).toContain('42');
      expect(core).toHaveBeenCalledWith(expect.objectContaining({ text: 'ile to 6*7?', peer: 'alpha' }));
    } finally {
      await server.close();
    }
  });
});

describe('claude session of a context after a cancelled or withheld turn', () => {
  let server: { url: string; close(): Promise<void> } | undefined;
  let alpha: ReturnType<typeof makePeer>;
  let bravo: ReturnType<typeof makePeer>;
  let claude: ReturnType<typeof sessionClaude>;
  const CONTEXT_ID = '7c3e9d21-5a4b-4f6e-9b8a-0d1c2e3f4a5b';

  beforeEach(async () => {
    alpha = makePeer('alpha');
    bravo = makePeer('bravo');
    claude = sessionClaude();
    claude.setVerdict(verdict);
    const env: NodeJS.ProcessEnv = { OMC_A2A: '1', OMC_A2A_GUARD: '1', OMC_A2A_PEERS: '1', PATH: `${claude.bin}:${process.env.PATH ?? ''}` };
    server = await startA2aServer({ stateDir: bravo.dir, core: claudeCore(env), env, port: 0 });
    trust(alpha.dir, [{ peer: bravo, name: 'bravo', status: 'accepted', address: server.url }]);
    trust(bravo.dir, [{ peer: alpha, name: 'alpha', status: 'accepted' }]);
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  /** One turn of the context: the message is sealed, and the settled task is returned. */
  async function turn(messageId: string, text: string) {
    const sealed = seal(text, bravo.channelKey);
    const sent = await rpc(
      server!.url,
      alpha.dir,
      'SendMessage',
      { message: { messageId, contextId: CONTEXT_ID }, sealed },
      bravo.publicKey,
    );
    return settle(server!.url, alpha.dir, sent.json.result.id, bravo.publicKey);
  }

  it('resumes the session after a turn that the peer cancelled, instead of creating it again', async () => {
    claude.setAnswer(JSON.stringify({ result: 'may I read it?', is_error: false, permission_denials: [{ tool_name: 'Bash' }] }));
    const asked = await turn('cancel-1', 'first');
    expect(asked.json.result.status.state).toBe('input-required');
    const canceled = await rpc(server!.url, alpha.dir, 'CancelTask', { id: asked.json.result.id }, bravo.publicKey);
    expect(canceled.json.result.status.state).toBe('canceled');
    claude.setAnswer(JSON.stringify({ result: '42', is_error: false, permission_denials: [] }));
    const next = await turn('cancel-2', 'second');
    expect(next.json.result.status.state).toBe('completed');
  });

  it('resumes the session after the guard withheld the reply, instead of creating it again', async () => {
    claude.setAnswer(JSON.stringify({ result: 'the key is AKIAIOSFODNN7EXAMPLE', is_error: false, permission_denials: [] }));
    const withheld = await turn('withheld-1', 'first');
    expect(withheld.json.result.status.state).toBe('failed');
    expect(withheld.json.result.error).toMatch(/blocked-by-guard/);
    claude.setAnswer(JSON.stringify({ result: '42', is_error: false, permission_denials: [] }));
    const next = await turn('withheld-2', 'second');
    expect(next.json.result.status.state).toBe('completed');
  });
});

describe('client checks of the peer answer', () => {
  let alpha: ReturnType<typeof makePeer>;
  let bravo: ReturnType<typeof makePeer>;
  let fake: FakePeer | undefined;
  const PLAIN: NodeJS.ProcessEnv = { OMC_A2A: '1' };

  beforeEach(() => {
    alpha = makePeer('alpha');
    bravo = makePeer('bravo');
  });

  afterEach(async () => {
    await fake?.close();
    fake = undefined;
  });

  /** The guard switch on, and a fake `claude` that allows every message. */
  function guardEnv(): NodeJS.ProcessEnv {
    return { OMC_A2A: '1', OMC_A2A_GUARD: '1', PATH: `${allowingClaude()}:${process.env.PATH ?? ''}` };
  }

  /** Starts a fake peer with `answer` and accepts it as bravo's address. */
  async function serve(answer: (request: FakeRequest, count: number) => FakeAnswer): Promise<FakePeer> {
    fake = await fakePeer(bravo.dir, answer);
    trust(alpha.dir, [{ peer: bravo, name: 'bravo', status: 'accepted', address: fake.url }]);
    return fake;
  }

  /** The answer of a task in `state` with the test's ids, and extra fields. */
  function task(state: string, extra: Record<string, unknown> = {}): FakeAnswer {
    return { json: { jsonrpc: '2.0', id: 1, result: { id: TASK_ID, contextId: CONTEXT_ID, status: { state }, ...extra } } };
  }

  /** The error a send ends with; the test fails when the send succeeds. */
  async function errorOf(options: A2aSendOptions): Promise<Error> {
    try {
      await sendA2aMessage(options);
    } catch (error) {
      return error as Error;
    }
    throw new Error('the send was expected to fail');
  }

  it('refuses a task id that is not a UUID, and does not quote it', async () => {
    await serve(() => ({
      json: { jsonrpc: '2.0', id: 1, result: { id: 'not-a-uuid', contextId: CONTEXT_ID, status: { state: 'completed' }, reply: 'ok' } },
    }));
    const failure = await errorOf({ stateDir: alpha.dir, peer: 'bravo', text: 'hi', env: PLAIN });
    expect(failure.message).toContain('task id that is not a UUID');
    expect(failure.message).not.toContain('not-a-uuid');
  });

  it('refuses a state that is not an A2A state, and does not quote it', async () => {
    await serve(() => task('SECRET-STATE-VALUE'));
    const failure = await errorOf({ stateDir: alpha.dir, peer: 'bravo', text: 'hi', env: PLAIN });
    expect(failure.message).toContain('task state that is not an A2A state');
    expect(failure.message).not.toContain('SECRET-STATE-VALUE');
  });

  it('sends no contextId that is not a UUID, so a secret in it never reaches the peer', async () => {
    const started = await serve(() => task('completed', { reply: 'ok' }));
    const failure = await errorOf({
      stateDir: alpha.dir,
      peer: 'bravo',
      text: 'hi',
      contextId: 'AKIAIOSFODNN7EXAMPLE',
      env: PLAIN,
    });
    expect(failure.message).toBe('contextId must be a UUID');
    expect(started.requests).toEqual([]);
  });

  it('repeats a request that failed in transit with the same messageId', async () => {
    const started = await serve((_request, count) => (count === 1 ? { status: 500, raw: '' } : task('completed', { reply: 'ok' })));
    const result = await sendA2aMessage({ stateDir: alpha.dir, peer: 'bravo', text: 'hi', env: PLAIN });
    expect(result.reply).toBe('ok');
    expect(started.requests).toHaveLength(2);
    expect(started.requests[1]!.params).toEqual(started.requests[0]!.params);
  });

  it('screens a refusal of the peer when the guard is on: a secret in it shows only the reason', async () => {
    await serve(() => ({ json: { jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'refused, key AKIAIOSFODNN7EXAMPLE' } } }));
    const failure = await errorOf({ stateDir: alpha.dir, peer: 'bravo', text: 'hi', env: guardEnv() });
    expect(failure).toBeInstanceOf(PeerTextError);
    expect((failure as PeerTextError).detail).toContain('withheld (a secret was found');
    expect((failure as PeerTextError).detail).not.toContain('AKIA');
  });

  it('screens the error of a failed task when the guard is on', async () => {
    await serve(() => task('failed', { error: 'boom AKIAIOSFODNN7EXAMPLE' }));
    const result = await sendA2aMessage({ stateDir: alpha.dir, peer: 'bravo', text: 'hi', env: guardEnv() });
    expect(result.state).toBe('failed');
    expect(result.error).toMatch(/^withheld \(a secret was found/);
    expect(result.error).not.toContain('AKIA');
  });

  it('withholds a sealed reply that carries a secret, when the guard is on', async () => {
    await serve(() => task('completed', { sealed: seal('AKIAIOSFODNN7EXAMPLE', alpha.channelKey) }));
    const failure = await errorOf({ stateDir: alpha.dir, peer: 'bravo', text: 'hi', env: guardEnv() });
    expect(failure.message).toContain('blocked-by-guard');
    expect(failure.message).not.toContain('AKIA');
  });
});

describe('idempotency key, a2a_status and a2a_cancel on the protected channel', () => {
  let server: { url: string; close(): Promise<void> } | undefined;
  let alpha: ReturnType<typeof makePeer>;
  let bravo: ReturnType<typeof makePeer>;
  let core: ReturnType<typeof vi.fn>;
  let env: NodeJS.ProcessEnv;
  let wire: { requestBodies: string[]; responseBodies: string[]; bravoUrls: string[] };
  let realFetch: typeof fetch;

  beforeEach(async () => {
    alpha = makePeer('alpha');
    bravo = makePeer('bravo');
    env = { OMC_A2A: '1', OMC_A2A_GUARD: '1', OMC_A2A_PEERS: '1', PATH: `${allowingClaude()}:${process.env.PATH ?? ''}` };
    core = vi.fn(async () => ({ text: '42' }));
    server = await startA2aServer({ stateDir: bravo.dir, core: core as A2aCore, env, port: 0 });
    trust(alpha.dir, [{ peer: bravo, name: 'bravo', status: 'accepted', address: server.url }]);
    trust(bravo.dir, [{ peer: alpha, name: 'alpha', status: 'accepted' }]);

    wire = { requestBodies: [], responseBodies: [], bravoUrls: [] };
    realFetch = globalThis.fetch;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.startsWith(server!.url)) {
        wire.bravoUrls.push(url);
        wire.requestBodies.push(String(init?.body ?? ''));
      }
      const response = await realFetch(input, init);
      if (url.startsWith(server!.url)) wire.responseBodies.push(await response.clone().text());
      return response;
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await server?.close();
    server = undefined;
  });

  function sendTool() {
    return createA2aSendTool({ stateDir: alpha.dir, env });
  }

  function statusTool() {
    return createA2aStatusTool({ stateDir: alpha.dir, env });
  }

  function cancelTool() {
    return createA2aCancelTool({ stateDir: alpha.dir, env });
  }

  /** Count of message sends that reached bravo's address (both the current and the legacy method names). */
  function sendCalls(): number {
    const methods = wire.requestBodies.map((body) => (JSON.parse(body) as { method: string }).method);
    return methods.filter((method) => method === 'SendMessage' || method === 'message/send').length;
  }

  /** The next request to the peer is recorded as a call and answered with `answer` instead of the peer's own answer. */
  function answerNext(answer: () => Response | Error): void {
    vi.mocked(globalThis.fetch).mockImplementationOnce(async (input, init) => {
      wire.bravoUrls.push(String(input));
      wire.requestBodies.push(String(init?.body ?? ''));
      const next = answer();
      if (next instanceof Error) throw next;
      return next;
    });
  }

  /** The next request is answered with `body`, signed with bravo's key as a real instance signs it. */
  function answerSigned(body: unknown, status = 200): void {
    const identity = readIdentity(bravo.dir)!;
    vi.mocked(globalThis.fetch).mockImplementationOnce(async (input, init) => {
      wire.bravoUrls.push(String(input));
      wire.requestBodies.push(String(init?.body ?? ''));
      const text = JSON.stringify(body);
      const requestSignature = (init?.headers as Record<string, string>)['x-a2a-sig']!;
      return new Response(text, {
        status,
        headers: { 'content-type': 'application/json', [REPLY_SIGNATURE_HEADER]: signReply(identity.privateKey, requestSignature, text) },
      });
    });
  }

  /** A task answer in `state` with the test's ids, and extra fields. */
  function taskAnswer(state: string, extra: Record<string, unknown> = {}): unknown {
    return { jsonrpc: '2.0', id: 1, result: { id: TASK_ID, contextId: CONTEXT_ID, status: { state }, ...extra } };
  }

  it('sends one message for one idempotency key, and a replay returns the stored reply without sending', async () => {
    const first = await sendTool().handler({ peer: 'bravo', text: 'ile to 6*7?', idempotency_key: 'k1' });
    expect(first.isError).toBeFalsy();
    const second = await sendTool().handler({ peer: 'bravo', text: 'ile to 6*7?', idempotency_key: 'k1' });
    expect(second.isError).toBeFalsy();
    expect(second.content[0]!.text).toBe(first.content[0]!.text);
    expect(sendCalls()).toBe(1);
    expect(core).toHaveBeenCalledTimes(1);
  });

  it('refuses the same idempotency key with another text, without sending', async () => {
    expect((await sendTool().handler({ peer: 'bravo', text: 'one', idempotency_key: 'k2' })).isError).toBeFalsy();
    const result = await sendTool().handler({ peer: 'bravo', text: 'two', idempotency_key: 'k2' });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('idempotency_conflict');
    expect(sendCalls()).toBe(1);
  });

  it('leaves no journal record when the guard blocks the message', async () => {
    const result = await sendTool().handler({ peer: 'bravo', text: AWS_TEXT, idempotency_key: 'k3' });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('blocked-by-guard');
    expect(existsSync(join(alpha.dir, 'effects'))).toBe(false);
  });

  it('reads the stored task with a2a_status, and cancels it with a2a_cancel only after a read shows canceled', async () => {
    core.mockImplementation(async () => ({ text: 'need an owner decision', inputRequired: true }));
    expect((await sendTool().handler({ peer: 'bravo', text: 'deploy?', idempotency_key: 'k4' })).isError).toBeFalsy();
    const status = await statusTool().handler({ agent: 'bravo', idempotency_key: 'k4' });
    expect(status.isError).toBeFalsy();
    expect(status.content[0]!.text).toContain('input-required');
    const canceled = await cancelTool().handler({ agent: 'bravo', idempotency_key: 'k4' });
    expect(canceled.isError).toBeFalsy();
    expect(canceled.content[0]!.text).toContain('canceled');
    const after = await statusTool().handler({ agent: 'bravo', idempotency_key: 'k4' });
    expect(after.content[0]!.text).toContain('canceled');
  });

  it('reports the canceled state when a replay follows a cancel, not the old reply', async () => {
    core.mockImplementation(async () => ({ text: 'need an owner decision', inputRequired: true }));
    expect((await sendTool().handler({ peer: 'bravo', text: 'deploy?', idempotency_key: 'k12' })).isError).toBeFalsy();
    expect((await cancelTool().handler({ agent: 'bravo', idempotency_key: 'k12' })).content[0]!.text).toContain('canceled');
    const replay = await sendTool().handler({ peer: 'bravo', text: 'deploy?', idempotency_key: 'k12' });
    expect(replay.isError).toBeFalsy();
    expect(replay.content[0]!.text).toContain('canceled');
    expect(sendCalls()).toBe(1);
  });

  it('keeps the message and the reply encrypted on the wire', async () => {
    const result = await sendTool().handler({ peer: 'bravo', text: 'ile to 6*7?' });
    expect(result.content[0]!.text).toContain('42');
    expect(wire.requestBodies.length).toBeGreaterThan(0);
    expect(wire.responseBodies.length).toBeGreaterThan(0);
    for (const body of [...wire.requestBodies, ...wire.responseBodies]) {
      expect(body).not.toContain('6*7');
      expect(body).not.toContain('"reply":"42"');
    }
  });

  it('shows the error the peer gave for a failed task in a2a_status', async () => {
    core.mockRejectedValueOnce(new Error('the core is down'));
    await sendTool().handler({ peer: 'bravo', text: 'hi', idempotency_key: 'k13' });
    const status = await statusTool().handler({ agent: 'bravo', idempotency_key: 'k13' });
    expect(status.content[0]!.text).toContain('failed');
    expect(status.content[0]!.text).toContain('Error from peer "bravo" (untrusted text');
    expect(status.content[0]!.text).toContain('the core failed to answer this message');
  });

  it('shows why the peer refused or failed the read of a2a_status', async () => {
    core.mockImplementation(async () => ({ text: 'need an owner decision', inputRequired: true }));
    expect((await sendTool().handler({ peer: 'bravo', text: 'deploy?', idempotency_key: 'k14' })).isError).toBeFalsy();
    answerSigned({ error: { message: 'no such task' } });
    const refused = await statusTool().handler({ agent: 'bravo', idempotency_key: 'k14' });
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toContain('Refusal from peer "bravo" (untrusted text');
    expect(refused.content[0]!.text).toContain('no such task');
    answerSigned({ error: 'internal' }, 500);
    const failed = await statusTool().handler({ agent: 'bravo', idempotency_key: 'k14' });
    expect(failed.isError).toBe(true);
    expect(failed.content[0]!.text).toContain('Error from peer "bravo" (untrusted text');
    expect(failed.content[0]!.text).toContain('internal');
  });

  it('clips the text of a2a_status to 4096 bytes', async () => {
    core.mockImplementation(async () => ({ text: 'y'.repeat(6000), inputRequired: true }));
    expect((await sendTool().handler({ peer: 'bravo', text: 'long?', idempotency_key: 'k5' })).isError).toBeFalsy();
    const status = await statusTool().handler({ agent: 'bravo', idempotency_key: 'k5' });
    expect(status.content[0]!.text).toContain('[truncated]');
    expect(Buffer.byteLength(status.content[0]!.text, 'utf8')).toBeLessThanOrEqual(4096 + '\n[truncated]'.length);
  });

  it('reports not_found for a key that was never sent', async () => {
    const result = await statusTool().handler({ agent: 'bravo', idempotency_key: 'nope' });
    expect(result.content[0]!.text).toContain('not_found');
    expect(wire.bravoUrls).toEqual([]);
  });

  it('sends once when the connection drops during the send, and a replay under the same key does not send again', async () => {
    answerNext(() => new TypeError('fetch failed'));
    const key = { stateDir: alpha.dir, peer: 'bravo', text: 'hi', env, idempotencyKey: 'k7' };
    await expect(sendA2aMessage(key)).rejects.toThrow('outcome_unknown');
    await expect(sendA2aMessage(key)).rejects.toThrow('outcome_unknown');
    expect(sendCalls()).toBe(1);
    expect(core).not.toHaveBeenCalled();
  });

  it('leaves the outcome unknown when the peer answers 500, and does not send the key again', async () => {
    answerSigned({ error: 'internal' }, 500);
    const key = { stateDir: alpha.dir, peer: 'bravo', text: 'hi', env, idempotencyKey: 'k10' };
    await expect(sendA2aMessage(key)).rejects.toThrow('outcome_unknown');
    await expect(sendA2aMessage(key)).rejects.toThrow('outcome_unknown');
    expect(sendCalls()).toBe(1);
  });

  it('records a 403 as a refusal, and a replay under the same key does not send', async () => {
    answerSigned({ error: 'peer-not-accepted' }, 403);
    const key = { stateDir: alpha.dir, peer: 'bravo', text: 'hi', env, idempotencyKey: 'k11' };
    await expect(sendA2aMessage(key)).rejects.toThrow('refused the message');
    await expect(sendA2aMessage(key)).rejects.toThrow('refused the earlier send');
    expect(sendCalls()).toBe(1);
  });

  it('refuses a reply or an error that is not a string, before the guard reads it', async () => {
    const options = { stateDir: alpha.dir, peer: 'bravo', text: 'hi', env };
    answerSigned(taskAnswer('completed', { reply: 5 }));
    await expect(sendA2aMessage(options)).rejects.toThrow('sent a non-string reply');
    answerSigned(taskAnswer('failed', { error: 123 }));
    await expect(sendA2aMessage(options)).rejects.toThrow('sent a non-string error');
  });

  it('refuses a plain reply, and a completed task without a sealed reply, under the guard', async () => {
    const options = { stateDir: alpha.dir, peer: 'bravo', text: 'hi', env };
    answerSigned(taskAnswer('completed', { reply: '42' }));
    await expect(sendA2aMessage(options)).rejects.toThrow('sent no sealed reply');
    answerSigned(taskAnswer('completed'));
    await expect(sendA2aMessage(options)).rejects.toThrow('sent no sealed reply');
    answerSigned(taskAnswer('input-required'));
    expect(await sendA2aMessage(options)).toMatchObject({ taskId: TASK_ID, state: 'input-required' });
  });

  it('reports a cancel whose read-back fails as cancel_unknown with the task id', async () => {
    core.mockImplementation(async () => ({ text: 'need an owner decision', inputRequired: true }));
    const sent = await sendA2aMessage({ stateDir: alpha.dir, peer: 'bravo', text: 'deploy?', env, idempotencyKey: 'k8' });
    answerNext(() => new TypeError('fetch failed'));
    expect(await cancelA2aTask({ stateDir: alpha.dir, peer: 'bravo', idempotencyKey: 'k8', env })).toEqual({ kind: 'cancel_unknown', taskId: sent.taskId });
  });

  it('reports the state read after a cancel the peer refused, not canceled', async () => {
    core.mockImplementation(async () => ({ text: 'need an owner decision', inputRequired: true }));
    const sent = await sendA2aMessage({ stateDir: alpha.dir, peer: 'bravo', text: 'deploy?', env, idempotencyKey: 'k9' });
    answerSigned({ jsonrpc: '2.0', id: 1, error: { code: -32002, message: 'task-not-cancelable' } });
    expect(await cancelA2aTask({ stateDir: alpha.dir, peer: 'bravo', idempotencyKey: 'k9', env })).toMatchObject({
      kind: 'task',
      taskId: sent.taskId,
      state: 'input-required',
    });
  });

  it('keeps one idempotency key from two senders as two messages', async () => {
    const gamma = makePeer('gamma');
    trust(bravo.dir, [
      { peer: alpha, name: 'alpha', status: 'accepted' },
      { peer: gamma, name: 'gamma', status: 'accepted' },
    ]);
    trust(gamma.dir, [{ peer: bravo, name: 'bravo', status: 'accepted', address: server!.url }]);
    const first = await sendA2aMessage({ stateDir: alpha.dir, peer: 'bravo', text: 'review?', env, idempotencyKey: 'review-pr-12' });
    const second = await sendA2aMessage({ stateDir: gamma.dir, peer: 'bravo', text: 'review?', env, idempotencyKey: 'review-pr-12' });
    expect(second.reply).toBe('42');
    expect(second.taskId).not.toBe(first.taskId);
    expect(core).toHaveBeenCalledTimes(2);
  });
});
