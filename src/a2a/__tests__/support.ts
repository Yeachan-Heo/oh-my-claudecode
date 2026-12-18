import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { A2A_PATH, signRequest } from '../request-sig.js';
import { ensureChannelKeys } from '../channel.js';
import { createIdentity, readIdentity, writeTrust, type PeerStatus } from '../trust.js';

/** One A2A instance in its own state dir: identity and channel keys, as `omc a2a id` creates them. */
export function makePeer(name: string): { dir: string; publicKey: string; channelKey: string; privateKey: string } {
  const dir = mkdtempSync(join(tmpdir(), `a2a-${name}-`));
  const identity = createIdentity(dir, { name });
  const channel = ensureChannelKeys(dir);
  return { dir, publicKey: identity.publicKey, channelKey: channel.publicKey, privateKey: identity.privateKey };
}

/** Writes the trust file of `home`: each listed peer with its card, channel key, status and address. */
export function trust(
  home: string,
  peers: Array<{ peer: { dir: string; publicKey: string; channelKey: string }; name: string; status: PeerStatus; address?: string }>,
): void {
  writeTrust(home, {
    peers: peers.map(({ peer, name, status, address }) => ({
      name,
      publicKey: peer.publicKey,
      channelKey: peer.channelKey,
      status,
      ...(address ? { address } : {}),
    })),
  });
}

/** A JSON-RPC request signed by `callerDir`'s identity, posted to the server at `url`. */
export async function rpc(
  url: string,
  callerDir: string,
  method: string,
  params: unknown,
): Promise<{ status: number; json: { result?: any; error?: { code: number; message: string } } }> {
  const identity = readIdentity(callerDir);
  if (!identity) throw new Error('no identity in the caller dir');
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
  const response = await fetch(`${url}${A2A_PATH}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-a2a-peer': identity.name,
      'x-a2a-sig': signRequest(identity.privateKey, A2A_PATH, body),
    },
    body,
  });
  const json = (await response.json()) as { result?: any; error?: { code: number; message: string } };
  return { status: response.status, json };
}
