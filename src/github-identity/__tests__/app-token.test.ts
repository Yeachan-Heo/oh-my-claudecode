/**
 * The installation token of a GitHub App (02c): the RS256 JWT, the request for a token narrowed to one repository, and the
 * checks on the reply before the token is used. A local HTTP server stands in for the GitHub API.
 */
import { createServer, type Server } from 'http';
import { createVerify, generateKeyPairSync } from 'crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createAppJwt, mintInstallationToken } from '../app-token.js';

const NOW = 1_700_000_000;
const keys = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});

interface Recorded {
  method: string;
  url: string;
  authorization: string | undefined;
  body: unknown;
}

type Scenario = 'one-repo' | 'two-repos' | 'wider-permissions' | 'extra-permission-key' | 'metadata-write' | 'no-repositories' | 'unauthorized';

let server: Server;
let baseUrl: string;
let scenario: Scenario;
let recorded: Recorded[] = [];

const decodePart = (part: string): unknown => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

function reply(raw: string): { status: number; body: unknown } {
  const requested = (JSON.parse(raw) as { permissions: Record<string, string> }).permissions;
  if (scenario === 'unauthorized') return { status: 401, body: { message: 'Bad credentials' } };
  const repositories =
    scenario === 'two-repos'
      ? [{ full_name: 'acme/widgets' }, { full_name: 'acme/other' }]
      : [{ full_name: 'acme/widgets' }];
  // As the real API does, every installation token also carries `metadata: read`, unless a scenario grants more.
  const granted = { metadata: scenario === 'metadata-write' ? 'write' : 'read', ...requested };
  const permissions =
    scenario === 'wider-permissions' ? { ...granted, contents: 'write' }
    : scenario === 'extra-permission-key' ? { ...granted, administration: 'read' }
    : granted;
  const named = scenario === 'no-repositories' ? {} : { repositories };
  return {
    status: 201,
    body: { token: 'ghs_test_token', expires_at: '2099-01-01T00:00:00Z', permissions, ...named },
  };
}

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk: Buffer) => {
      raw += chunk.toString('utf8');
    });
    req.on('end', () => {
      recorded.push({
        method: req.method ?? '',
        url: req.url ?? '',
        authorization: req.headers.authorization,
        body: raw ? JSON.parse(raw) : undefined,
      });
      const answer = reply(raw);
      res.writeHead(answer.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (typeof address !== 'object' || address === null) throw new Error('no port');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterEach(() => {
  recorded = [];
  scenario = 'one-repo';
});

afterAll(() => {
  server.close();
});

describe('GitHub App installation token', () => {
  it('signs a JWT with RS256 whose issuer is the app id and whose lifetime is at most ten minutes', () => {
    const jwt = createAppJwt(123, keys.privateKey, NOW);
    const [header, payload, signature] = jwt.split('.');
    expect(decodePart(header)).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(decodePart(payload)).toEqual({ iat: NOW - 60, exp: NOW + 540, iss: '123' });
    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${header}.${payload}`);
    expect(verifier.verify(keys.publicKey, Buffer.from(signature, 'base64url'))).toBe(true);
  });

  it('asks for a token narrowed to the one repository, with the configured permissions, and returns it', async () => {
    scenario = 'one-repo';
    const token = await mintInstallationToken({
      appId: 123,
      installationId: 77,
      repo: 'acme/widgets',
      permissions: { contents: 'read', issues: 'read' },
      privateKeyPem: keys.privateKey,
      apiBaseUrl: baseUrl,
      nowSec: NOW,
    });
    expect(token).toBe('ghs_test_token');
    expect(recorded).toHaveLength(1);
    expect(recorded[0].method).toBe('POST');
    expect(recorded[0].url).toBe('/app/installations/77/access_tokens');
    expect(recorded[0].body).toEqual({ repositories: ['widgets'], permissions: { contents: 'read', issues: 'read' } });
    const bearer = (recorded[0].authorization ?? '').replace(/^Bearer /, '');
    const [header, payload, signature] = bearer.split('.');
    expect(decodePart(payload)).toMatchObject({ iss: '123' });
    const verifier = createVerify('RSA-SHA256');
    verifier.update(`${header}.${payload}`);
    expect(verifier.verify(keys.publicKey, Buffer.from(signature, 'base64url'))).toBe(true);
  });

  it('accepts a repository name that differs only in letter case from the name GitHub returns', async () => {
    scenario = 'one-repo';
    const token = await mintInstallationToken({
      appId: 123,
      installationId: 77,
      repo: 'Acme/Widgets',
      permissions: { contents: 'read' },
      privateKeyPem: keys.privateKey,
      apiBaseUrl: baseUrl,
      nowSec: NOW,
    });
    expect(token).toBe('ghs_test_token');
  });

  it('refuses a reply that names two repositories instead of one', async () => {
    scenario = 'two-repos';
    await expect(
      mintInstallationToken({
        appId: 123,
        installationId: 77,
        repo: 'acme/widgets',
        permissions: { contents: 'read' },
        privateKeyPem: keys.privateKey,
        apiBaseUrl: baseUrl,
        nowSec: NOW,
      }),
    ).rejects.toThrow(/installation-mismatch/);
  });

  it('refuses a reply that grants more than the requested permissions', async () => {
    scenario = 'wider-permissions';
    await expect(
      mintInstallationToken({
        appId: 123,
        installationId: 77,
        repo: 'acme/widgets',
        permissions: { contents: 'read' },
        privateKeyPem: keys.privateKey,
        apiBaseUrl: baseUrl,
        nowSec: NOW,
      }),
    ).rejects.toThrow(/permissions-mismatch/);
  });

  it('refuses a reply that grants metadata write when it was not asked for', async () => {
    scenario = 'metadata-write';
    await expect(
      mintInstallationToken({
        appId: 123,
        installationId: 77,
        repo: 'acme/widgets',
        permissions: { contents: 'read' },
        privateKeyPem: keys.privateKey,
        apiBaseUrl: baseUrl,
        nowSec: NOW,
      }),
    ).rejects.toThrow(/permissions-mismatch: the app token grants metadata: write/);
  });

  it('refuses a reply that grants a permission key that was not asked for, and a reply without repositories', async () => {
    const mint = () =>
      mintInstallationToken({
        appId: 123,
        installationId: 77,
        repo: 'acme/widgets',
        permissions: { contents: 'read' },
        privateKeyPem: keys.privateKey,
        apiBaseUrl: baseUrl,
        nowSec: NOW,
      });
    scenario = 'extra-permission-key';
    await expect(mint()).rejects.toThrow(/permissions-mismatch: the app token grants administration/);
    scenario = 'no-repositories';
    await expect(mint()).rejects.toThrow(/installation-mismatch/);
  });

  it('reports a refused request by its status, without the reply body', async () => {
    scenario = 'unauthorized';
    const failure = await mintInstallationToken({
      appId: 123,
      installationId: 77,
      repo: 'acme/widgets',
      permissions: { contents: 'read' },
      privateKeyPem: keys.privateKey,
      apiBaseUrl: baseUrl,
      nowSec: NOW,
    }).then(() => undefined, (error: Error) => error);
    expect(failure?.message).toMatch(/HTTP 401/);
    expect(failure?.message).not.toContain('Bad credentials');
  });
});
