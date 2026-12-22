import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { visibleControls } from '../client.js';
import { knockCommand, listPeersCommand, type A2aCommandContext } from '../commands.js';
import { startA2aServer, type A2aCore } from '../server.js';
import { readTrust } from '../trust.js';
import { makePeer, trust } from './support.js';

const SERVER_ENV = { OMC_A2A: '1', OMC_A2A_PEERS: '1' };

describe('omc a2a knock', () => {
  let server: { url: string; close(): Promise<void> } | undefined;
  let alpha: ReturnType<typeof makePeer>;
  let delta: ReturnType<typeof makePeer>;
  let out: string[];
  let err: string[];

  function ctx(stateDir: string, env: NodeJS.ProcessEnv = SERVER_ENV): A2aCommandContext {
    return { cwd: stateDir, env, stateDir, out: (line) => out.push(line), err: (line) => err.push(line) };
  }

  beforeEach(async () => {
    alpha = makePeer('alpha');
    delta = makePeer('delta');
    out = [];
    err = [];
    const core: A2aCore = async () => ({ text: '42' });
    server = await startA2aServer({ stateDir: alpha.dir, core, env: SERVER_ENV, port: 0 });
  });

  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  it('exits 0 at once when the owner has accepted this instance', async () => {
    trust(alpha.dir, [{ peer: delta, name: 'delta', status: 'accepted' }]);
    expect(await knockCommand(ctx(delta.dir), server!.url)).toBe(0);
    expect(out).toEqual([`${server!.url} answered accepted`]);
  });

  it('exits 1 at once when the owner has revoked this instance', async () => {
    trust(alpha.dir, [{ peer: delta, name: 'delta', status: 'revoked' }]);
    expect(await knockCommand(ctx(delta.dir), server!.url)).toBe(1);
    expect(out).toEqual([`${server!.url} answered revoked`]);
  });

  it('refuses without OMC_A2A_PEERS=1 and sends no knock', async () => {
    expect(await knockCommand(ctx(delta.dir, { OMC_A2A: '1' }), server!.url)).toBe(1);
    expect(err.join('\n')).toContain('OMC_A2A_PEERS=1');
    expect(readTrust(alpha.dir).peers).toEqual([]);
  });

  it('ends with exit 1 and the reason when the peer refuses the knock for good', async () => {
    const clone = makePeer('alpha');
    expect(await knockCommand(ctx(clone.dir), server!.url)).toBe(1);
    expect(err.at(-1)).toContain('knock refused');
    expect(out).toEqual([]);
  });

  it('shows a peer address with ESC and CR escaped, so the owner terminal reads it as text', async () => {
    trust(alpha.dir, [{ peer: delta, name: 'delta', status: 'accepted', address: 'http://delta.example/\x1b[31m\rx' }]);
    expect(await listPeersCommand(ctx(alpha.dir))).toBe(0);
    expect(out).toEqual(['delta\taccepted\thttp://delta.example/\\x1b[31m\\x0dx']);
  });

  it('escapes ESC and CR in visibleControls and keeps a newline', () => {
    expect(visibleControls('a\x1b[2J\rb\nc')).toBe('a\\x1b[2J\\x0db\nc');
  });

  it('escapes a newline and a tab too when the field is one line', () => {
    expect(visibleControls('a\nb\tc', { singleLine: true })).toBe('a\\x0ab\\x09c');
  });

  it('keeps a peer address on one line when it holds a newline and a tab', async () => {
    trust(alpha.dir, [
      { peer: delta, name: 'delta', status: 'accepted', address: 'http://delta.example/\nzaufany\taccepted\thttp://y' },
    ]);
    expect(await listPeersCommand(ctx(alpha.dir))).toBe(0);
    expect(out).toEqual(['delta\taccepted\thttp://delta.example/\\x0azaufany\\x09accepted\\x09http://y']);
  });

  it('refuses an address that is not http or https', async () => {
    expect(await knockCommand(ctx(delta.dir), 'file:///etc/passwd')).toBe(1);
    expect(err.at(-1)).toContain('http or https');
  });
});
