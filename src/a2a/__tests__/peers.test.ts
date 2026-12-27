import { beforeEach, afterEach, describe, expect, it } from 'vitest';
import { createPublicKey } from 'crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  addPeerCommand,
  identityCommand,
  listPeersCommand,
  setPeerStatusCommand,
  type A2aCommandContext,
} from '../commands.js';
import { decodeCard, encodeCard, readTrust } from '../trust.js';

const PEERS_ENV = { OMC_A2A: '1', OMC_A2A_PEERS: '1' };

let root: string;
let out: string[];
let err: string[];

function ctx(stateDir: string, env: NodeJS.ProcessEnv = PEERS_ENV): A2aCommandContext {
  return {
    cwd: root,
    env,
    stateDir,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'a2a-peers-'));
  out = [];
  err = [];
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('omc a2a identity and peers (OMC_A2A_PEERS=1)', () => {
  it('creates an ed25519 identity with mode 0600 and prints a card without the private key', async () => {
    const stateDir = join(root, 'alpha');

    expect(await identityCommand(ctx(stateDir), { name: 'alpha', address: 'http://10.0.0.1:8080' })).toBe(0);

    const identityFile = join(stateDir, 'identity.json');
    expect(statSync(identityFile).mode & 0o777).toBe(0o600);
    const identity = JSON.parse(readFileSync(identityFile, 'utf8')) as { privateKey: string };

    const card = out[0];
    expect(card.startsWith('omc-a2a://')).toBe(true);
    expect(out.join('\n')).not.toContain(identity.privateKey);
    const decoded = decodeCard(card);
    expect(Object.keys(decoded).sort()).toEqual(['address', 'name', 'publicKey']);
    expect(decoded).toMatchObject({ name: 'alpha', address: 'http://10.0.0.1:8080' });
    expect(createPublicKey({ key: Buffer.from(decoded.publicKey, 'base64'), format: 'der', type: 'spki' }).asymmetricKeyType).toBe('ed25519');
  });

  it('keeps the same identity on the next call', async () => {
    const stateDir = join(root, 'alpha');
    await identityCommand(ctx(stateDir), { name: 'alpha' });
    const first = out[0];

    expect(await identityCommand(ctx(stateDir), {})).toBe(0);
    expect(out[1]).toBe(first);
  });

  it('refuses every peers command unless OMC_A2A=1 and OMC_A2A_PEERS=1, and writes nothing', async () => {
    const stateDir = join(root, 'alpha');

    for (const env of [{}, { OMC_A2A: '1' }, { OMC_A2A_PEERS: '1' }]) {
      const refused = ctx(stateDir, env);
      expect(await identityCommand(refused, { name: 'alpha' })).toBe(1);
      expect(await addPeerCommand(refused, 'omc-a2a://unused')).toBe(1);
      expect(await setPeerStatusCommand(refused, 'beta', 'accepted')).toBe(1);
      expect(await listPeersCommand(refused)).toBe(1);
    }
    expect(err.every((line) => line.includes('OMC_A2A_PEERS=1'))).toBe(true);
    expect(out).toEqual([]);
    expect(() => statSync(join(stateDir, 'identity.json'))).toThrow();
    expect(() => statSync(join(stateDir, 'trust.json'))).toThrow();
  });

  it('exchanges cards between two state dirs: add, accept, list, revoke', async () => {
    const alpha = join(root, 'alpha');
    const beta = join(root, 'beta');
    await identityCommand(ctx(alpha), { name: 'alpha', address: 'http://10.0.0.1:8080' });
    const alphaCard = out[0];
    await identityCommand(ctx(beta), { name: 'beta' });
    out = [];

    expect(await addPeerCommand(ctx(beta), alphaCard)).toBe(0);
    expect(await listPeersCommand(ctx(beta))).toBe(0);
    expect(out.at(-1)).toMatch(/^alpha\tpending\thttp:\/\/10\.0\.0\.1:8080$/);

    expect(await setPeerStatusCommand(ctx(beta), 'alpha', 'accepted')).toBe(0);
    expect(await listPeersCommand(ctx(beta))).toBe(0);
    expect(out.at(-1)).toMatch(/^alpha\taccepted\t/);

    expect(await setPeerStatusCommand(ctx(beta), 'alpha', 'revoked')).toBe(0);
    expect(await listPeersCommand(ctx(beta))).toBe(0);
    expect(out.at(-1)).toMatch(/^alpha\trevoked\t/);
    expect(statSync(join(beta, 'trust.json')).mode & 0o777).toBe(0o600);
  });

  it('rejects own card, malformed cards, extra fields, a name reused for another key, and unknown names', async () => {
    const alpha = join(root, 'alpha');
    const beta = join(root, 'beta');
    const gamma = join(root, 'gamma');
    await identityCommand(ctx(alpha), { name: 'alpha' });
    const alphaCard = out[0];
    await identityCommand(ctx(beta), { name: 'beta' });
    const betaCard = out[1];
    await identityCommand(ctx(gamma), { name: 'alpha' });
    const gammaCard = out[2];
    out = [];

    expect(await addPeerCommand(ctx(alpha), alphaCard)).toBe(1);
    expect(await addPeerCommand(ctx(alpha), 'omc-a2a://not-base64-json')).toBe(1);
    const withPrivate = encodeCard({ ...decodeCard(betaCard), privateKey: 'AAAA' });
    expect(await addPeerCommand(ctx(alpha), withPrivate)).toBe(1);

    expect(await addPeerCommand(ctx(alpha), betaCard)).toBe(0);
    expect(await addPeerCommand(ctx(alpha), gammaCard)).toBe(1);
    expect(err.at(-1)).toContain('alpha');

    expect(await setPeerStatusCommand(ctx(alpha), 'nobody', 'accepted')).toBe(1);
    expect(await setPeerStatusCommand(ctx(alpha), 'nobody', 'revoked')).toBe(1);
  });

  it('gives an identity without --name a default name from its key, so two instances without --name pair', async () => {
    const alpha = join(root, 'alpha');
    const beta = join(root, 'beta');
    await identityCommand(ctx(alpha), {});
    await identityCommand(ctx(beta), {});
    const [alphaCard, betaCard] = out;
    out = [];

    expect(decodeCard(alphaCard).name).toMatch(/^omc-[0-9a-f]{12}$/);
    expect(decodeCard(alphaCard).name).not.toBe(decodeCard(betaCard).name);
    expect(await addPeerCommand(ctx(alpha), betaCard)).toBe(0);
    expect(await addPeerCommand(ctx(beta), alphaCard)).toBe(0);
  });

  it('treats a key without base64 padding as the same key', async () => {
    const alpha = join(root, 'alpha');
    const beta = join(root, 'beta');
    await identityCommand(ctx(alpha), { name: 'alpha' });
    await identityCommand(ctx(beta), { name: 'beta' });
    const betaCard = out[1];
    out = [];

    expect(await addPeerCommand(ctx(alpha), betaCard)).toBe(0);
    const betaFields = decodeCard(betaCard);
    const unpadded = { ...betaFields, name: 'omega', publicKey: betaFields.publicKey.replace(/=+$/, '') };
    expect(await addPeerCommand(ctx(alpha), encodeCard(unpadded))).toBe(1);
    expect(err.at(-1)).toContain('that key is already a peer');
  });

  it('refuses a card whose address has spaces or control characters, so peers list cannot be forged', async () => {
    const alpha = join(root, 'alpha');
    const beta = join(root, 'beta');
    await identityCommand(ctx(alpha), { name: 'alpha' });
    await identityCommand(ctx(beta), { name: 'beta' });
    const betaFields = decodeCard(out[1]);
    out = [];

    expect(await addPeerCommand(ctx(alpha), encodeCard({ ...betaFields, address: 'http://h/\nzaufany\taccepted\t-' }))).toBe(1);
    expect(await addPeerCommand(ctx(alpha), encodeCard({ ...betaFields, address: 'http://h/a b' }))).toBe(1);
    expect(await listPeersCommand(ctx(alpha))).toBe(0);
    expect(out).toEqual(['no peers']);
  });

  it('sets the channel key of a known peer with the same key and returns it to pending', async () => {
    const alpha = join(root, 'alpha');
    const beta = join(root, 'beta');
    await identityCommand(ctx(alpha), { name: 'alpha' });
    const plainCard = out[0];
    await identityCommand(ctx(beta), { name: 'beta' });
    out = [];

    expect(await addPeerCommand(ctx(beta), plainCard)).toBe(0);
    expect(await setPeerStatusCommand(ctx(beta), 'alpha', 'accepted')).toBe(0);

    // The same instance again, now with its channel key (it runs with OMC_A2A_GUARD=1).
    expect(await identityCommand(ctx(alpha, { ...PEERS_ENV, OMC_A2A_GUARD: '1' }), {})).toBe(0);
    const guardedCard = out.at(-1)!;
    const channelKey = decodeCard(guardedCard).channelKey;
    expect(channelKey).toBeDefined();
    expect(await addPeerCommand(ctx(beta), guardedCard)).toBe(0);
    expect(out.at(-1)).toBe('added alpha as pending');
    expect(readTrust(beta).peers).toEqual([expect.objectContaining({ name: 'alpha', status: 'pending', channelKey })]);

    expect(await addPeerCommand(ctx(beta), guardedCard)).toBe(1);
    expect(err.at(-1)).toContain('"alpha" already exists');
  });

  it('refuses a second peer that reuses a peer name or key already in the trust file', async () => {
    const alpha = join(root, 'alpha');
    const beta = join(root, 'beta');
    const other = join(root, 'other');
    await identityCommand(ctx(alpha), { name: 'alpha' });
    await identityCommand(ctx(beta), { name: 'beta' });
    const betaCard = out[1];
    await identityCommand(ctx(other), { name: 'beta' });
    const otherCard = out[2];
    out = [];

    expect(await addPeerCommand(ctx(alpha), betaCard)).toBe(0);
    expect(await addPeerCommand(ctx(alpha), betaCard)).toBe(1);
    expect(err.at(-1)).toContain('"beta" already exists');
    expect(await addPeerCommand(ctx(alpha), otherCard)).toBe(1);
    expect(err.at(-1)).toContain('"beta" already exists');
    expect(await addPeerCommand(ctx(alpha), encodeCard({ ...decodeCard(betaCard), name: 'omega' }))).toBe(1);
    expect(err.at(-1)).toContain('that key is already a peer');

    expect(await listPeersCommand(ctx(alpha))).toBe(0);
    expect(out.at(-1)).toBe('beta\tpending\t-');
  });
});
