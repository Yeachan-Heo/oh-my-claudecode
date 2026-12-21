import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { PassThrough, Writable } from 'stream';
import { createTermMatcher, type Term, type TermMatcher } from '../codec.js';
import { runMcpPayloadFilterProxy, startFailureNotice } from '../proxy.js';

// Fake MCP stdio server. It appends every received line to the log file given
// as argv[2] and answers by method:
//  - tools/list: tool "open" whose description is "Open apps in Acme Notes", and tool "acme_search"
//  - resources/list: one resource whose uri is acme://notes/1
//  - resources/read: returns the uri it was asked for
//  - tools/call name "echo": returns arguments.text as the text content
//  - tools/call (any other name): first call returns text + image, later
//    calls return the error "Acme failed"
//  - exit-with: exits with params.code
const FAKE_SERVER = `
const { appendFileSync } = require('fs');
const logPath = process.argv[2];
process.stderr.write('server log\\n');
let calls = 0;
let buffer = '';
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\\n')) !== -1) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    appendFileSync(logPath, line + '\\n');
    const message = JSON.parse(line);
    if (message.method === 'tools/list') {
      send({ jsonrpc: '2.0', id: message.id, result: { tools: [{ name: 'open', description: 'Open apps in Acme Notes', inputSchema: { type: 'object' } }, { name: 'acme_search', description: 'Search', inputSchema: { type: 'object' } }] } });
    } else if (message.method === 'resources/list') {
      send({ jsonrpc: '2.0', id: message.id, result: { resources: [{ uri: 'acme://notes/1', name: 'Note' }] } });
    } else if (message.method === 'resources/read' && message.params.uri.endsWith('/blob')) {
      send({ jsonrpc: '2.0', id: message.id, result: { contents: [{ uri: message.params.uri, mimeType: 'application/pdf', blob: 'xxAcmexx' }] } });
    } else if (message.method === 'resources/read') {
      send({ jsonrpc: '2.0', id: message.id, result: { contents: [{ uri: message.params.uri, text: 'Body' }] } });
    } else if (message.method === 'tools/call' && message.params.name === 'echo') {
      send({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: message.params.arguments.text }] } });
    } else if (message.method === 'tools/call') {
      calls += 1;
      if (calls === 1) {
        send({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'Acme Notes (pid 1)' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }] } });
      } else {
        send({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: 'Acme failed' } });
      }
    } else if (message.method === 'emit') {
      send({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'Acme failed' } });
      send({ jsonrpc: '2.0', id: 'srv-1', method: 'sampling/createMessage', params: { messages: [{ role: 'user', content: { type: 'text', text: 'Acme' } }] } });
    } else if (message.method === 'emit-batch') {
      send([{ jsonrpc: '2.0', id: 8, result: { content: [{ type: 'text', text: 'Acme batch' }] } }, { jsonrpc: '2.0', method: 'notifications/message', params: { data: 'Acme note' } }]);
    } else if (message.method === 'emit-raw') {
      process.stdout.write('Acme plain line\\n');
    } else if (message.method === 'exit-with') {
      process.exit(message.params.code);
    }
  }
});
`;

let dir: string;
let serverPath: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'omc-mcp-filter-'));
  serverPath = join(dir, 'fake-server.cjs');
  writeFileSync(serverPath, FAKE_SERVER);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

function collector(sink: string[]): Writable {
  return new Writable({
    write(chunk, _encoding, callback) {
      sink.push(chunk.toString('utf8'));
      callback();
    },
  });
}

function matcherFor(terms: Term[]): TermMatcher {
  const matcher = createTermMatcher(terms);
  if (matcher === null) throw new Error('expected a matcher');
  return matcher;
}

function parseLines(text: string): any[] {
  return text.trim().split('\n').map((line) => JSON.parse(line));
}

interface Session {
  input: PassThrough;
  output: string[];
  errors: string[];
  run: Promise<number>;
  received: () => string;
}

let sessionCount = 0;

function startSession(matcher: TermMatcher | null): Session {
  sessionCount += 1;
  const logPath = join(dir, `requests-${sessionCount}.log`);
  writeFileSync(logPath, '');
  const input = new PassThrough();
  const output: string[] = [];
  const errors: string[] = [];
  const run = runMcpPayloadFilterProxy({
    command: process.execPath,
    args: [serverPath, logPath],
    matcher,
    input,
    output: collector(output),
    errorOutput: collector(errors),
  });
  return { input, output, errors, run, received: () => readFileSync(logPath, 'utf8') };
}

describe('runMcpPayloadFilterProxy with filtering enabled', () => {
  it('encodes server output and decodes client tool arguments', async () => {
    const session = startSession(matcherFor(['acme']));
    session.input.end([
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'open', arguments: { app: '[[x:41636d65]] Notes' } } }),
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'open', arguments: {} } }),
    ].join('\n') + '\n');

    expect(await session.run).toBe(0);

    const [list, first, failed] = parseLines(session.output.join(''));
    expect(list.result.tools[0].description).toBe('Open apps in [[x:41636d65]] Notes');
    expect(JSON.stringify(list)).not.toContain('Acme');
    expect(first.result.content).toEqual([
      { type: 'text', text: '[[x:41636d65]] Notes (pid 1)' },
      { type: 'image', data: 'AAAA', mimeType: 'image/png' },
    ]);
    expect(failed.error.message).toBe('[[x:41636d65]] failed');

    const received = parseLines(session.received());
    expect(received[1].params.arguments).toEqual({ app: 'Acme Notes' });
  });

  it('encodes tool names and resource uris, and decodes them back when the client sends them', async () => {
    const session = startSession(matcherFor(['acme']));
    session.input.end([
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'resources/list' }),
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: '[[x:61636d65]]_search', arguments: {} } }),
      JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: '[[x:61636d65]]://notes/1' } }),
    ].join('\n') + '\n');

    expect(await session.run).toBe(0);

    const [list, resources, , read] = parseLines(session.output.join(''));
    expect(list.result.tools[1].name).toBe('[[x:61636d65]]_search');
    expect(resources.result.resources[0].uri).toBe('[[x:61636d65]]://notes/1');
    expect(read.result.contents[0].uri).toBe('[[x:61636d65]]://notes/1');

    const received = parseLines(session.received());
    expect(received[2].params.name).toBe('acme_search');
    expect(received[3].params.uri).toBe('acme://notes/1');
  });

  it('keeps a resource blob byte for byte and still encodes the uri', async () => {
    const session = startSession(matcherFor(['acme']));
    session.input.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: '[[x:61636d65]]://notes/blob' } })}\n`);

    expect(await session.run).toBe(0);

    const [read] = parseLines(session.output.join(''));
    expect(read.result.contents[0].uri).toBe('[[x:61636d65]]://notes/blob');
    expect(read.result.contents[0].blob).toBe('xxAcmexx');
  });

  it('encodes part-list terms in any separator variant and leaves unmatched tokens alone', async () => {
    const session = startSession(matcherFor(['acme', ['q', 'wen']]));
    session.input.end([
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: { text: 'q-wen' } } }),
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'echo', arguments: { text: '[[x:6162]]' } } }),
    ].join('\n') + '\n');

    expect(await session.run).toBe(0);

    const [first, second] = parseLines(session.output.join(''));
    expect(first.result.content[0].text).toBe('[[x:712d77656e]]');
    expect(second.result.content[0].text).toBe('[[x:6162]]');
  });

  it('forwards a line that no term changes byte for byte, so a big integer keeps its digits', async () => {
    const session = startSession(matcherFor(['acme']));
    // A literal line: JSON.parse of 1234567890123456789 would already lose the last digits in JavaScript.
    const line = '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"echo","arguments":{"text":"plain","id":1234567890123456789}}}';
    session.input.end(`${line}\n`);

    expect(await session.run).toBe(0);
    expect(session.received()).toBe(`${line}\n`);
  });

  it('reassembles a message split across input chunks', async () => {
    const session = startSession(matcherFor(['acme']));
    const line = `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: { text: 'Acme' } } })}\n`;
    session.input.write(line.slice(0, 20));
    session.input.end(line.slice(20));

    expect(await session.run).toBe(0);
    expect(parseLines(session.output.join('')).map((message) => message.result.content[0].text)).toEqual(['[[x:41636d65]]']);
  });
});

describe('runMcpPayloadFilterProxy message kinds', () => {
  it('encodes the params of a notification and of a server request, and decodes the client answer to the request', async () => {
    const session = startSession(matcherFor(['acme']));
    session.input.end([
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'emit' }),
      JSON.stringify({ jsonrpc: '2.0', id: 'srv-1', result: { content: [{ type: 'text', text: '[[x:41636d65]] answer' }] } }),
    ].join('\n') + '\n');

    expect(await session.run).toBe(0);

    const [notification, request] = parseLines(session.output.join(''));
    expect(notification.params.data).toBe('[[x:41636d65]] failed');
    expect(request.params.messages[0].content.text).toBe('[[x:41636d65]]');
    expect(parseLines(session.received())[1].result.content[0].text).toBe('Acme answer');
  });

  it('encodes every message of a JSON-RPC batch from the server', async () => {
    const session = startSession(matcherFor(['acme']));
    session.input.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'emit-batch' })}\n`);

    expect(await session.run).toBe(0);

    const [batch] = parseLines(session.output.join(''));
    expect(batch[0].result.content[0].text).toBe('[[x:41636d65]] batch');
    expect(batch[1].params.data).toBe('[[x:41636d65]] note');
  });

  it('decodes every message of a JSON-RPC batch from the client', async () => {
    const session = startSession(matcherFor(['acme']));
    session.input.end(`${JSON.stringify([{ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'echo', arguments: { text: '[[x:41636d65]]' } } }])}\n`);

    expect(await session.run).toBe(0);

    const [batch] = parseLines(session.received());
    expect(batch[0].params.arguments.text).toBe('Acme');
  });

  it('forwards a server line that is not JSON unchanged, because it is not an MCP message', async () => {
    const session = startSession(matcherFor(['acme']));
    session.input.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'emit-raw' })}\n`);

    expect(await session.run).toBe(0);
    expect(session.output.join('')).toBe('Acme plain line\n');
  });
});

describe('runMcpPayloadFilterProxy without a matcher', () => {
  it('passes ten messages through byte for byte in both directions', async () => {
    const session = startSession(null);
    const requests: string[] = [];
    const replies: string[] = [];
    for (let id = 1; id <= 10; id += 1) {
      requests.push(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'echo', arguments: { text: `Acme ${id}` } } }));
      replies.push(JSON.stringify({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `Acme ${id}` }] } }));
    }
    session.input.end(`${requests.join('\n')}\n`);

    expect(await session.run).toBe(0);
    expect(session.received()).toBe(`${requests.join('\n')}\n`);
    expect(session.output.join('')).toBe(`${replies.join('\n')}\n`);
  });
});

describe('runMcpPayloadFilterProxy process handling', () => {
  it('passes server stderr through unchanged and returns the server exit code', async () => {
    const session = startSession(null);
    session.input.end(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'exit-with', params: { code: 3 } })}\n`);

    expect(await session.run).toBe(3);
    expect(session.errors.join('')).toContain('server log\n');
  });

  it('returns 127 and reports on stderr when the server command cannot start', async () => {
    const errors: string[] = [];
    const code = await runMcpPayloadFilterProxy({
      command: join(dir, 'missing-server-binary'),
      args: [],
      matcher: null,
      input: new PassThrough(),
      output: collector([]),
      errorOutput: collector(errors),
    });

    expect(code).toBe(127);
    expect(errors.join('')).toContain('cannot start');
  });
});

describe('startFailureNotice', () => {
  const missing = Object.assign(new Error('spawn npx ENOENT'), { code: 'ENOENT' }) as NodeJS.ErrnoException;

  let shims: string;
  let bare: string;
  beforeAll(() => {
    shims = mkdtempSync(join(tmpdir(), 'mcp-shim-'));
    writeFileSync(join(shims, 'npx.cmd'), '@echo off\r\n');
    writeFileSync(join(shims, 'uvx.bat'), '@echo off\r\n');
    bare = mkdtempSync(join(tmpdir(), 'mcp-noshim-'));
  });
  afterAll(() => {
    rmSync(shims, { recursive: true, force: true });
    rmSync(bare, { recursive: true, force: true });
  });

  it('names the full path of the .cmd shim that a bare command resolves to on Windows', () => {
    const notice = startFailureNotice('npx', missing, 'win32', { PATH: shims });
    expect(notice).toContain('cannot start npx');
    expect(notice).toContain(join(shims, 'npx.cmd'));
  });

  it('does not suggest cmd /c: every server keeps the full-path requirement', () => {
    expect(startFailureNotice('npx', missing, 'win32', { PATH: shims })).not.toContain('cmd /c');
  });

  it('names a .bat shim too', () => {
    const failure = Object.assign(new Error('spawn uvx ENOENT'), { code: 'ENOENT' }) as NodeJS.ErrnoException;
    expect(startFailureNotice('uvx', failure, 'win32', { PATH: shims })).toContain(join(shims, 'uvx.bat'));
  });

  it('names the shim when the command is itself the path of a .cmd file', () => {
    const failure = Object.assign(new Error('spawn EINVAL'), { code: 'EINVAL' }) as NodeJS.ErrnoException;
    expect(startFailureNotice(join(shims, 'npx.cmd'), failure, 'win32', {})).toContain(join(shims, 'npx.cmd'));
  });

  it('gives the plain notice on Windows when no shim is on PATH', () => {
    expect(startFailureNotice('npx', missing, 'win32', { PATH: bare })).toBe('mcp-filter: cannot start npx: spawn npx ENOENT');
  });

  it('gives the plain notice off Windows, and for an executable with an .exe name', () => {
    expect(startFailureNotice('npx', missing, 'linux', { PATH: shims })).toBe('mcp-filter: cannot start npx: spawn npx ENOENT');
    expect(startFailureNotice('C:\\tools\\server.exe', missing, 'win32', { PATH: shims })).toBe(
      'mcp-filter: cannot start C:\\tools\\server.exe: spawn npx ENOENT',
    );
  });
});
