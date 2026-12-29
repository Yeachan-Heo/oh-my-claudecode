import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { A2A_PATH, signedHeaders } from '../request-sig.js';
import { ensureChannelKeys } from '../channel.js';
import { createIdentity, readIdentity, writeTrust, type PeerStatus } from '../trust.js';

/** One A2A instance in its own state dir: identity and channel keys, as `omc a2a id` creates them. */
export function makePeer(name: string): { dir: string; publicKey: string; channelKey: string; privateKey: string } {
  const dir = mkdtempSync(join(tmpdir(), `a2a-${name}-`));
  const identity = createIdentity(dir, { name });
  const channel = ensureChannelKeys(dir);
  return { dir, publicKey: identity.publicKey, channelKey: channel.publicKey, privateKey: identity.privateKey };
}

/**
 * A fake `claude` that keeps sessions as the real one does: `--session-id` refuses an id already in use, and `--resume` refuses an
 * id that does not exist. The guard run (it has --no-session-persistence) prints `verdict`; every other run prints `answer`.
 */
export function sessionClaude(): { bin: string; setAnswer(json: string): void; setVerdict(json: string): void } {
  const bin = mkdtempSync(join(tmpdir(), 'a2a-session-bin-'));
  writeFileSync(
    join(bin, 'claude'),
    [
      '#!/bin/sh',
      'cat > /dev/null',
      'dir="$(dirname "$0")"',
      'guard=0',
      'kind=""',
      'sid=""',
      'prev=""',
      'for arg in "$@"; do',
      '  if [ "$arg" = "--no-session-persistence" ]; then guard=1; fi',
      '  if [ "$prev" = "--session-id" ]; then kind=new; sid="$arg"; fi',
      '  if [ "$prev" = "--resume" ]; then kind=resume; sid="$arg"; fi',
      '  prev="$arg"',
      'done',
      'if [ "$guard" -eq 1 ]; then cat "$dir/verdict.json"; exit 0; fi',
      'if [ "$kind" = new ]; then',
      '  if [ -e "$dir/session-$sid" ]; then echo "Error: Session ID $sid is already in use." >&2; exit 1; fi',
      '  touch "$dir/session-$sid"',
      'fi',
      'if [ "$kind" = resume ] && [ ! -e "$dir/session-$sid" ]; then echo "No conversation found with session ID $sid" >&2; exit 1; fi',
      'cat "$dir/answer.json"',
      '',
    ].join('\n'),
  );
  chmodSync(join(bin, 'claude'), 0o755);
  return {
    bin,
    setAnswer: (json) => writeFileSync(join(bin, 'answer.json'), json),
    setVerdict: (json) => writeFileSync(join(bin, 'verdict.json'), json),
  };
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

export interface RpcAnswer {
  status: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  json: any;
  rawBody: string;
  requestSignature: string;
  replySignature?: string;
}

/**
 * A JSON-RPC request signed by `callerDir`'s identity, addressed to `recipient` (the server's public key, base64), posted to the
 * server at `url`. `now` is the time the signature names.
 */
export async function rpc(
  url: string,
  callerDir: string,
  method: string,
  params: unknown,
  recipient: string,
  now: number = Date.now(),
): Promise<RpcAnswer> {
  const identity = readIdentity(callerDir);
  if (!identity) throw new Error('no identity in the caller dir');
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
  const headers = signedHeaders(identity, A2A_PATH, body, recipient, now);
  const response = await fetch(`${url}${A2A_PATH}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body,
  });
  const rawBody = await response.text();
  return {
    status: response.status,
    json: JSON.parse(rawBody),
    rawBody,
    requestSignature: headers['x-a2a-sig'],
    replySignature: response.headers.get('x-a2a-reply-sig') ?? undefined,
  };
}

/** Asks GetTask until the task is no longer submitted or working, and returns that answer. */
export async function settle(url: string, callerDir: string, taskId: string, recipient: string): Promise<RpcAnswer> {
  for (let attempt = 0; attempt < 500; attempt += 1) {
    const answer = await rpc(url, callerDir, 'GetTask', { id: taskId }, recipient);
    const state = answer.json.result?.status?.state;
    if (state !== 'submitted' && state !== 'working') return answer;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`task ${taskId} did not settle`);
}
