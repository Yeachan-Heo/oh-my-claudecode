import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createServer, type Server } from 'http';
import { generateKeyPairSync, sign as cryptoSign, type KeyObject } from 'crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { verifyAgentCardSignature } from '../signature.js';
import { discoverAgent, type A2aCommandContext } from '../commands.js';
import { fetchAgentCard } from '../card.js';
import type { A2aAgentEntry } from '../registry.js';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'a2a-sdk');

let root: string;
let jwksPath: string;
let server: Server | undefined;
let out: string[];
let err: string[];

function card(name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(FIXTURES, `${name}.json`), 'utf8')) as Record<string, unknown>;
}

function trusted(): NodeJS.ProcessEnv {
  return { OMC_A2A_TRUSTED_SIGNERS: jwksPath };
}

/** Canonical JSON with sorted keys, as the card signature payload is built. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/** A card whose signature is valid for its body under `key`, with the header alg and kid as given. */
function signCard(body: Record<string, unknown>, key: KeyObject, headerAlg: string, kid: string): Record<string, unknown> {
  const protectedHeader = Buffer.from(JSON.stringify({ alg: headerAlg, kid, typ: 'JOSE' })).toString('base64url');
  const input = Buffer.from(`${protectedHeader}.${Buffer.from(canonical(body)).toString('base64url')}`);
  const signature = cryptoSign('sha256', input, key.asymmetricKeyType === 'ec' ? { key, dsaEncoding: 'ieee-p1363' } : key);
  return { ...body, signatures: [{ protected: protectedHeader, signature: signature.toString('base64url') }] };
}

/** A JWKS in the test root with one EC key (kid probe-ec) and one RSA key (kid probe-rsa); the private keys are returned. */
function probeTrust(): { env: NodeJS.ProcessEnv; ec: KeyObject; rsa: KeyObject } {
  const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const file = join(root, 'probe-jwks.json');
  writeFileSync(
    file,
    JSON.stringify({
      keys: [
        { ...ec.publicKey.export({ format: 'jwk' }), kid: 'probe-ec' },
        { ...rsa.publicKey.export({ format: 'jwk' }), kid: 'probe-rsa' },
      ],
    }),
  );
  return { env: { OMC_A2A_TRUSTED_SIGNERS: file }, ec: ec.privateKey, rsa: rsa.privateKey };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'a2a-signature-'));
  jwksPath = join(FIXTURES, 'jwks.json');
  out = [];
  err = [];
  server = undefined;
});

afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server?.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});

describe('agent card signature with the official SDK output', () => {
  it.each(['es', 'ed', 'rs'])('accepts a %s-signed card, with and without empty values', (alg) => {
    expect(() => verifyAgentCardSignature(card(`${alg}-streaming-true`), trusted())).not.toThrow();
    expect(() => verifyAgentCardSignature(card(`${alg}-empty-capabilities`), trusted())).not.toThrow();
  });

  it('refuses a card whose content changed after signing', () => {
    const tampered = { ...card('es-streaming-true'), name: 'Evil Agent' };
    expect(() => verifyAgentCardSignature(tampered, trusted())).toThrow('No valid signature');
  });

  it('refuses a valid signature whose kid is not in the trusted set', () => {
    const probe = probeTrust();
    const body = { name: 'Probe', protocolVersion: '1.0' };
    expect(() => verifyAgentCardSignature(signCard(body, probe.ec, 'ES256', 'probe-ec'), probe.env)).not.toThrow();
    expect(() => verifyAgentCardSignature(signCard(body, probe.ec, 'ES256', 'unknown'), probe.env)).toThrow(
      'No valid signature',
    );
  });

  it('refuses an algorithm that does not match the key type, so a valid RSA signature cannot pass as ES256', () => {
    const probe = probeTrust();
    const body = { name: 'Probe', protocolVersion: '1.0' };
    expect(() => verifyAgentCardSignature(signCard(body, probe.rsa, 'RS256', 'probe-rsa'), probe.env)).not.toThrow();
    expect(() => verifyAgentCardSignature(signCard(body, probe.rsa, 'ES256', 'probe-rsa'), probe.env)).toThrow(
      'No valid signature',
    );
  });

  it('does nothing while OMC_A2A_TRUSTED_SIGNERS is unset, so a tampered card still passes', () => {
    const tampered = { ...card('es-streaming-true'), name: 'Evil Agent' };
    expect(() => verifyAgentCardSignature(tampered, {})).not.toThrow();
  });

  it('accepts an unsigned card unless OMC_A2A_REQUIRE_CARD_SIGNATURE=1', () => {
    const unsigned = { ...card('es-streaming-true'), signatures: undefined };
    expect(() => verifyAgentCardSignature(unsigned, trusted())).not.toThrow();
    expect(() =>
      verifyAgentCardSignature(unsigned, { ...trusted(), OMC_A2A_REQUIRE_CARD_SIGNATURE: '1' }),
    ).toThrow('no signature');
  });

  it('refuses OMC_A2A_REQUIRE_CARD_SIGNATURE=1 without a trusted set, instead of skipping the check', () => {
    expect(() => verifyAgentCardSignature(card('es-streaming-true'), { OMC_A2A_REQUIRE_CARD_SIGNATURE: '1' })).toThrow(
      'OMC_A2A_TRUSTED_SIGNERS',
    );
  });

  it('refuses a card with an invalid signature even when signatures are not required', () => {
    const tampered = { ...card('rs-streaming-true'), description: 'changed' };
    expect(() => verifyAgentCardSignature(tampered, trusted())).toThrow('No valid signature');
  });
});

describe('discover refuses a card that fails the signature check', () => {
  it('does not print the card or add it when its signature does not verify', async () => {
    const tampered = { ...card('es-streaming-true'), name: 'Evil Agent' };
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(tampered));
    });
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    const ctx: A2aCommandContext = {
      cwd: root,
      userConfigDir: join(root, 'user'),
      env: { OMC_A2A: '1', ...trusted() },
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    };
    const code = await discoverAgent(ctx, `http://127.0.0.1:${address.port}/card.json`, 'partner');
    expect(code).toBe(1);
    expect(out).toEqual([]);
    expect(err.join('\n')).toContain('No valid signature');
  });
});

describe('fetchAgentCard checks the signature of the card it uses', () => {
  function entry(overrides: Partial<A2aAgentEntry>): A2aAgentEntry {
    return {
      name: 'partner',
      source: 'user',
      file: join(root, 'a2a-agents.json'),
      capabilities: [],
      enabled: true,
      timeoutSeconds: 5,
      ...overrides,
    };
  }

  it('refuses an inline card whose signed body was changed', async () => {
    const tampered = { ...card('es-streaming-true'), name: 'Evil Agent' };
    await expect(fetchAgentCard(entry({ agentCardJson: tampered }), trusted())).rejects.toThrow('No valid signature');
  });

  it('refuses a card fetched from a URL whose signed body was changed', async () => {
    const tampered = { ...card('es-streaming-true'), name: 'Evil Agent' };
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(tampered));
    });
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    await expect(
      fetchAgentCard(entry({ agentCardUrl: `http://127.0.0.1:${address.port}/card.json` }), trusted()),
    ).rejects.toThrow('No valid signature');
  });

  it('does not follow a redirect of an authenticated card request, so the key is not sent to the target', async () => {
    let movedRequests = 0;
    server = createServer((req, res) => {
      if (req.url === '/moved.json') {
        movedRequests += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(card('es-streaming-true')));
        return;
      }
      if (req.headers['x-api-key'] !== 'KEY') {
        res.writeHead(401);
        res.end();
        return;
      }
      res.writeHead(302, { location: '/moved.json' });
      res.end();
    });
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    const agent = entry({ agentCardUrl: `http://127.0.0.1:${address.port}/card.json`, auth: { type: 'apiKey', key: 'KEY' } });
    await expect(fetchAgentCard(agent, {})).rejects.toThrow('HTTP 302');
    expect(movedRequests).toBe(0);
  });
});
