import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { readEffectRecord } from '../../features/effect-journal/journal.js';
import { deliverOnce, scopeOf } from '../deliver.js';
import { writeStoredTokens } from '../oauth.js';
import type { A2aAgentEntry } from '../registry.js';

let root: string;
let stateDir: string;
let savedConfigDir: string | undefined;
let server: Server;
let baseUrl: string;
let sends: number;
let lastAuthorization: string | undefined;

function startServer(): Promise<void> {
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let body = '';
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8');
    });
    req.on('end', () => {
      const rpc = JSON.parse(body) as { id: number; method: string };
      if (rpc.method === 'message/send') {
        sends++;
        lastAuthorization = req.headers.authorization;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: rpc.id,
          result: { kind: 'task', id: 'task-1', contextId: 'ctx-1', status: { state: 'submitted' }, artifacts: [] },
        }),
      );
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('no port');
      baseUrl = `http://127.0.0.1:${address.port}`;
      resolve();
    });
  });
}

/** An OAuth registry agent whose card is inline, so the only credential read is the one under test. */
function oauthAgent(): A2aAgentEntry {
  return {
    name: 'peer',
    source: 'user',
    file: join(root, 'a2a-agents.json'),
    agentCardUrl: `${baseUrl}/card`,
    agentCardJson: { name: 'Peer', protocolVersion: '0.3.0', url: `${baseUrl}/rpc` },
    auth: { type: 'oauth', client_id: 'client-1', token_url: `${baseUrl}/token` },
    capabilities: [],
    enabled: true,
    timeoutSeconds: 5,
  };
}

function deliver(agent: A2aAgentEntry, key: string) {
  return deliverOnce({ agent, message: 'hello', idempotencyKey: key, stateDir, env: {} });
}

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'a2a-credential-'));
  stateDir = join(root, 'state');
  savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  sends = 0;
  lastAuthorization = undefined;
  await startServer();
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
  rmSync(root, { recursive: true, force: true });
});

describe('deliverOnce: a credential that cannot be built', () => {
  it('throws the reason to the caller, sends nothing, and leaves the key unclaimed', async () => {
    const agent = oauthAgent();
    await expect(deliver(agent, 'k1')).rejects.toThrow('no OAuth token is stored for "peer"; run omc a2a login peer');
    expect(sends).toBe(0);
    expect(readEffectRecord(stateDir, scopeOf(agent, `${baseUrl}/rpc`), 'k1')?.state).toBe('intent');
  });

  it('sends the same key once a login stores the token', async () => {
    const agent = oauthAgent();
    await expect(deliver(agent, 'k1')).rejects.toThrow('run omc a2a login peer');
    writeStoredTokens('peer', {
      access_token: 'token-after-login',
      token_type: 'Bearer',
      expires_at: Date.now() + 3_600_000,
      token_url: `${baseUrl}/token`,
      client_id: 'client-1',
      agent_card_url: `${baseUrl}/card`,
    });
    expect(await deliver(agent, 'k1')).toEqual({ status: 'accepted', taskId: 'task-1' });
    expect(sends).toBe(1);
    expect(lastAuthorization).toBe('Bearer token-after-login');
  });

  it('does not put the token value into the error', async () => {
    writeStoredTokens('peer', {
      access_token: 'secret-value-kept-private',
      token_url: `${baseUrl}/token`,
      client_id: 'other-client',
      agent_card_url: `${baseUrl}/card`,
    });
    const error: unknown = await deliver(oauthAgent(), 'k2').then(
      () => undefined,
      (failure: unknown) => failure,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain('issued for another agent card, client or token URL');
    expect((error as Error).message).not.toContain('secret-value-kept-private');
    expect(sends).toBe(0);
  });
});

describe('deliverOnce: a !command credential runs once per successful send', () => {
  it('runs the command once for a send that succeeds', async () => {
    const counter = join(root, 'runs');
    const agent: A2aAgentEntry = {
      ...oauthAgent(),
      auth: { type: 'http', scheme: 'Bearer', token: `!printf x >> '${counter}'; printf tok` },
    };
    expect(await deliver(agent, 'k3')).toEqual({ status: 'accepted', taskId: 'task-1' });
    expect(sends).toBe(1);
    expect(readFileSync(counter, 'utf8')).toBe('x');
  });
});
