import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { channelFingerprint, readChannel, seal } from '../channel.js';
import { setPeerStatusCommand, type A2aCommandContext } from '../commands.js';
import { startA2aServer, type A2aCore } from '../server.js';
import { createA2aSendTool } from '../../tools/a2a-tools.js';
import { makePeer, rpc, trust } from './support.js';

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

  it('answers a message from another instance and keeps the body encrypted on the wire', async () => {
    const result = await sendTool().handler({ peer: 'bravo', text: 'ile to 6*7?' });
    expect(result.isError).toBeFalsy();
    expect(result.content[0]!.text).toContain('42');
    expect(core).toHaveBeenCalledTimes(1);
    expect(wire.requestBodies.length).toBeGreaterThan(0);
    for (const body of [...wire.requestBodies, ...wire.responseBodies]) {
      expect(body).not.toContain('6*7');
      expect(body).not.toContain('"reply":"42"');
    }
  });

  it('blocks a message with a secret before it is sent, and does not call the peer', async () => {
    const result = await sendTool().handler({ peer: 'bravo', text: AWS_TEXT });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('blocked-by-guard');
    expect(wire.bravoUrls).toEqual([]);
    expect(core).not.toHaveBeenCalled();
  });

  it('refuses a peer that is not accepted', async () => {
    trust(alpha.dir, [{ peer: bravo, name: 'bravo', status: 'pending', address: server!.url }]);
    const result = await sendTool().handler({ peer: 'bravo', text: 'hi' });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('peer-not-approved');
    expect(wire.bravoUrls).toEqual([]);
  });

  it('holds an incoming message that carries a secret, without running the core', async () => {
    const sealed = seal(AWS_TEXT, bravo.channelKey);
    const params = { message: { messageId: 'held-1' }, sealed };
    const response = await rpc(server!.url, alpha.dir, 'SendMessage', params);
    expect(response.json.result.status.state).toBe('input-required');
    expect(core).not.toHaveBeenCalled();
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
