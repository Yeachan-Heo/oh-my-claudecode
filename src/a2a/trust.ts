/**
 * Peer identity and trust for `omc a2a peers`. Each state dir holds one ed25519
 * key pair (identity.json) and a trust file (trust.json) that records every
 * peer as pending, accepted or revoked.
 *
 * Peers exchange cards, not keys: a card carries the name, the optional
 * address and the public key. The private key stays in identity.json (mode
 * 0600) and never enters a card.
 */

import { createHash, createPublicKey, generateKeyPairSync } from 'crypto';
import { existsSync, mkdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { z } from 'zod';
import { atomicWriteFileSync } from '../lib/atomic-write.js';

const CARD_PREFIX = 'omc-a2a://';

const nameSchema = z.string().regex(/^[a-z0-9_-]+$/, 'name must match [a-z0-9_-]+');

const cardSchema = z
  .object({
    name: nameSchema,
    address: z.string().url().regex(/^[\x21-\x7e]+$/, 'address must not contain spaces or control characters').optional(),
    publicKey: z.string().min(1),
    /** X25519 key of the protected channel (OMC_A2A_GUARD=1); absent on a card made without it. */
    channelKey: z.string().min(1).optional(),
  })
  .strict();

export type PeerCard = z.infer<typeof cardSchema>;

const identitySchema = cardSchema.extend({ privateKey: z.string().min(1) }).strict();

export type Identity = z.infer<typeof identitySchema>;

export const PEER_STATUSES = ['pending', 'accepted', 'revoked'] as const;

export type PeerStatus = (typeof PEER_STATUSES)[number];

const trustSchema = z
  .object({
    peers: z.array(cardSchema.extend({ status: z.enum(PEER_STATUSES) }).strict()),
  })
  .strict();

export type TrustStore = z.infer<typeof trustSchema>;

export type TrustedPeer = TrustStore['peers'][number];

export function identityFile(stateDir: string): string {
  return join(stateDir, 'identity.json');
}

export function trustFile(stateDir: string): string {
  return join(stateDir, 'trust.json');
}

/** The key in canonical base64 SPKI form, or undefined when it is not an ed25519 public key. */
function canonicalEd25519PublicKey(publicKey: string): string | undefined {
  try {
    const key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ed25519') return undefined;
    return key.export({ type: 'spki', format: 'der' }).toString('base64');
  } catch {
    return undefined;
  }
}

/** A default identity name from the key, so two instances without --name never share one. */
export function defaultIdentityName(publicKey: string): string {
  return `omc-${createHash('sha256').update(Buffer.from(publicKey, 'base64')).digest('hex').slice(0, 12)}`;
}

/** Encodes the public fields of an identity or peer as `omc-a2a://<base64 JSON>`. */
export function encodeCard(card: object): string {
  return `${CARD_PREFIX}${Buffer.from(JSON.stringify(card), 'utf8').toString('base64')}`;
}

/** Validates a card object. Unknown fields are refused, so a card can never smuggle a private key in. */
export function parseCard(json: unknown): PeerCard {
  const parsed = cardSchema.safeParse(json);
  if (!parsed.success) throw new Error('the card has a missing, unknown or invalid field');
  const publicKey = canonicalEd25519PublicKey(parsed.data.publicKey);
  if (publicKey === undefined) throw new Error('the card public key is not an ed25519 key');
  return { ...parsed.data, publicKey };
}

/** Parses and validates a card. */
export function decodeCard(text: string): PeerCard {
  const trimmed = text.trim();
  if (!trimmed.startsWith(CARD_PREFIX)) throw new Error(`a card starts with ${CARD_PREFIX}`);
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(trimmed.slice(CARD_PREFIX.length), 'base64').toString('utf8'));
  } catch {
    throw new Error('the card is not base64-encoded JSON');
  }
  return parseCard(json);
}

export function cardOf(identity: Identity, channelKey?: string): PeerCard {
  return {
    name: identity.name,
    address: identity.address,
    publicKey: identity.publicKey,
    ...(channelKey !== undefined ? { channelKey } : {}),
  };
}

export function readIdentity(stateDir: string): Identity | undefined {
  const file = identityFile(stateDir);
  if (!existsSync(file)) return undefined;
  return identitySchema.parse(JSON.parse(readFileSync(file, 'utf8')));
}

export function createIdentity(stateDir: string, fields: { name?: string; address?: string }): Identity {
  const pair = generateKeyPairSync('ed25519');
  const publicKey = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
  const identity = identitySchema.parse({
    name: fields.name ?? defaultIdentityName(publicKey),
    address: fields.address,
    publicKey,
    privateKey: pair.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'),
  });
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  atomicWriteFileSync(identityFile(stateDir), `${JSON.stringify(identity, null, 2)}\n`);
  return identity;
}

export function readTrust(stateDir: string): TrustStore {
  const file = trustFile(stateDir);
  if (!existsSync(file)) return { peers: [] };
  return trustSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
}

export function writeTrust(stateDir: string, store: TrustStore): void {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  atomicWriteFileSync(trustFile(stateDir), `${JSON.stringify(store, null, 2)}\n`);
}

/**
 * Adds a card as a pending peer. A peer may not reuse this identity's key or name, or another peer's name or key.
 * A card of a known peer with the same key that brings a channel key the peer did not have, or a different one, sets that key
 * and returns the peer to pending: the owner accepts it again, and the fingerprint is compared again.
 */
export function addPendingPeer(store: TrustStore, card: PeerCard, identity: Identity): TrustStore {
  if (card.publicKey === identity.publicKey) throw new Error('that card is this identity');
  if (card.name === identity.name) throw new Error(`a peer cannot use this identity's name "${card.name}"`);
  const known = store.peers.find((peer) => peer.name === card.name);
  if (known) {
    const channelKey = card.channelKey;
    if (known.publicKey !== card.publicKey || channelKey === undefined || channelKey === known.channelKey) {
      throw new Error(`a peer named "${card.name}" already exists`);
    }
    return {
      peers: store.peers.map((peer) => (peer === known ? { ...peer, channelKey, status: 'pending' as const } : peer)),
    };
  }
  if (store.peers.some((peer) => peer.publicKey === card.publicKey)) throw new Error('that key is already a peer');
  return { peers: [...store.peers, { ...card, status: 'pending' }] };
}

export function setPeerStatus(store: TrustStore, name: string, status: PeerStatus): TrustStore {
  if (!store.peers.some((peer) => peer.name === name)) throw new Error(`no peer named "${name}"`);
  return { peers: store.peers.map((peer) => (peer.name === name ? { ...peer, status } : peer)) };
}
