/**
 * Protected channel of the A2A server (switch OMC_A2A_GUARD=1). Each instance keeps an X25519 key pair beside its ed25519
 * identity (channel.json, mode 0600); the public key travels in the card. A message travels as one sealed envelope: an
 * ephemeral X25519 key, HKDF-SHA256 over the shared secret, and AES-256-GCM. A relay or a sniffer sees no plaintext.
 *
 * knockUntilDecided asks an unknown instance to become a peer, again every 30 seconds, until it is accepted or revoked.
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../lib/atomic-write.js';

export interface ChannelKeys {
  /** SPKI DER, base64. */
  publicKey: string;
  /** PKCS8 DER, base64. */
  privateKey: string;
}

/** The keys of one peer as the fingerprint sees them: its identity key and its channel key. */
export interface PeerKeys {
  publicKey: string;
  channelKey: string;
}

export interface Envelope {
  v: 1;
  epk: string;
  iv: string;
  tag: string;
  ct: string;
}

const KNOCK_INTERVAL_MS = 30_000;
/** The longest wait for the owner's decision on a knock. */
const KNOCK_TIMEOUT_MS = 30 * 60_000;
const HKDF_INFO = Buffer.from('omc-a2a-channel-v1', 'utf8');

function channelFile(stateDir: string): string {
  return join(stateDir, 'channel.json');
}

export function readChannel(stateDir: string): ChannelKeys | undefined {
  const file = channelFile(stateDir);
  if (!existsSync(file)) return undefined;
  return JSON.parse(readFileSync(file, 'utf8')) as ChannelKeys;
}

/** The channel key pair of this state dir, created on first use. */
export function ensureChannelKeys(stateDir: string): ChannelKeys {
  const existing = readChannel(stateDir);
  if (existing) return existing;
  const pair = generateKeyPairSync('x25519');
  const keys: ChannelKeys = {
    publicKey: pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
    privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
  };
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  atomicWriteFileSync(channelFile(stateDir), `${JSON.stringify(keys, null, 2)}\n`);
  chmodSync(channelFile(stateDir), 0o600);
  return keys;
}

/**
 * The fingerprint of a pair of instances: SHA-256 over both instances' keys in a fixed order, so both sides print the same
 * value. The two sides compare it outside the channel before they accept each other.
 */
export function channelFingerprint(a: PeerKeys, b: PeerKeys): string {
  const parts = [a, b].map((keys) => `${keys.publicKey}|${keys.channelKey}`).sort();
  return createHash('sha256').update(parts.join('\n'), 'utf8').digest('hex');
}

function deriveKey(shared: Buffer, ephemeralPublic: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', shared, ephemeralPublic, HKDF_INFO, 32));
}

/** Seals a text for the recipient's channel key. The sender needs no key of its own. */
export function seal(plaintext: string, recipientChannelKey: string): Envelope {
  const recipient = createPublicKey({ key: Buffer.from(recipientChannelKey, 'base64'), format: 'der', type: 'spki' });
  const ephemeral = generateKeyPairSync('x25519');
  const shared = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: recipient });
  const ephemeralPublic = ephemeral.publicKey.export({ type: 'spki', format: 'der' });
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', deriveKey(shared, ephemeralPublic), iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return {
    v: 1,
    epk: ephemeralPublic.toString('base64'),
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    ct: ct.toString('base64'),
  };
}

/** Opens an envelope with this instance's channel private key. A wrong key or a changed envelope throws. */
export function open(envelope: Envelope, privateKey: string): string {
  if (envelope.v !== 1) throw new Error('unknown envelope version');
  const own = createPrivateKey({ key: Buffer.from(privateKey, 'base64'), format: 'der', type: 'pkcs8' });
  const ephemeralPublic = Buffer.from(envelope.epk, 'base64');
  const shared = diffieHellman({
    privateKey: own,
    publicKey: createPublicKey({ key: ephemeralPublic, format: 'der', type: 'spki' }),
  });
  const decipher = createDecipheriv('aes-256-gcm', deriveKey(shared, ephemeralPublic), Buffer.from(envelope.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(envelope.ct, 'base64')), decipher.final()]).toString('utf8');
}

/**
 * Sends the knock now and then every intervalMs, until isDecided reports that the peer is accepted or revoked, or until timeoutMs
 * has passed. Resolves 'decided' or 'timeout'. A send that throws ends the wait with that error: the send decides which failures
 * are worth another knock, and a refusal is not one of them.
 */
export async function knockUntilDecided(options: {
  send(): Promise<void>;
  isDecided(): boolean;
  intervalMs?: number;
  timeoutMs?: number;
}): Promise<'decided' | 'timeout'> {
  const interval = options.intervalMs ?? KNOCK_INTERVAL_MS;
  const deadline = Date.now() + (options.timeoutMs ?? KNOCK_TIMEOUT_MS);
  while (!options.isDecided()) {
    if (Date.now() >= deadline) return 'timeout';
    await options.send();
    // An answer that decides the peer ends the wait at once, without another interval.
    if (options.isDecided()) return 'decided';
    await new Promise<void>((resolve) => setTimeout(resolve, interval));
  }
  return 'decided';
}
