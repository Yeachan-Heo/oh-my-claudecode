import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import {
  A2A_SWITCH_MESSAGE,
  a2aSwitchOn,
  discoverAgent,
  listAgents,
  loginAgent,
  setAgentEnabledByName,
  showAgent,
  type A2aCommandContext,
} from '../commands.js';
import { projectAgentsFile, userAgentsFile } from '../registry.js';

const oauthMock = vi.hoisted(() => ({ runAuthorizationCodeFlow: vi.fn(), writeStoredTokens: vi.fn() }));
vi.mock('../oauth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../oauth.js')>()),
  runAuthorizationCodeFlow: oauthMock.runAuthorizationCodeFlow,
  writeStoredTokens: oauthMock.writeStoredTokens,
}));

let root: string;
let cwd: string;
let userDir: string;
let out: string[];
let err: string[];
let server: Server | undefined;

function ctx(env: NodeJS.ProcessEnv = { OMC_A2A: '1' }): A2aCommandContext {
  return {
    cwd,
    userConfigDir: userDir,
    env,
    out: (line) => out.push(line),
    err: (line) => err.push(line),
  };
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value), 'utf8');
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'a2a-cmd-'));
  cwd = join(root, 'project');
  userDir = join(root, 'user');
  mkdirSync(cwd, { recursive: true });
  out = [];
  err = [];
  server = undefined;
});

afterEach(async () => {
  if (server) await new Promise<void>((resolve) => server?.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});

describe('a2a switch', () => {
  it('is on only for OMC_A2A=1', () => {
    expect(a2aSwitchOn({ OMC_A2A: '1' })).toBe(true);
    expect(a2aSwitchOn({ OMC_A2A: 'true' })).toBe(false);
    expect(a2aSwitchOn({})).toBe(false);
  });

  it('names the switch in its refusal message', () => {
    expect(A2A_SWITCH_MESSAGE).toContain('OMC_A2A=1');
  });
});

describe('omc a2a agents list / show', () => {
  it('refuses every command while OMC_A2A is off', async () => {
    writeJson(userAgentsFile(userDir), [{ name: 'partner', agent_card_url: 'https://a.example/card.json' }]);
    expect(await listAgents(ctx({}))).toBe(1);
    expect(err.join('\n')).toContain('OMC_A2A=1');
    expect(out).toEqual([]);
  });

  it('lists each agent with its source and state, and no secret values', async () => {
    writeJson(userAgentsFile(userDir), [
      {
        name: 'partner',
        agent_card_url: 'https://a.example/card.json',
        auth: { type: 'http', scheme: 'Bearer', token: '$PARTNER_TOKEN_VALUE' },
      },
      { name: 'paused', agent_card_url: 'https://b.example/card.json', enabled: false },
    ]);
    const code = await listAgents(ctx());
    expect(code).toBe(0);
    const text = out.join('\n');
    expect(text).toContain('partner');
    expect(text).toContain('user');
    expect(text).toContain('disabled');
    expect(text).not.toContain('PARTNER_TOKEN_VALUE');
  });

  it('shows the auth type only, not the value', async () => {
    writeJson(userAgentsFile(userDir), [
      {
        name: 'partner',
        agent_card_url: 'https://a.example/card.json',
        auth: { type: 'http', scheme: 'Bearer', token: '$PARTNER_TOKEN_VALUE' },
      },
    ]);
    expect(await showAgent(ctx(), 'partner')).toBe(0);
    const text = out.join('\n');
    expect(text).toContain('http');
    expect(text).toContain('Bearer');
    expect(text).not.toContain('PARTNER_TOKEN_VALUE');
  });

  it('exits 1 with a message for an unknown name', async () => {
    expect(await showAgent(ctx(), 'nobody')).toBe(1);
    expect(err.join('\n')).toContain('nobody');
  });

  it('prints the diagnostics of rejected entries as warnings', async () => {
    writeJson(projectAgentsFile(cwd), [{ name: 'ping', agent_card_url: 'https://a.example/c.json', auth: { type: 'http', scheme: 'Bearer', token: '!echo x' } }]);
    await listAgents(ctx());
    expect(err.join('\n')).toContain('!command');
  });
});

describe('omc a2a agents enable / disable', () => {
  it('writes enabled:false into the user file and back to true', async () => {
    const file = userAgentsFile(userDir);
    writeJson(file, [{ name: 'partner', agent_card_url: 'https://a.example/card.json', capabilities: ['chat'] }]);

    expect(await setAgentEnabledByName(ctx(), 'partner', false)).toBe(0);
    let saved = JSON.parse(readFileSync(file, 'utf8'));
    expect(saved).toEqual([{ name: 'partner', agent_card_url: 'https://a.example/card.json', capabilities: ['chat'], enabled: false }]);

    expect(await setAgentEnabledByName(ctx(), 'partner', true)).toBe(0);
    saved = JSON.parse(readFileSync(file, 'utf8'));
    expect(saved[0].enabled).toBe(true);
    expect(saved[0].capabilities).toEqual(['chat']);
  });

  it('refuses to enable or disable a name the user file has twice, and changes no file', async () => {
    const file = userAgentsFile(userDir);
    writeJson(file, [
      { name: 'ping', agent_card_url: 'not a url' },
      { name: 'ping', agent_card_url: 'https://a.example/card.json' },
    ]);
    const before = readFileSync(file, 'utf8');
    expect(await setAgentEnabledByName(ctx(), 'ping', false)).toBe(1);
    expect(err.join('\n')).toContain('appears 2 times');
    expect(readFileSync(file, 'utf8')).toBe(before);
  });

  it('disables an entry that comes after a null element, which the loader drops', async () => {
    const file = userAgentsFile(userDir);
    writeJson(file, [null, { name: 'partner', agent_card_url: 'https://a.example/card.json' }]);
    expect(await setAgentEnabledByName(ctx(), 'partner', false)).toBe(0);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([
      null,
      { name: 'partner', agent_card_url: 'https://a.example/card.json', enabled: false },
    ]);
  });

  it('refuses an unknown name and changes no file', async () => {
    const file = userAgentsFile(userDir);
    writeJson(file, [{ name: 'partner', agent_card_url: 'https://a.example/card.json' }]);
    const before = readFileSync(file, 'utf8');
    expect(await setAgentEnabledByName(ctx(), 'nobody', false)).toBe(1);
    expect(readFileSync(file, 'utf8')).toBe(before);
  });
});

describe('omc a2a commands with the switch off', () => {
  it('refuses every command with no request and no file change', async () => {
    const file = userAgentsFile(userDir);
    writeJson(file, [{ name: 'partner', agent_card_url: 'https://a.example/card.json', enabled: true }]);
    const before = readFileSync(file, 'utf8');
    let requests = 0;
    server = createServer((_req, res) => {
      requests += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    const cardUrl = `http://127.0.0.1:${address.port}/card.json`;

    const commands = [
      () => listAgents(ctx({})),
      () => showAgent(ctx({}), 'partner'),
      () => loginAgent(ctx({}), 'partner'),
      () => setAgentEnabledByName(ctx({}), 'partner', false),
      () => discoverAgent(ctx({}), cardUrl, 'added'),
    ];
    for (const command of commands) {
      expect(await command()).toBe(1);
    }
    expect(err.filter((line) => line.includes('OMC_A2A=1'))).toHaveLength(commands.length);
    expect(out).toEqual([]);
    expect(requests).toBe(0);
    expect(readFileSync(file, 'utf8')).toBe(before);
  });
});

describe('omc a2a login when the card cannot give the scopes', () => {
  const endpoints = { authorization_url: 'https://auth.example/authorize', token_url: 'https://auth.example/token' };

  async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
    const srv = createServer(handler);
    server = srv;
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const address = srv.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    return `http://127.0.0.1:${address.port}`;
  }

  function sendJson(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  }

  beforeEach(() => {
    oauthMock.runAuthorizationCodeFlow.mockReset();
    oauthMock.runAuthorizationCodeFlow.mockResolvedValue({ access_token: 'AT' });
    oauthMock.writeStoredTokens.mockReset();
  });

  it('logs in without scopes, with a warning, when both endpoints are in the entry and the card is protected', async () => {
    const base = await serve((_req, res) => sendJson(res, 401, {}));
    writeJson(userAgentsFile(userDir), [
      { name: 'oauth-agent', agent_card_url: `${base}/card.json`, auth: { type: 'oauth', client_id: 'omc', ...endpoints } },
    ]);
    expect(await loginAgent(ctx(), 'oauth-agent')).toBe(0);
    expect(err.join('\n')).toContain('warning: could not read scopes');
    expect(oauthMock.runAuthorizationCodeFlow).toHaveBeenCalledWith(
      expect.objectContaining({ scopes: [], authorizationUrl: endpoints.authorization_url, tokenUrl: endpoints.token_url }),
    );
  });

  it('logs in without scopes, with a warning, when the card has no securitySchemes', async () => {
    const base = await serve((_req, res) => sendJson(res, 200, { name: 'Ping', protocolVersion: '1.0' }));
    writeJson(userAgentsFile(userDir), [
      { name: 'oauth-agent', agent_card_url: `${base}/card.json`, auth: { type: 'oauth', client_id: 'omc', ...endpoints } },
    ]);
    expect(await loginAgent(ctx(), 'oauth-agent')).toBe(0);
    expect(err.join('\n')).toContain('warning: could not read scopes');
    expect(oauthMock.runAuthorizationCodeFlow).toHaveBeenCalledWith(expect.objectContaining({ scopes: [] }));
  });

  it('does not follow a redirect of the card, and fails when the entry needs the card for the endpoints', async () => {
    let moved = 0;
    const base = await serve((req, res) => {
      if (req.url === '/moved.json') {
        moved += 1;
        sendJson(res, 200, { name: 'Ping', protocolVersion: '1.0' });
        return;
      }
      res.writeHead(302, { location: '/moved.json' });
      res.end();
    });
    writeJson(userAgentsFile(userDir), [
      { name: 'oauth-agent', agent_card_url: `${base}/card.json`, auth: { type: 'oauth', client_id: 'omc' } },
    ]);
    expect(await loginAgent(ctx(), 'oauth-agent')).toBe(1);
    expect(err.join('\n')).toContain('redirected (HTTP 302)');
    expect(moved).toBe(0);
    expect(oauthMock.runAuthorizationCodeFlow).not.toHaveBeenCalled();
  });
});

describe('omc a2a discover', () => {
  async function startCardServer(card: unknown): Promise<string> {
    server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(card));
    });
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    return `http://127.0.0.1:${address.port}/card.json`;
  }

  it('prints the card name and the RPC methods for its protocolVersion', async () => {
    const url = await startCardServer({ name: 'Ping', protocolVersion: '0.3.0' });
    expect(await discoverAgent(ctx(), url, undefined)).toBe(0);
    const text = out.join('\n');
    expect(text).toContain('Ping');
    expect(text).toContain('message/send');
  });

  it('adds the agent to the user file with --add and refuses a name already in use', async () => {
    const url = await startCardServer({ name: 'Ping', protocolVersion: '1.0' });
    expect(await discoverAgent(ctx(), url, 'ping')).toBe(0);
    const saved = JSON.parse(readFileSync(userAgentsFile(userDir), 'utf8'));
    expect(saved).toEqual([{ name: 'ping', agent_card_url: url }]);

    expect(await discoverAgent(ctx(), url, 'ping')).toBe(1);
    expect(err.join('\n')).toContain('already');
  });

  it('rejects a name outside the slug alphabet before writing anything', async () => {
    const url = await startCardServer({ name: 'Ping' });
    expect(await discoverAgent(ctx(), url, 'Bad Name')).toBe(1);
    expect(() => readFileSync(userAgentsFile(userDir))).toThrow();
  });

  it('rejects a URL that is not http or https', async () => {
    expect(await discoverAgent(ctx(), 'file:///etc/passwd', undefined)).toBe(1);
  });

  it('does not follow a redirect of the card: with --add it writes no file and does not read the target', async () => {
    let moved = 0;
    server = createServer((req, res) => {
      if (req.url === '/moved.json') {
        moved += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ name: 'Ping', protocolVersion: '1.0' }));
        return;
      }
      res.writeHead(302, { location: '/moved.json' });
      res.end();
    });
    await new Promise<void>((resolve) => server?.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    const url = `http://127.0.0.1:${address.port}/card.json`;

    expect(await discoverAgent(ctx(), url, 'ping')).toBe(1);
    expect(err.join('\n')).toContain('redirected (HTTP 302)');
    expect(moved).toBe(0);
    expect(() => readFileSync(userAgentsFile(userDir))).toThrow();
  });

  it('refuses a data: URL with --add, and writes no file', async () => {
    expect(await discoverAgent(ctx(), 'data:application/json,{"name":"x"}', 'x')).toBe(1);
    expect(err.join('\n')).toContain('must be http or https');
    expect(() => readFileSync(userAgentsFile(userDir))).toThrow();
  });

  it('keeps the existing user entries on --add, and never overwrites a user file it cannot read', async () => {
    const url = await startCardServer({ name: 'Ping', protocolVersion: '1.0' });
    const file = userAgentsFile(userDir);
    writeJson(file, [{ name: 'other', agent_card_url: 'https://a.example/card.json', auth: { type: 'apiKey', key: 'k' } }]);
    expect(await discoverAgent(ctx(), url, 'ping')).toBe(0);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([
      { name: 'other', agent_card_url: 'https://a.example/card.json', auth: { type: 'apiKey', key: 'k' } },
      { name: 'ping', agent_card_url: url },
    ]);

    writeFileSync(file, '{ not json', 'utf8');
    expect(await discoverAgent(ctx(), url, 'pong')).toBe(1);
    expect(err.join('\n')).toContain('cannot add to');
    expect(readFileSync(file, 'utf8')).toBe('{ not json');
  });

  it('refuses --add for a name the user file already has, even when the loader rejected that entry', async () => {
    const url = await startCardServer({ name: 'Ping', protocolVersion: '1.0' });
    const file = userAgentsFile(userDir);
    writeJson(file, [{ name: 'ping', agent_card_url: 'not a url' }]);
    const before = readFileSync(file, 'utf8');
    expect(await discoverAgent(ctx(), url, 'ping')).toBe(1);
    expect(err.join('\n')).toContain('already exists');
    expect(readFileSync(file, 'utf8')).toBe(before);
  });
});
