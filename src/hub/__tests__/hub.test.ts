import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from 'node:http';
import { createConnection, Server as NetServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hubCommand } from '../../cli/commands/hub.js';
import { failResult, okResult, type CoordinatorResult } from '../../coordinator/envelope.js';
import { coordinatorEnvOf, createHubServer, type HubCall } from '../server.js';

// The coordinator core is replaced by this fake: it answers like the change and read tools and records every call.
const SECRET = 'hub-test-secret-0123456789abcdef';
const NAME = '<img src=x onerror=1>';
const SESSION_ROW = { id: 's1', sessionId: 's1-full-id', name: NAME, state: 'done', status: 'idle', registered: true };
const QUESTION = {
  question_id: 'q1',
  questions: [{ question: 'Pick one?', options: [{ label: 'A' }, { label: 'B' }] }],
  created_at: '2026-12-18T00:00:00.000Z',
};
const EVENT = { seq: 1, event_id: 'e1', created_at: '2026-12-18T00:00:00.000Z', type: 'turn_completed', last_assistant_message: 'done here' };
const PERMISSION = { request_id: 'p1', tool_name: 'Bash', tool_input: { command: 'ls' } };

interface FakeCall {
  name: string;
  args: Record<string, unknown>;
}

interface FakeBackend {
  call: HubCall;
  calls: FakeCall[];
  count(name: string): number;
}

function fakeBackend(sessions: unknown[] = [SESSION_ROW]): FakeBackend {
  const calls: FakeCall[] = [];
  const call: HubCall = async (name, args): Promise<CoordinatorResult> => {
    calls.push({ name, args });
    switch (name) {
      case 'list_sessions':
        return okResult(name, { sessions });
      case 'list_questions':
        return okResult(name, { questions: [QUESTION], gates: true });
      case 'list_permission_requests':
        return okResult(name, { requests: [PERMISSION], gates: true });
      case 'send_prompt':
        return okResult(name, { key: 's1', turn_id: 2, id: 's1', forked: false });
      case 'start_session':
        if (args.permission_mode === 'bypassPermissions') return failResult(name, 'permission_mode_not_allowed', 'bypassPermissions is refused');
        return okResult(name, { key: 'new-1' });
      case 'stop_session':
        return okResult(name, { stopped: true });
      case 'submit_answer': {
        const answer = (args.answers as Record<string, unknown>)['Pick one?'];
        if (answer !== 'A' && answer !== 'B') return failResult(name, 'invalid_option', `"${String(answer)}" is not an option`);
        return okResult(name, { accepted: true, question_id: args.question_id });
      }
      case 'decide_permission':
        return okResult(name, { decided: true, request_id: args.request_id, behavior: args.decision });
      case 'watch_events':
        if (args.session === 'gone') return failResult(name, 'session_not_found', 'no registered session gone');
        if (args.after_seq === 0) return okResult(name, { events: [EVENT], timed_out: false });
        await new Promise((resolve) => setTimeout(resolve, 5));
        return okResult(name, { events: [], timed_out: true });
      default:
        return failResult(name, 'unknown_tool', name);
    }
  };
  return { call, calls, count: (name) => calls.filter((item) => item.name === name).length };
}

const servers: Server[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

interface Started {
  port: number;
  backend: FakeBackend;
}

interface StartOptions {
  secret?: string;
  publicUrl?: string;
  /** The sessions the host reports (list_sessions); default: the one registered session. */
  sessions?: unknown[];
  /** Wraps the fake, for a test that measures the calls. */
  wrap?: (call: HubCall) => HubCall;
}

async function start(env: NodeJS.ProcessEnv, options: StartOptions = {}): Promise<Started> {
  const backend = fakeBackend(options.sessions);
  const server = createHubServer({
    env,
    secret: options.secret,
    publicUrl: options.publicUrl ? new URL(options.publicUrl) : undefined,
    call: options.wrap ? options.wrap(backend.call) : backend.call,
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return { port: (server.address() as AddressInfo).port, backend };
}

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

function send(port: number, method: string, path: string, headers: Record<string, string> = {}, body?: unknown): Promise<Reply> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: { ...(payload === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
      },
      (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          text += chunk;
        });
        response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body: text }));
      },
    );
    request.on('error', reject);
    request.end(payload);
  });
}

const auth = { authorization: `Bearer ${SECRET}` };

function isListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port }, () => {
      socket.destroy();
      resolve(true);
    });
    socket.on('error', () => resolve(false));
  });
}

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', () => resolve()));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

describe('omc hub serve startup', () => {
  it('is off without OMC_HUB=1 and listens on nothing', async () => {
    const port = await freePort();
    expect(await hubCommand('serve', ['--port', String(port)], { OMC_HUB_SECRET: SECRET })).toBe(1);
    expect(await isListening(port)).toBe(false);
  });

  it('exits 1 on a non-loopback host without a secret, before listening', async () => {
    const port = await freePort();
    expect(await hubCommand('serve', ['--host', '0.0.0.0', '--port', String(port)], { OMC_HUB: '1' })).toBe(1);
    expect(await isListening(port)).toBe(false);
  });

  it('exits 1 with a public URL and no secret, even on loopback, before listening', async () => {
    const port = await freePort();
    expect(await hubCommand('serve', ['--host', '127.0.0.1', '--port', String(port), '--public-url', 'https://t.example'], { OMC_HUB: '1' })).toBe(1);
    expect(await isListening(port)).toBe(false);
  });

  it('exits 1 when the secret is shorter than 24 characters', async () => {
    const port = await freePort();
    expect(await hubCommand('serve', ['--port', String(port)], { OMC_HUB: '1', OMC_HUB_SECRET: 'short' })).toBe(1);
    expect(await isListening(port)).toBe(false);
  });

  it('exits 1 when the secret has a character a URL would change, before listening', async () => {
    const port = await freePort();
    expect(await hubCommand('serve', ['--port', String(port)], { OMC_HUB: '1', OMC_HUB_SECRET: `${SECRET}+x` })).toBe(1);
    expect(await isListening(port)).toBe(false);
  });

  it('listens on the port with the switch on and valid options, and returns 0', async () => {
    const port = await freePort();
    const listened: NetServer[] = [];
    const listen = NetServer.prototype.listen;
    vi.spyOn(NetServer.prototype, 'listen').mockImplementation(function (this: NetServer, ...args: unknown[]) {
      listened.push(this);
      return (listen as (...rest: unknown[]) => NetServer).apply(this, args);
    });
    try {
      expect(await hubCommand('serve', ['--host', '127.0.0.1', '--port', String(port)], { OMC_HUB: '1' })).toBe(0);
      expect(await isListening(port)).toBe(true);
    } finally {
      vi.restoreAllMocks();
      for (const server of listened) server.close();
    }
  });

  it('answers a port that is taken with exit 1 and a message, not a rejection', async () => {
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()));
    const port = (blocker.address() as AddressInfo).port;
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await hubCommand('serve', ['--host', '127.0.0.1', '--port', String(port)], { OMC_HUB: '1' })).toBe(1);
      expect(errors).toHaveBeenCalledWith(`omc hub serve: cannot listen on 127.0.0.1:${port} (EADDRINUSE)`);
    } finally {
      errors.mockRestore();
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
    }
  });
});

describe('hub Host header', () => {
  it('accepts every loopback address in the Host header, the same set --host accepts', async () => {
    const { port } = await start({ OMC_HUB: '1' });
    const reply = await send(port, 'GET', '/api/sessions', { host: `127.0.0.2:${port}` });
    expect(reply.body).not.toContain('host_not_allowed');
  });

  it('refuses a Host header that is neither loopback nor the public URL host', async () => {
    const { port } = await start({ OMC_HUB: '1' });
    const reply = await send(port, 'GET', '/api/sessions', { host: `evil.example:${port}` });
    expect(reply.status).toBe(403);
    expect(reply.body).toContain('host_not_allowed');
  });
});

describe('hub read API', () => {
  it('refuses a request without the secret and accepts the bearer secret', async () => {
    const { port, backend } = await start({}, { secret: SECRET });
    expect((await send(port, 'GET', '/api/sessions')).status).toBe(401);
    const ok = await send(port, 'GET', '/api/sessions', auth);
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body)).toEqual({ sessions: [SESSION_ROW] });
    expect(backend.count('list_sessions')).toBe(1);
  });

  it('refuses a secret one character short', async () => {
    const { port } = await start({}, { secret: SECRET });
    expect((await send(port, 'GET', '/api/sessions', { authorization: `Bearer ${SECRET.slice(0, -1)}` })).status).toBe(401);
  });

  it('refuses a Host header that is neither loopback nor the public URL host', async () => {
    const { port } = await start({}, { secret: SECRET });
    expect((await send(port, 'GET', '/api/sessions', { ...auth, host: 'evil.example' })).status).toBe(403);
  });

  it('accepts the public URL host when one is configured', async () => {
    const { port } = await start({}, { secret: SECRET, publicUrl: 'https://t.example' });
    expect((await send(port, 'GET', '/api/sessions', { ...auth, host: 't.example' })).status).toBe(200);
  });

  it('lets loopback reads through when no secret is configured', async () => {
    const { port } = await start({});
    expect((await send(port, 'GET', '/api/sessions')).status).toBe(200);
  });

  it('exchanges ?secret= once for an HttpOnly SameSite=Strict cookie and redirects without the secret in the address', async () => {
    const { port } = await start({}, { secret: SECRET });
    const redirect = await send(port, 'GET', `/?secret=${encodeURIComponent(SECRET)}`);
    expect(redirect.status).toBe(302);
    expect(redirect.headers.location).toBe('/');
    const cookie = String(redirect.headers['set-cookie']?.[0] ?? '');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('SameSite=Strict');
    expect(cookie).not.toContain('Secure');
    expect(redirect.headers.location).not.toContain(SECRET);
    const sessions = await send(port, 'GET', '/api/sessions', { cookie: cookie.split(';')[0] });
    expect(sessions.status).toBe(200);
    expect((await send(port, 'GET', `/?secret=${SECRET.slice(0, -1)}`)).status).toBe(401);
  });

  it('marks the cookie Secure when the public address is https', async () => {
    const { port } = await start({}, { secret: SECRET, publicUrl: 'https://t.example' });
    const redirect = await send(port, 'GET', `/?secret=${encodeURIComponent(SECRET)}`, { host: 't.example' });
    expect(redirect.status).toBe(302);
    expect(String(redirect.headers['set-cookie']?.[0] ?? '')).toContain('; Secure');
  });

  it('streams watch_events as server-sent events', async () => {
    const { port, backend } = await start({}, { secret: SECRET });
    const { contentType, body } = await new Promise<{ contentType: string; body: string }>((resolve, reject) => {
      const request = httpRequest({ host: '127.0.0.1', port, method: 'GET', path: '/api/sessions/s1/events', headers: auth }, (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          text += chunk;
          if (text.includes('turn_completed')) {
            request.destroy();
            resolve({ contentType: String(response.headers['content-type']), body: text });
          }
        });
      });
      request.on('error', reject);
      request.end();
    });
    expect(contentType).toContain('text/event-stream');
    expect(body).toContain('data: ');
    expect(body).toContain('done here');
    expect(backend.calls.find((call) => call.name === 'watch_events')?.args).toMatchObject({ session: 's1', after_seq: 0 });
  });

  it('lists the open questions and permission requests of the registered sessions', async () => {
    const { port, backend } = await start({}, { secret: SECRET });
    const questions = await send(port, 'GET', '/api/questions', auth);
    expect(JSON.parse(questions.body).questions).toEqual([{ ...QUESTION, session: 's1' }]);
    const permissions = await send(port, 'GET', '/api/permissions', auth);
    expect(JSON.parse(permissions.body)).toEqual({ requests: [{ ...PERMISSION, session: 's1' }], errors: [] });
    expect(backend.count('list_permission_requests')).toBe(1);
  });

  it('asks the coordinator only about registered sessions, and lists no error for a session it does not manage', async () => {
    const host = { id: 'h1', sessionId: 'h1-full-id', name: 'other', state: 'done', status: 'idle', registered: false };
    const { port, backend } = await start({}, { secret: SECRET, sessions: [SESSION_ROW, host] });
    const reply = await send(port, 'GET', '/api/questions', auth);
    expect(backend.calls.filter((call) => call.name === 'list_questions').map((call) => call.args.session)).toEqual(['s1']);
    expect(JSON.parse(reply.body)).toEqual({ questions: [{ ...QUESTION, session: 's1' }], errors: [] });
  });

  it('reads the registered sessions a few at a time, not one after the other', async () => {
    const sessions = Array.from({ length: 8 }, (_, index) => ({ id: `r${index}`, registered: true }));
    let inFlight = 0;
    let peak = 0;
    const wrap = (inner: HubCall): HubCall => async (name, args) => {
      if (name !== 'list_questions') return inner(name, args);
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return inner(name, args);
    };
    const { port } = await start({}, { secret: SECRET, sessions, wrap });
    const reply = await send(port, 'GET', '/api/questions', auth);
    expect(JSON.parse(reply.body).questions).toHaveLength(8);
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
  });

  it('sends the stream head and a comment at once, and a keep-alive comment while no event comes', async () => {
    const { port } = await start({}, { secret: SECRET });
    const text = await new Promise<string>((resolve, reject) => {
      const request = httpRequest({ host: '127.0.0.1', port, method: 'GET', path: '/api/sessions/s1/events', headers: { ...auth, 'last-event-id': '1' } }, (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          body += chunk;
          if (body.includes(': keep-alive')) {
            request.destroy();
            resolve(body);
          }
        });
      });
      request.on('error', reject);
      request.end();
    });
    expect(text.startsWith(': ok\n\n')).toBe(true);
  });

  it('stops reading the log once the client goes away, and asks with Last-Event-ID and the poll timeout', async () => {
    const { port, backend } = await start({}, { secret: SECRET });
    await new Promise<void>((resolve, reject) => {
      const request = httpRequest({ host: '127.0.0.1', port, method: 'GET', path: '/api/sessions/s1/events', headers: { ...auth, 'last-event-id': '3' } }, (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          body += chunk;
          if (body.includes(': keep-alive')) {
            request.destroy();
            resolve();
          }
        });
      });
      request.on('error', reject);
      request.end();
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const polled = backend.count('watch_events');
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(backend.count('watch_events')).toBe(polled);
    const watches = backend.calls.filter((call) => call.name === 'watch_events').map((call) => call.args);
    expect(watches[0]).toEqual({ session: 's1', after_seq: 3, timeout_ms: 0 });
    expect(watches[1]).toEqual({ session: 's1', after_seq: 3, timeout_ms: 25000 });
  });

  it('answers an unknown session with its status before any stream starts', async () => {
    const { port } = await start({}, { secret: SECRET });
    const reply = await send(port, 'GET', '/api/sessions/gone/events', auth);
    expect(reply.status).toBe(404);
    expect(reply.headers['content-type']).toContain('application/json');
    expect(JSON.parse(reply.body).error.code).toBe('session_not_found');
  });
});

describe('hub mutations', () => {
  const sendPrompt = (port: number, headers: Record<string, string>, prompt: string) => send(port, 'POST', '/api/sessions/s1/prompt', headers, { prompt });

  it('refuses a prompt with 403 and no send_prompt call when OMC_COORDINATOR_MCP_MUTATIONS is not 1', async () => {
    const { port, backend } = await start({}, { secret: SECRET });
    expect((await sendPrompt(port, auth, 'hello')).status).toBe(403);
    expect(backend.count('send_prompt')).toBe(0);
  });

  it('refuses a foreign Origin with 403 even with the switch on', async () => {
    const { port, backend } = await start({ OMC_COORDINATOR_MCP_MUTATIONS: '1' }, { secret: SECRET });
    expect((await sendPrompt(port, { ...auth, origin: 'https://evil.example' }, 'hello')).status).toBe(403);
    expect(backend.count('send_prompt')).toBe(0);
  });

  it('sends a prompt once with the switch on and an Origin that matches the Host', async () => {
    const { port, backend } = await start({ OMC_COORDINATOR_MCP_MUTATIONS: '1' }, { secret: SECRET });
    const reply = await sendPrompt(port, { ...auth, origin: `http://127.0.0.1:${port}` }, 'hello');
    expect(reply.status).toBe(200);
    expect(backend.calls.filter((call) => call.name === 'send_prompt')).toEqual([{ name: 'send_prompt', args: { session: 's1', prompt: 'hello' } }]);
  });

  it('accepts a change without an Origin header when the secret and the switch are right', async () => {
    const { port, backend } = await start({ OMC_COORDINATOR_MCP_MUTATIONS: '1' }, { secret: SECRET });
    expect((await sendPrompt(port, auth, 'hello')).status).toBe(200);
    expect(backend.count('send_prompt')).toBe(1);
  });

  it('refuses mutations on loopback without a secret', async () => {
    const { port, backend } = await start({ OMC_COORDINATOR_MCP_MUTATIONS: '1' });
    expect((await sendPrompt(port, {}, 'hello')).status).toBe(403);
    expect(backend.count('send_prompt')).toBe(0);
  });

  it('refuses a prompt that starts with / or ! and never calls the coordinator', async () => {
    const { port, backend } = await start({ OMC_COORDINATOR_MCP_MUTATIONS: '1' }, { secret: SECRET });
    for (const prompt of ['/clear', '  /model', '!ls']) {
      const reply = await sendPrompt(port, auth, prompt);
      expect(reply.status).toBe(400);
      expect(JSON.parse(reply.body).error.code).toBe('prompt_not_allowed');
    }
    expect(backend.count('send_prompt')).toBe(0);
  });

  it('refuses a change without the secret or with a wrong one on every change route, and calls no coordinator tool', async () => {
    const { port, backend } = await start({ OMC_COORDINATOR_MCP_MUTATIONS: '1' }, { secret: SECRET });
    const changes: Array<[string, unknown]> = [
      ['/api/sessions', { cwd: '/work/projekt', prompt: 'go' }],
      ['/api/sessions/s1/prompt', { prompt: 'hello' }],
      ['/api/sessions/s1/stop', {}],
      ['/api/questions/q1/answer', { answers: { 'Pick one?': 'B' } }],
      ['/api/permissions/p1/decision', { decision: 'allow' }],
    ];
    const headerSets: Array<Record<string, string>> = [{}, { authorization: `Bearer ${SECRET.slice(0, -1)}` }];
    for (const headers of headerSets) {
      for (const [path, body] of changes) {
        expect((await send(port, 'POST', path, headers, body)).status).toBe(401);
      }
    }
    expect(backend.calls).toEqual([]);
  });

  it('refuses a first prompt that starts with / or ! when a session starts, and starts nothing', async () => {
    const { port, backend } = await start({ OMC_COORDINATOR_MCP_MUTATIONS: '1' }, { secret: SECRET });
    const reply = await send(port, 'POST', '/api/sessions', auth, { cwd: '/work/projekt', prompt: ' !ls' });
    expect(reply.status).toBe(400);
    expect(JSON.parse(reply.body).error.code).toBe('prompt_not_allowed');
    expect(backend.count('start_session')).toBe(0);
  });

  it('keeps the hub secret out of the environment the coordinator runs with', () => {
    expect(coordinatorEnvOf({ OMC_HUB: '1', OMC_HUB_SECRET: SECRET, PATH: '/usr/bin' })).toEqual({ OMC_HUB: '1', PATH: '/usr/bin' });
  });

  it.skipIf(process.platform === 'win32')('never hands the hub secret to the host starter the default coordinator runs', async () => {
    // The shebang is the absolute node path: the starter runs with an environment without PATH, where `env node` may not find node.
    // A shebang line cannot hold a space, so the path must have none.
    if (/\s/.test(process.execPath)) throw new Error(`process.execPath has a space, the starter shebang cannot use it: ${process.execPath}`);
    const dir = mkdtempSync(join(tmpdir(), 'hub-starter-'));
    try {
      const seen = join(dir, 'env-keys.json');
      const starter = join(dir, 'claude');
      writeFileSync(starter, `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(seen)}, JSON.stringify(Object.keys(process.env)));\nprocess.stdout.write('[]');\n`);
      chmodSync(starter, 0o755);
      const server = createHubServer({ env: { OMC_HUB: '1', OMC_HUB_SECRET: SECRET, OMC_JEV_SESSION_STARTER: starter }, secret: SECRET });
      servers.push(server);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
      const port = (server.address() as AddressInfo).port;
      expect((await send(port, 'GET', '/api/sessions', auth)).status).toBe(200);
      const keys = JSON.parse(readFileSync(seen, 'utf8')) as string[];
      expect(keys).toContain('OMC_HUB');
      expect(keys).not.toContain('OMC_HUB_SECRET');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a body that is not JSON with 415', async () => {
    const { port, backend } = await start({ OMC_COORDINATOR_MCP_MUTATIONS: '1' }, { secret: SECRET });
    const reply = await send(port, 'POST', '/api/sessions/s1/prompt', { ...auth, 'content-type': 'text/plain' }, { prompt: 'x' });
    expect(reply.status).toBe(415);
    expect(backend.count('send_prompt')).toBe(0);
  });

  it('starts a session with the listed fields only and no permission the body adds', async () => {
    const { port, backend } = await start({ OMC_COORDINATOR_MCP_MUTATIONS: '1' }, { secret: SECRET });
    const reply = await send(port, 'POST', '/api/sessions', auth, { cwd: '/work/projekt', prompt: 'go', name: 'n1', evil: 'x' });
    expect(reply.status).toBe(200);
    expect(backend.calls.find((call) => call.name === 'start_session')?.args).toEqual({ cwd: '/work/projekt', prompt: 'go', name: 'n1' });
  });

  it('forwards permission_mode as the body sent it and adds none of its own', async () => {
    const { port, backend } = await start({ OMC_COORDINATOR_MCP_MUTATIONS: '1' }, { secret: SECRET });
    expect((await send(port, 'POST', '/api/sessions', auth, { cwd: '/work/projekt', prompt: 'go' })).status).toBe(200);
    expect(backend.calls.find((call) => call.name === 'start_session')?.args).not.toHaveProperty('permission_mode');
    const refused = await send(port, 'POST', '/api/sessions', auth, { cwd: '/work/projekt', prompt: 'go', permission_mode: 'bypassPermissions' });
    expect(refused.status).toBe(400);
    expect(JSON.parse(refused.body).error.code).toBe('permission_mode_not_allowed');
    expect(backend.calls.filter((call) => call.name === 'start_session')[1]?.args).toEqual({
      cwd: '/work/projekt',
      prompt: 'go',
      permission_mode: 'bypassPermissions',
    });
  });

  it('stops a session by its id', async () => {
    const { port, backend } = await start({ OMC_COORDINATOR_MCP_MUTATIONS: '1' }, { secret: SECRET });
    expect((await send(port, 'POST', '/api/sessions/s1/stop', auth, {})).status).toBe(200);
    expect(backend.calls.find((call) => call.name === 'stop_session')?.args).toEqual({ session: 's1' });
  });

  it('answers a question and refuses a label outside its options with 400 invalid_option', async () => {
    const { port, backend } = await start({ OMC_COORDINATOR_MCP_MUTATIONS: '1' }, { secret: SECRET });
    const refused = await send(port, 'POST', '/api/questions/q1/answer', auth, { answers: { 'Pick one?': 'Z' } });
    expect(refused.status).toBe(400);
    expect(JSON.parse(refused.body).error.code).toBe('invalid_option');
    const accepted = await send(port, 'POST', '/api/questions/q1/answer', auth, { answers: { 'Pick one?': 'B' } });
    expect(accepted.status).toBe(200);
    expect(backend.calls.filter((call) => call.name === 'submit_answer').map((call) => call.args)).toEqual([
      { question_id: 'q1', answers: { 'Pick one?': 'Z' } },
      { question_id: 'q1', answers: { 'Pick one?': 'B' } },
    ]);
  });

  it('decides a permission request', async () => {
    const { port, backend } = await start({ OMC_COORDINATOR_MCP_MUTATIONS: '1' }, { secret: SECRET });
    expect((await send(port, 'POST', '/api/permissions/p1/decision', auth, { decision: 'deny', message: 'no' })).status).toBe(200);
    expect(backend.calls.find((call) => call.name === 'decide_permission')?.args).toEqual({ request_id: 'p1', decision: 'deny', message: 'no' });
  });
});

interface Element {
  tagName: string;
  children: Element[];
  ownText: string;
  textContent: string;
  innerHTML: string;
  value: string;
  className: string;
  setAttribute(name: string, value: string): void;
  appendChild(child: Element): Element;
  selected: boolean;
  multiple: boolean;
  disabled: boolean;
  listeners: Record<string, Array<(event: unknown) => void>>;
  addEventListener(type: string, listener: (event: unknown) => void): void;
  click(): void;
  dispatch(type: string, event?: unknown): void;
}

/** A minimal DOM: elements, text and listeners. Every element created is kept, so a test can search them. */
function fakeDocument(html: string) {
  const created: Element[] = [];
  const byId = new Map<string, Element>();
  const make = (tagName: string): Element => {
    const element: Element = {
      tagName: tagName.toUpperCase(),
      children: [],
      ownText: '',
      get textContent(): string {
        return this.ownText + this.children.map((child) => child.textContent).join('');
      },
      set textContent(value: string) {
        this.ownText = String(value);
        this.children = [];
      },
      get innerHTML(): string {
        throw new Error('innerHTML is read by the page');
      },
      set innerHTML(value: string) {
        throw new Error(`innerHTML is set by the page: ${value}`);
      },
      value: '',
      className: '',
      setAttribute() {},
      appendChild(child: Element) {
        this.children.push(child);
        return child;
      },
      selected: false,
      multiple: false,
      disabled: false,
      listeners: {},
      addEventListener(type: string, listener: (event: unknown) => void) {
        this.listeners[type] = [...(this.listeners[type] ?? []), listener];
      },
      click() {
        this.dispatch('click');
      },
      dispatch(type: string, event: unknown = { preventDefault() {} }) {
        for (const listener of this.listeners[type] ?? []) listener(event);
      },
    };
    created.push(element);
    return element;
  };
  for (const match of html.matchAll(/\sid="([^"]+)"/g)) byId.set(match[1], make('div'));
  return {
    created,
    byId,
    document: {
      getElementById: (id: string) => byId.get(id) ?? null,
      createElement: (tag: string) => make(tag),
    },
  };
}

describe('hub page', () => {
  it('serves one document with a nonce, a CSP and no secret in it', async () => {
    const { port } = await start({}, { secret: SECRET });
    const reply = await send(port, 'GET', '/', { cookie: `omc_hub=${encodeURIComponent(SECRET)}` });
    expect(reply.status).toBe(200);
    expect(reply.headers['content-type']).toContain('text/html');
    const nonce = /script-src 'nonce-([^']+)'/.exec(String(reply.headers['content-security-policy']))?.[1];
    expect(nonce).toBeDefined();
    expect(reply.body).toContain(`<script nonce="${nonce}">`);
    expect(reply.body).not.toContain(SECRET);
  });

  it('shows a session name as text: the name element is created, no image element is', async () => {
    const { port } = await start({}, { secret: SECRET });
    const reply = await send(port, 'GET', '/', { cookie: `omc_hub=${encodeURIComponent(SECRET)}` });
    const script = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(reply.body)?.[1] ?? '';
    expect(script.length).toBeGreaterThan(0);
    const dom = fakeDocument(reply.body);
    const requested: string[] = [];
    const fetchStub = async (url: string) => {
      requested.push(url);
      const data: Record<string, unknown> = url.startsWith('/api/sessions')
        ? { sessions: [{ id: 's1', name: NAME, state: 'done' }] }
        : url.startsWith('/api/questions')
          ? { questions: [{ ...QUESTION, session: 's1' }], errors: [] }
          : { requests: [], errors: [] };
      return { ok: true, status: 200, json: async () => data };
    };
    runInNewContext(script, {
      document: dom.document,
      fetch: fetchStub,
      EventSource: class {
        close() {}
      },
      setTimeout: () => 0,
      console,
    });
    for (let tick = 0; tick < 5; tick++) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(requested).toEqual(expect.arrayContaining(['/api/sessions', '/api/questions', '/api/permissions']));
    expect(dom.created.some((element) => element.textContent === NAME)).toBe(true);
    expect(dom.created.some((element) => element.tagName === 'IMG')).toBe(false);
  });

  it('keeps the answer a person picked when the page refreshes with a changed question list', async () => {
    const { port } = await start({}, { secret: SECRET });
    const reply = await send(port, 'GET', '/', { cookie: `omc_hub=${encodeURIComponent(SECRET)}` });
    const script = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(reply.body)?.[1] ?? '';
    const dom = fakeDocument(reply.body);
    // The list changes at the refresh, so the box is rebuilt and the pick must be restored into the new select.
    let changed = false;
    const fetchStub = async (url: string) => {
      const data: Record<string, unknown> = url.startsWith('/api/sessions')
        ? { sessions: [] }
        : url.startsWith('/api/questions')
          ? { questions: changed ? [{ ...QUESTION, session: 's1' }, { ...QUESTION, question_id: 'q2', session: 's1' }] : [{ ...QUESTION, session: 's1' }], errors: [] }
          : { requests: [], errors: [] };
      return { ok: true, status: 200, json: async () => data };
    };
    let tick: () => void = () => {};
    runInNewContext(script, {
      document: dom.document,
      fetch: fetchStub,
      EventSource: class {
        close() {}
      },
      setTimeout: (refresh: () => void) => {
        tick = refresh;
        return 0;
      },
      console,
    });
    const settle = async () => {
      for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setTimeout(resolve, 5));
    };
    await settle();
    const [picked] = dom.created.filter((element) => element.tagName === 'SELECT');
    expect(picked).toBeDefined();
    picked.children[1].selected = true;
    changed = true;
    tick();
    await settle();
    const selects = dom.created.filter((element) => element.tagName === 'SELECT');
    expect(selects).toHaveLength(3);
    expect(selects[1].children.map((option) => option.selected)).toEqual([false, true]);
  });

  it('does not rebuild the question box on a refresh when the questions did not change', async () => {
    const { port } = await start({}, { secret: SECRET });
    const reply = await send(port, 'GET', '/', { cookie: `omc_hub=${encodeURIComponent(SECRET)}` });
    const script = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(reply.body)?.[1] ?? '';
    const dom = fakeDocument(reply.body);
    const fetchStub = async (url: string) => {
      const data: Record<string, unknown> = url.startsWith('/api/sessions')
        ? { sessions: [] }
        : url.startsWith('/api/questions')
          ? { questions: [{ ...QUESTION, session: 's1' }], errors: [] }
          : { requests: [], errors: [] };
      return { ok: true, status: 200, json: async () => data };
    };
    let tick: () => void = () => {};
    runInNewContext(script, {
      document: dom.document,
      fetch: fetchStub,
      EventSource: class {
        close() {}
      },
      setTimeout: (refresh: () => void) => {
        tick = refresh;
        return 0;
      },
      console,
    });
    const settle = async () => {
      for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setTimeout(resolve, 5));
    };
    await settle();
    const built = dom.created.filter((element) => element.tagName === 'SELECT').length;
    expect(built).toBe(1);
    tick();
    await settle();
    expect(dom.created.filter((element) => element.tagName === 'SELECT')).toHaveLength(built);
  });
});

type PageRequest = { url: string; method: string; body: unknown };
type PageReply = { status?: number; data: Record<string, unknown> };

interface MountedPage {
  dom: ReturnType<typeof fakeDocument>;
  sources: Array<{ onmessage?: (message: { data: string }) => void }>;
  tick: () => void;
  settle: () => Promise<void>;
  timers: { armed: number };
}

/** Loads the page script into the fake DOM; `reply` answers every fetch the page makes. */
async function mountPage(reply: (request: PageRequest) => PageReply | Promise<PageReply>): Promise<MountedPage> {
  const { port } = await start({}, { secret: SECRET });
  const page = await send(port, 'GET', '/', { cookie: `omc_hub=${encodeURIComponent(SECRET)}` });
  const script = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(page.body)?.[1] ?? '';
  const dom = fakeDocument(page.body);
  const sources: MountedPage['sources'] = [];
  const timers = { armed: 0 };
  let tick: () => void = () => {};
  const fetchStub = async (url: string, init?: { method?: string; body?: string }) => {
    const out = await reply({ url, method: init?.method ?? 'GET', body: init?.body === undefined ? undefined : JSON.parse(init.body) });
    const status = out.status ?? 200;
    return { ok: status < 400, status, json: async () => out.data };
  };
  runInNewContext(script, {
    document: dom.document,
    fetch: fetchStub,
    EventSource: class {
      onmessage?: (message: { data: string }) => void;
      constructor() {
        sources.push(this);
      }
      close() {}
    },
    setTimeout: (refresh: () => void) => {
      tick = refresh;
      timers.armed += 1;
      return 0;
    },
    console,
  });
  const settle = async () => {
    for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setTimeout(resolve, 5));
  };
  await settle();
  return { dom, sources, timers, tick: () => tick(), settle };
}

/** The listings the page reads on each refresh, answered from the given sessions; undefined for any other request. */
function listings(request: PageRequest, sessions: unknown[] = []): PageReply | undefined {
  if (request.url.startsWith('/api/sessions')) return { data: { sessions, errors: [] } };
  if (request.url.startsWith('/api/questions')) return { data: { questions: [], errors: [] } };
  if (request.url.startsWith('/api/permissions')) return { data: { requests: [], errors: [] } };
  return undefined;
}

function setValue(dom: ReturnType<typeof fakeDocument>, id: string, value: string): void {
  const field = dom.byId.get(id);
  if (field) field.value = value;
}

function findButton(dom: ReturnType<typeof fakeDocument>, label: string): Element | undefined {
  return dom.created.find((element) => element.tagName === 'BUTTON' && element.textContent === label);
}

describe('hub page actions', () => {
  it('sends every option picked in a multi-select question, not just the first', async () => {
    const posted: PageRequest[] = [];
    const multi = {
      question_id: 'q9',
      session: 's1',
      questions: [{ question: 'Which?', multiSelect: true, options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }] }],
    };
    const { dom, settle } = await mountPage((request) => {
      if (request.method === 'POST') {
        posted.push(request);
        return { data: { accepted: true } };
      }
      if (request.url.startsWith('/api/questions')) return { data: { questions: [multi], errors: [] } };
      if (request.url.startsWith('/api/permissions')) return { data: { requests: [], errors: [] } };
      return { data: { sessions: [], errors: [] } };
    });
    const select = dom.created.find((element) => element.tagName === 'SELECT');
    expect(select?.multiple).toBe(true);
    const [first, , third] = select?.children ?? [];
    first.selected = true;
    third.selected = true;
    findButton(dom, 'Answer')?.click();
    await settle();
    expect(posted.map((request) => [request.url, request.body])).toEqual([['/api/questions/q9/answer', { answers: { 'Which?': ['A', 'C'] } }]]);
  });

  it('sends the one option picked in a single-choice question as its label, not as a list', async () => {
    const posted: PageRequest[] = [];
    const single = { question_id: 'q8', session: 's1', questions: [{ question: 'Which?', options: [{ label: 'A' }, { label: 'B' }] }] };
    const { dom, settle } = await mountPage((request) => {
      if (request.method === 'POST') {
        posted.push(request);
        return { data: { accepted: true } };
      }
      if (request.url.startsWith('/api/questions')) return { data: { questions: [single], errors: [] } };
      return listings(request) ?? { data: {} };
    });
    const select = dom.created.find((element) => element.tagName === 'SELECT');
    expect(select?.multiple).toBe(false);
    const [, second] = select?.children ?? [];
    second.selected = true;
    findButton(dom, 'Answer')?.click();
    await settle();
    expect(posted.map((request) => [request.url, request.body])).toEqual([['/api/questions/q8/answer', { answers: { 'Which?': 'B' } }]]);
  });

  it('keeps a refused message in view through the refresh and clears it only once it is sent', async () => {
    let refused = true;
    const { dom, settle, tick } = await mountPage((request) => {
      if (request.method === 'POST') {
        return refused ? { status: 409, data: { error: { code: 'session_busy' } } } : { data: { accepted: true } };
      }
      return listings(request, [{ id: 's1', name: 'work', state: 'done' }]) ?? { data: {} };
    });
    findButton(dom, 'work')?.click();
    setValue(dom, 'send-prompt', 'hello');
    dom.byId.get('send')?.dispatch('submit');
    await settle();
    tick();
    await settle();
    expect(dom.byId.get('actionline')?.textContent).toBe('session_busy');
    expect(dom.byId.get('statusline')?.textContent).toMatch(/^Updated /);
    expect(dom.byId.get('send-prompt')?.value).toBe('hello');
    refused = false;
    dom.byId.get('send')?.dispatch('submit');
    await settle();
    expect(dom.byId.get('actionline')?.textContent).toBe('Message sent.');
    expect(dom.byId.get('send-prompt')?.value).toBe('');
  });

  it('keeps a message typed while the send is pending, and clears only the message that was sent', async () => {
    let release: () => void = () => {};
    const { dom, settle } = await mountPage((request) => {
      if (request.method === 'POST') {
        return new Promise<PageReply>((resolve) => {
          release = () => resolve({ data: { accepted: true } });
        });
      }
      return listings(request, [{ id: 's1', name: 'work', state: 'done' }]) ?? { data: {} };
    });
    findButton(dom, 'work')?.click();
    setValue(dom, 'send-prompt', 'first');
    dom.byId.get('send')?.dispatch('submit');
    await settle();
    setValue(dom, 'send-prompt', 'second');
    release();
    await settle();
    expect(dom.byId.get('actionline')?.textContent).toBe('Message sent.');
    expect(dom.byId.get('send-prompt')?.value).toBe('second');
  });

  it('keeps a first prompt typed while the start is pending, and clears only the fields that were sent', async () => {
    let release: () => void = () => {};
    const { dom, settle } = await mountPage((request) => {
      if (request.method === 'POST') {
        return new Promise<PageReply>((resolve) => {
          release = () => resolve({ data: { key: 'new-1' } });
        });
      }
      return listings(request) ?? { data: {} };
    });
    setValue(dom, 'new-cwd', '/work/projekt');
    setValue(dom, 'new-prompt', 'go');
    dom.byId.get('new-session')?.dispatch('submit');
    await settle();
    setValue(dom, 'new-prompt', 'next');
    release();
    await settle();
    expect(dom.byId.get('new-cwd')?.value).toBe('');
    expect(dom.byId.get('new-prompt')?.value).toBe('next');
  });

  it('sends one start for a double press, with one idempotency key, and clears the form once it succeeds', async () => {
    const starts: PageRequest[] = [];
    let release: () => void = () => {};
    const { dom, settle } = await mountPage((request) => {
      if (request.method === 'POST') {
        starts.push(request);
        return new Promise<PageReply>((resolve) => {
          release = () => resolve({ data: { key: 'new-1' } });
        });
      }
      return listings(request) ?? { data: {} };
    });
    setValue(dom, 'new-cwd', '/work/projekt');
    setValue(dom, 'new-prompt', 'go');
    const form = dom.byId.get('new-session');
    form?.dispatch('submit');
    form?.dispatch('submit');
    await settle();
    expect(starts).toHaveLength(1);
    expect(starts[0].body).toMatchObject({ cwd: '/work/projekt', prompt: 'go', idempotency_key: expect.any(String) });
    expect(dom.byId.get('start-button')?.disabled).toBe(true);
    release();
    await settle();
    expect(dom.byId.get('start-button')?.disabled).toBe(false);
    expect(dom.byId.get('new-prompt')?.value).toBe('');
    expect(dom.byId.get('new-cwd')?.value).toBe('');
  });

  it('sends each permission decision and the stop with its own method and path', async () => {
    const sent: PageRequest[] = [];
    const { dom, sources, settle } = await mountPage((request) => {
      if (request.method === 'POST') {
        sent.push(request);
        return { data: { ok: true } };
      }
      if (request.url.startsWith('/api/permissions')) {
        return { data: { requests: [{ request_id: 'p1', session: 's1', tool_name: 'Bash', tool_input: {} }], errors: [] } };
      }
      return listings(request, [{ id: 's1', name: 'work', state: 'done' }]) ?? { data: {} };
    });
    findButton(dom, 'work')?.click();
    await settle();
    findButton(dom, 'Allow')?.click();
    await settle();
    findButton(dom, 'Deny')?.click();
    await settle();
    dom.byId.get('stop')?.click();
    await settle();
    expect(sent.map((request) => [request.url, request.body])).toEqual([
      ['/api/permissions/p1/decision', { decision: 'allow' }],
      ['/api/permissions/p1/decision', { decision: 'deny' }],
      ['/api/sessions/s1/stop', {}],
    ]);
    sources[0].onmessage?.({ data: JSON.stringify({ type: 'turn_completed', last_assistant_message: 'done here' }) });
    expect(dom.byId.get('tail')?.textContent).toBe('done here');
  });

  it('shows a permission request as text, markup included', async () => {
    const { dom, settle } = await mountPage((request) => {
      if (request.url.startsWith('/api/permissions')) {
        return { data: { requests: [{ request_id: 'p1', session: NAME, tool_name: NAME, tool_input: { command: NAME } }], errors: [] } };
      }
      return listings(request) ?? { data: {} };
    });
    await settle();
    expect(dom.created.some((element) => element.textContent === `Session ${NAME} asks to use ${NAME}`)).toBe(true);
    expect(dom.byId.get('statusline')?.textContent).toMatch(/^Updated /);
    expect(dom.created.some((element) => element.tagName === 'IMG')).toBe(false);
  });

  it('arms the next refresh only after the previous one settles', async () => {
    let open: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const { timers, settle } = await mountPage(async (request) => {
      await gate;
      return listings(request) ?? { data: {} };
    });
    expect(timers.armed).toBe(0);
    open();
    await settle();
    expect(timers.armed).toBe(1);
  });

  it('does not rebuild the permission cards on a refresh when the requests did not change', async () => {
    const { dom, tick, settle } = await mountPage((request) => {
      if (request.url.startsWith('/api/permissions')) {
        return { data: { requests: [{ request_id: 'p1', session: 's1', tool_name: 'Bash', tool_input: { command: 'ls' } }], errors: [] } };
      }
      return listings(request) ?? { data: {} };
    });
    const cards = () => dom.created.filter((element) => element.tagName === 'PRE');
    const built = cards().length;
    expect(built).toBe(1);
    tick();
    await settle();
    expect(cards()).toHaveLength(built);
  });

  it('rebuilds the permission cards on a refresh when the requests changed', async () => {
    let requests: unknown[] = [{ request_id: 'p1', session: 's1', tool_name: 'Bash', tool_input: { command: 'ls' } }];
    const { dom, tick, settle } = await mountPage((request) => {
      if (request.url.startsWith('/api/permissions')) return { data: { requests, errors: [] } };
      return listings(request) ?? { data: {} };
    });
    requests = [{ request_id: 'p2', session: 's1', tool_name: 'Edit', tool_input: { command: 'pwd' } }];
    tick();
    await settle();
    expect(dom.byId.get('permissions')?.children.map((card) => card.children[0]?.textContent)).toEqual(['Session s1 asks to use Edit']);
  });
});
