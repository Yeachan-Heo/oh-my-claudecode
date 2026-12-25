import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash } from 'crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { buildAuthHeaders } from '../auth.js';
import { loginAgent, type A2aCommandContext } from '../commands.js';
import { fetchWithAuthRetry } from '../card.js';
import { codeChallenge, oauthTokenFile } from '../oauth.js';
import { userAgentsFile, type A2aAgentEntry } from '../registry.js';

const ORIGINAL_CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR;
const CODE = 'CODE-1';

let root: string;
let browser: string;
let server: Server;
let base: string;
let authorizeQuery: URLSearchParams | undefined;
let authorizeMode: 'ok' | 'foreign-state' | 'access-denied' = 'ok';
let tokenForms: URLSearchParams[];
let resourceAuth: Array<string | undefined>;
let out: string[];
let err: string[];

/** Fake authorization server, token endpoint and resource on loopback. */
function handle(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? '/', base);
  if (url.pathname === '/authorize') {
    authorizeQuery = url.searchParams;
    const target = new URL(url.searchParams.get('redirect_uri') ?? '');
    if (authorizeMode === 'access-denied') {
      target.searchParams.set('error', 'access_denied');
    } else {
      target.searchParams.set('code', CODE);
      target.searchParams.set('state', authorizeMode === 'foreign-state' ? 'not-the-state' : (url.searchParams.get('state') ?? ''));
    }
    res.writeHead(302, { location: target.toString() });
    res.end();
    return;
  }
  if (url.pathname === '/token') {
    let body = '';
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8');
    });
    req.on('end', () => {
      const form = new URLSearchParams(body);
      tokenForms.push(form);
      res.setHeader('content-type', 'application/json');
      if (form.get('grant_type') === 'authorization_code') {
        const verifier = form.get('code_verifier') ?? '';
        const challenge = createHash('sha256').update(verifier).digest('base64url');
        if (
          form.get('code') === CODE &&
          challenge === authorizeQuery?.get('code_challenge') &&
          form.get('redirect_uri') === authorizeQuery?.get('redirect_uri')
        ) {
          res.end(JSON.stringify({ access_token: 'AT-1', token_type: 'Bearer', expires_in: 3600, refresh_token: 'RT-1' }));
          return;
        }
      }
      if (form.get('grant_type') === 'refresh_token' && form.get('refresh_token') === 'RT-1') {
        res.end(JSON.stringify({ access_token: 'AT-2', token_type: 'Bearer', expires_in: 3600 }));
        return;
      }
      if (form.get('grant_type') === 'refresh_token' && form.get('refresh_token') === 'RT-TEXT') {
        res.end(JSON.stringify({ access_token: 'AT-3', token_type: 'Bearer', expires_in: '3600' }));
        return;
      }
      res.writeHead(400);
      res.end(JSON.stringify({ error: 'invalid_grant' }));
    });
    return;
  }
  if (url.pathname === '/redirect') {
    // A token endpoint that moves the request elsewhere: the client must not send the secret again.
    res.writeHead(307, { location: `${base}/token` });
    res.end();
    return;
  }
  if (url.pathname === '/revoked') {
    // A resource that refuses the access token AT-1, the way a revoked token is refused.
    res.writeHead(req.headers.authorization === 'Bearer AT-2' ? 200 : 401);
    res.end();
    return;
  }
  if (url.pathname === '/card.json') {
    res.setHeader('content-type', 'application/json');
    res.end(
      JSON.stringify({
        name: 'Card',
        protocolVersion: '0.3.0',
        securitySchemes: {
          oauth: {
            type: 'oauth2',
            flows: {
              authorizationCode: { authorizationUrl: `${base}/authorize`, tokenUrl: `${base}/token`, scopes: { tasks: 'Run tasks' } },
            },
          },
        },
      }),
    );
    return;
  }
  if (url.pathname === '/protected-card.json') {
    // A card that needs a credential: a fetch without one is refused.
    res.writeHead(401);
    res.end();
    return;
  }
  if (url.pathname === '/task') {
    resourceAuth.push(req.headers.authorization);
    res.writeHead(200);
    res.end('ok');
    return;
  }
  res.writeHead(404);
  res.end();
}

function oauthAgent(auth: Record<string, unknown>, overrides: Partial<A2aAgentEntry> = {}): A2aAgentEntry {
  return {
    name: 'oauth-agent',
    source: 'user',
    file: userAgentsFile(),
    agentCardUrl: `${base}/card.json`,
    capabilities: [],
    enabled: true,
    timeoutSeconds: 5,
    auth: auth as A2aAgentEntry['auth'],
    ...overrides,
  };
}

function ctx(env: NodeJS.ProcessEnv = { OMC_A2A: '1', BROWSER: browser, PATH: process.env.PATH ?? '' }): A2aCommandContext {
  return {
    cwd: root,
    env,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  };
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value), 'utf8');
}

function writeTokens(tokens: Record<string, unknown>): void {
  writeJson(oauthTokenFile('oauth-agent'), { client_id: 'omc', agent_card_url: `${base}/card.json`, ...tokens });
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'a2a-oauth-'));
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  browser = join(root, 'browser.mjs');
  // The fake browser: it requests the authorization URL and lets the redirect reach the loopback callback.
  writeFileSync(browser, '#!/usr/bin/env node\nfetch(process.argv[2]).catch(() => process.exit(1));\n', 'utf8');
  chmodSync(browser, 0o755);
  authorizeQuery = undefined;
  authorizeMode = 'ok';
  tokenForms = [];
  resourceAuth = [];
  out = [];
  err = [];
  server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  base = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  if (ORIGINAL_CONFIG_DIR === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = ORIGINAL_CONFIG_DIR;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});

describe('PKCE code challenge', () => {
  it('is the unpadded base64url SHA-256 of the verifier (S256)', () => {
    expect(codeChallenge('abc')).toBe(createHash('sha256').update('abc').digest('base64url'));
  });
});

describe('omc a2a login', () => {
  it('runs the authorization code flow with PKCE and stores 0600 tokens the next request can use', async () => {
    writeJson(userAgentsFile(), [
      {
        name: 'oauth-agent',
        agent_card_url: `${base}/card.json`,
        auth: {
          type: 'oauth',
          client_id: 'omc',
          scopes: ['tasks'],
          authorization_url: `${base}/authorize`,
          token_url: `${base}/token`,
        },
      },
    ]);

    expect(await loginAgent(ctx(), 'oauth-agent')).toBe(0);

    expect(authorizeQuery?.get('response_type')).toBe('code');
    expect(authorizeQuery?.get('client_id')).toBe('omc');
    expect(authorizeQuery?.get('code_challenge_method')).toBe('S256');
    expect(authorizeQuery?.get('scope')).toBe('tasks');
    expect(authorizeQuery?.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);

    const file = oauthTokenFile('oauth-agent');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, 'utf8')).access_token).toBe('AT-1');
    expect(out.join('\n')).not.toContain('AT-1');

    const agent = oauthAgent({ type: 'oauth', client_id: 'omc' });
    const response = await fetchWithAuthRetry(agent, `${base}/task`, {});
    expect(response.status).toBe(200);
    expect(resourceAuth).toEqual(['Bearer AT-1']);
  });

  it('takes the endpoints from the agent card when the entry does not set them', async () => {
    const card = {
      name: 'Card',
      protocolVersion: '0.3.0',
      securitySchemes: {
        oauth: {
          type: 'oauth2',
          flows: {
            authorizationCode: { authorizationUrl: `${base}/authorize`, tokenUrl: `${base}/token`, scopes: {} },
          },
        },
      },
    };
    writeJson(userAgentsFile(), [
      { name: 'oauth-agent', agent_card_json: card, auth: { type: 'oauth', client_id: 'omc' } },
    ]);

    expect(await loginAgent(ctx(), 'oauth-agent')).toBe(0);
    expect(JSON.parse(readFileSync(oauthTokenFile('oauth-agent'), 'utf8')).access_token).toBe('AT-1');
  });

  it('refuses an authorization URL that is plain http and not loopback, before opening a browser', async () => {
    writeJson(userAgentsFile(), [
      {
        name: 'oauth-agent',
        agent_card_url: `${base}/card.json`,
        auth: { type: 'oauth', client_id: 'omc', authorization_url: 'http://example.com/authorize', token_url: `${base}/token` },
      },
    ]);

    expect(await loginAgent(ctx(), 'oauth-agent')).toBe(1);
    expect(err.join('\n')).toContain('https');
    expect(authorizeQuery).toBeUndefined();
  });

  it('reads the endpoints and the scopes from the card when the entry sets none', async () => {
    writeJson(userAgentsFile(), [{ name: 'oauth-agent', agent_card_url: `${base}/card.json`, auth: { type: 'oauth', client_id: 'omc' } }]);
    expect(await loginAgent(ctx(), 'oauth-agent')).toBe(0);
    expect(authorizeQuery?.get('scope')).toBe('tasks');
    expect(JSON.parse(readFileSync(oauthTokenFile('oauth-agent'), 'utf8')).access_token).toBe('AT-1');
  });

  it('reads the endpoints from an agent card in the 1.0 shape (oauth2SecurityScheme)', async () => {
    const card = {
      name: 'Card',
      protocolVersion: '1.0',
      securitySchemes: {
        oauth: {
          oauth2SecurityScheme: {
            flows: { authorizationCode: { authorizationUrl: `${base}/authorize`, tokenUrl: `${base}/token`, scopes: {} } },
          },
        },
      },
    };
    writeJson(userAgentsFile(), [{ name: 'oauth-agent', agent_card_json: card, auth: { type: 'oauth', client_id: 'omc' } }]);
    expect(await loginAgent(ctx(), 'oauth-agent')).toBe(0);
    expect(JSON.parse(readFileSync(oauthTokenFile('oauth-agent'), 'utf8')).access_token).toBe('AT-1');
  });

  it('names the fix when a protected card is read for login, and opens no browser', async () => {
    writeJson(userAgentsFile(), [{ name: 'oauth-agent', agent_card_url: `${base}/protected-card.json`, auth: { type: 'oauth', client_id: 'omc' } }]);
    expect(await loginAgent(ctx(), 'oauth-agent')).toBe(1);
    expect(err.join('\n')).toContain('is protected (HTTP 401)');
    expect(err.join('\n')).toContain('authorization_url and token_url');
    expect(authorizeQuery).toBeUndefined();
  });

  it('refuses a callback with another state or with error=access_denied, and stores nothing', async () => {
    writeJson(userAgentsFile(), [
      {
        name: 'oauth-agent',
        agent_card_url: `${base}/card.json`,
        auth: { type: 'oauth', client_id: 'omc', authorization_url: `${base}/authorize`, token_url: `${base}/token` },
      },
    ]);
    for (const mode of ['foreign-state', 'access-denied'] as const) {
      authorizeMode = mode;
      err = [];
      expect(await loginAgent(ctx(), 'oauth-agent')).toBe(1);
      expect(err.join('\n')).toContain('login failed');
      expect(() => readFileSync(oauthTokenFile('oauth-agent'))).toThrow();
    }
    expect(tokenForms).toHaveLength(0);
  });

  it('refuses a token URL that is plain http off loopback before opening the browser', async () => {
    writeJson(userAgentsFile(), [
      {
        name: 'oauth-agent',
        agent_card_url: `${base}/card.json`,
        auth: { type: 'oauth', client_id: 'omc', authorization_url: `${base}/authorize`, token_url: 'http://example.com/token' },
      },
    ]);
    expect(await loginAgent(ctx(), 'oauth-agent')).toBe(1);
    expect(err.join('\n')).toContain('must use https');
    expect(authorizeQuery).toBeUndefined();
  });

  it('sends client_id and client_secret with the code exchange and with the refresh', async () => {
    writeJson(userAgentsFile(), [
      {
        name: 'oauth-agent',
        agent_card_url: `${base}/card.json`,
        auth: { type: 'oauth', client_id: 'omc', client_secret: 'CS-1', authorization_url: `${base}/authorize`, token_url: `${base}/token` },
      },
    ]);
    expect(await loginAgent(ctx(), 'oauth-agent')).toBe(0);
    expect(tokenForms[0].get('client_id')).toBe('omc');
    expect(tokenForms[0].get('client_secret')).toBe('CS-1');

    writeTokens({ access_token: 'AT-1', refresh_token: 'RT-1', expires_at: Date.now() - 1000, token_url: `${base}/token` });
    await buildAuthHeaders(oauthAgent({ type: 'oauth', client_id: 'omc', client_secret: 'CS-1' }), `${base}/task`);
    expect(tokenForms.at(-1)?.get('grant_type')).toBe('refresh_token');
    expect(tokenForms.at(-1)?.get('client_id')).toBe('omc');
    expect(tokenForms.at(-1)?.get('client_secret')).toBe('CS-1');
  });

  it('refuses while OMC_A2A is off and for an entry that does not use oauth', async () => {
    writeJson(userAgentsFile(), [{ name: 'oauth-agent', agent_card_url: `${base}/card.json`, auth: { type: 'apiKey', key: 'k' } }]);
    expect(await loginAgent(ctx({}), 'oauth-agent')).toBe(1);
    expect(err.join('\n')).toContain('OMC_A2A=1');

    err = [];
    expect(await loginAgent(ctx(), 'oauth-agent')).toBe(1);
    expect(err.join('\n')).toContain('does not use oauth');
  });
});

describe('oauth access tokens', () => {
  it('sends the stored access token while it is not near expiry, without a token request', async () => {
    writeTokens({ access_token: 'AT-1', expires_at: Date.now() + 3_600_000, token_url: `${base}/token` });
    const headers = await buildAuthHeaders(oauthAgent({ type: 'oauth', client_id: 'omc' }), `${base}/task`);
    expect(headers).toEqual({ Authorization: 'Bearer AT-1' });
    expect(tokenForms).toHaveLength(0);
  });

  it('refreshes an expired access token with the refresh token and keeps the refresh token', async () => {
    writeTokens({ access_token: 'AT-1', refresh_token: 'RT-1', expires_at: Date.now() - 1000, token_url: `${base}/token` });
    const headers = await buildAuthHeaders(oauthAgent({ type: 'oauth', client_id: 'omc' }), `${base}/task`);
    expect(headers).toEqual({ Authorization: 'Bearer AT-2' });
    expect(tokenForms.at(-1)?.get('grant_type')).toBe('refresh_token');
    const stored = JSON.parse(readFileSync(oauthTokenFile('oauth-agent'), 'utf8'));
    expect(stored.access_token).toBe('AT-2');
    expect(stored.refresh_token).toBe('RT-1');
    expect(stored.expires_at).toBeGreaterThan(Date.now());
  });

  it('refuses a stored token once the entry names another client, card or token URL, without a request', async () => {
    writeTokens({ access_token: 'AT-1', refresh_token: 'RT-1', expires_at: Date.now() - 1000, token_url: `${base}/token` });
    await expect(buildAuthHeaders(oauthAgent({ type: 'oauth', client_id: 'other' }), `${base}/task`)).rejects.toThrow(
      'omc a2a login oauth-agent',
    );
    await expect(
      buildAuthHeaders(oauthAgent({ type: 'oauth', client_id: 'omc' }, { agentCardUrl: `${base}/moved.json` }), `${base}/task`),
    ).rejects.toThrow('another agent card');
    await expect(
      buildAuthHeaders(oauthAgent({ type: 'oauth', client_id: 'omc', token_url: `${base}/elsewhere` }), `${base}/task`),
    ).rejects.toThrow('another agent card');
    expect(tokenForms).toHaveLength(0);
    expect(resourceAuth).toHaveLength(0);
  });

  it('refuses to send a refresh to a token URL that is plain http and not loopback', async () => {
    writeTokens({ access_token: 'AT-1', refresh_token: 'RT-1', expires_at: Date.now() - 1000, token_url: 'http://example.com/token' });
    await expect(buildAuthHeaders(oauthAgent({ type: 'oauth', client_id: 'omc' }), `${base}/task`)).rejects.toThrow('https');
  });

  it('names the login command when no token is stored, without a network request', async () => {
    await expect(buildAuthHeaders(oauthAgent({ type: 'oauth', client_id: 'omc' }), `${base}/task`)).rejects.toThrow(
      'omc a2a login oauth-agent',
    );
    expect(resourceAuth).toHaveLength(0);
  });

  it('refreshes and retries once when the resource refuses a token that is not yet near expiry', async () => {
    writeTokens({ access_token: 'AT-1', refresh_token: 'RT-1', expires_at: Date.now() + 3_600_000, token_url: `${base}/token` });
    const response = await fetchWithAuthRetry(oauthAgent({ type: 'oauth', client_id: 'omc' }), `${base}/revoked`, {});
    expect(response.status).toBe(200);
    expect(tokenForms.at(-1)?.get('grant_type')).toBe('refresh_token');
    expect(JSON.parse(readFileSync(oauthTokenFile('oauth-agent'), 'utf8')).access_token).toBe('AT-2');
  });

  it('does not follow a redirect from the token endpoint, so the secret is not sent again', async () => {
    writeTokens({ access_token: 'AT-1', refresh_token: 'RT-1', expires_at: Date.now() - 1000, token_url: `${base}/redirect` });
    await expect(buildAuthHeaders(oauthAgent({ type: 'oauth', client_id: 'omc' }), `${base}/task`)).rejects.toThrow('HTTP 307');
    expect(tokenForms).toHaveLength(0);
  });

  it('reads an expires_in sent as a string as the token lifetime', async () => {
    writeTokens({ access_token: 'AT-1', refresh_token: 'RT-TEXT', expires_at: Date.now() - 1000, token_url: `${base}/token` });
    const headers = await buildAuthHeaders(oauthAgent({ type: 'oauth', client_id: 'omc' }), `${base}/task`);
    expect(headers).toEqual({ Authorization: 'Bearer AT-3' });
    expect(JSON.parse(readFileSync(oauthTokenFile('oauth-agent'), 'utf8')).expires_at).toBeGreaterThan(Date.now());
  });
});
