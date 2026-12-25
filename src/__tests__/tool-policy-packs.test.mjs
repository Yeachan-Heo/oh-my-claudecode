/* global AbortController, AbortSignal, Buffer, process, setImmediate */
/**
 * Tool policy packs (scripts/lib/tool-policy-packs.mjs): `add` from a directory, a .tar.gz archive or an http(s) URL, the
 * checksum and minimum-version checks, the policies each selector enables, `show` (reads the manifest only) and `remove`.
 */

import { createHash } from 'crypto';
import { gunzipSync, gzipSync } from 'zlib';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, truncateSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

import { spawnSync } from 'child_process';
import { addPack, removePack, showPack } from '../../scripts/lib/tool-policy-packs.mjs';
import { packageRootOf, toolPolicyWorkerPath } from '../../scripts/lib/tool-policy-custom.mjs';
import { promises as dnsPromises } from 'dns';
import https from 'https';
import { EventEmitter } from 'events';
import { Readable } from 'stream';

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

// Stands in for https.request. Request n gets replies[n], the last reply again once they run out; with no replies any request fails.
// A reply is { status, headers, body }; stall keeps the body open, and after runs one task later, so the caller has attached its listeners.
function stubHttps(...replies) {
  let call = 0;
  return vi.spyOn(https, 'request').mockImplementation((_href, options, onResponse) => {
    if (replies.length === 0) throw new Error('unexpected https request');
    const reply = replies[Math.min(call, replies.length - 1)];
    call += 1;
    const request = new EventEmitter();
    request.end = () => {
      const body = new Readable({ read() {} });
      body.statusCode = reply.status;
      body.headers = reply.headers ?? {};
      if (reply.body) body.push(reply.body);
      if (!reply.stall) body.push(null);
      options.signal?.addEventListener('abort', () => body.destroy(new Error('aborted')));
      setImmediate(() => {
        onResponse(body);
        setImmediate(() => reply.after?.());
      });
    };
    return request;
  });
}

// The bundled CLI is bridge/cli.cjs, so import.meta.url names bridge/ there; the worker and package.json stay under the package root.
describe('bundled CLI layout: the package root and the tool policy worker', () => {
  it('finds the worker and the package root from bridge/ and from scripts/lib/', () => {
    const pkg = realpathSync(mkdtempSync(join(tmpdir(), 'tool-pack-layout-')));
    try {
      mkdirSync(join(pkg, 'bridge'), { recursive: true });
      mkdirSync(join(pkg, 'scripts', 'lib'), { recursive: true });
      writeFileSync(join(pkg, 'package.json'), '{"name":"oh-my-claude-sisyphus","version":"1.0.0"}\n');
      writeFileSync(join(pkg, 'scripts', 'lib', 'tool-policy-worker.mjs'), '');
      const worker = join(pkg, 'scripts', 'lib', 'tool-policy-worker.mjs');
      expect(packageRootOf(join(pkg, 'bridge'))).toBe(pkg);
      expect(packageRootOf(join(pkg, 'scripts', 'lib'))).toBe(pkg);
      expect(toolPolicyWorkerPath(join(pkg, 'bridge'))).toBe(worker);
      expect(toolPolicyWorkerPath(join(pkg, 'scripts', 'lib'))).toBe(worker);
      expect(existsSync(join(pkg, 'bridge', 'tool-policy-worker.mjs'))).toBe(false);
    } finally {
      rmSync(pkg, { recursive: true, force: true });
    }
  });
});

const PACK = {
  name: 'demo-pack',
  version: '1.0.0',
  minOmcVersion: '1.0.0',
  policies: [
    { name: 'no-rm-env', file: 'no-rm-env.mjs', tools: ['Bash'], category: 'destructive', safeUnattended: true, description: 'Refuses rm of .env.' },
    { name: 'other', file: 'other.mjs', tools: ['Bash'], category: 'remote', safeUnattended: false, description: 'Another policy.' },
  ],
};

const FILES = {
  'no-rm-env.mjs': `export default { name: 'no-rm-env', events: ['PreToolUse'], tools: ['Bash'], fn: () => undefined };\n`,
  'other.mjs': `export default { name: 'other', events: ['PreToolUse'], tools: ['Bash'], fn: () => undefined };\n`,
};

// A pack source directory: manifest.json, the policy files, and SHA256SUMS over all of them.
function writePackSource(dir, manifest = PACK, files = FILES) {
  const all = { 'manifest.json': `${JSON.stringify(manifest, null, 2)}\n`, ...files };
  for (const [file, body] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), body);
  }
  writeFileSync(join(dir, 'SHA256SUMS'), sumsOf(all));
  return dir;
}

function sumsOf(all) {
  return Object.entries(all).map(([file, body]) => `${sha256(body)}  ${file}\n`).join('');
}

let tmp = '';
let home = '';
let project = '';
let source = '';

beforeEach(() => {
  // Every name the tests use resolves to a public address, so the download check passes unless a test says otherwise.
  vi.spyOn(dnsPromises, 'lookup').mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'tool-pack-')));
  home = join(tmp, 'home');
  project = join(tmp, 'project');
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  source = writePackSource(join(tmp, 'src'));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  rmSync(tmp, { recursive: true, force: true });
});

const installedDir = () => join(home, '.omc', 'tool-policy-packs', 'demo-pack');

function userSwitch() {
  return JSON.parse(readFileSync(join(home, '.omc', 'tool-policies.json'), 'utf8'));
}

function projectSwitch() {
  return JSON.parse(readFileSync(join(project, '.omc', 'tool-policies.json'), 'utf8'));
}

// A .tar.gz with raw entries, so a test can hold a name or a link that tar itself would not create.
function rawTarGz(entries) {
  const blocks = [];
  for (const { name, type = '0', body = '', linkname = '' } of entries) {
    const header = Buffer.alloc(512);
    header.write(name, 0, 100);
    header.write('0000644\0', 100);
    header.write('0000000\0', 108);
    header.write('0000000\0', 116);
    header.write(`${Buffer.byteLength(body).toString(8).padStart(11, '0')}\0`, 124);
    header.write('00000000000\0', 136);
    header.write('        ', 148);
    header.write(type, 156);
    header.write(linkname, 157, 100);
    header.write('ustar\0', 257);
    header.write('00', 263);
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    const data = Buffer.from(body);
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

// A .tar.gz whose single top-level directory holds the pack, as a release archive would.
function makeArchive(dir, name = 'demo-pack.tar.gz') {
  const archive = join(tmp, name);
  const made = spawnSync('tar', ['-czf', archive, '-C', dirname(dir), basename(dir)]);
  expect(made.status, String(made.stderr)).toBe(0);
  return archive;
}

describe('tool policy packs: add', () => {
  it('installs the pack and enables only the safeUnattended policies by default', async () => {
    const result = await addPack({ source, home, cwd: project, env: {} });
    expect(result.name).toBe('demo-pack');
    expect(result.enabled).toEqual(['demo-pack/no-rm-env']);
    expect(existsSync(join(installedDir(), 'manifest.json'))).toBe(true);
    expect(userSwitch().enabledPolicies).toEqual(['demo-pack/no-rm-env']);
  });

  it('refuses an archive whose unpacked tar stream is over the cap, and installs nothing', async () => {
    const archive = join(tmp, 'bomb.tar.gz');
    writeFileSync(archive, gzipSync(Buffer.alloc(100 * 1024 * 1024 + 1)));
    await expect(addPack({ source: archive, home, cwd: project, env: {} })).rejects.toThrow(/unpacks to more than 104857600 bytes/);
    expect(existsSync(installedDir())).toBe(false);
  });

  it('a first add keeps the entries of policies the manifest still has, in the scope where they are', async () => {
    mkdirSync(join(project, '.omc'), { recursive: true });
    writeFileSync(join(project, '.omc', 'tool-policies.json'), JSON.stringify({ enabledPolicies: ['demo-pack/other'] }));
    const result = await addPack({ source, home, cwd: project, env: {} });
    expect(result.removed).toEqual([]);
    expect(projectSwitch().enabledPolicies).toEqual(['demo-pack/other']);
    expect(userSwitch().enabledPolicies).toEqual(['demo-pack/no-rm-env']);
  });

  it('a re-add removes the entries of policies the new manifest dropped, and reports them', async () => {
    await addPack({ source, home, cwd: project, env: {}, all: true });
    mkdirSync(join(project, '.omc'), { recursive: true });
    writeFileSync(join(project, '.omc', 'tool-policies.json'), JSON.stringify({ enabledPolicies: ['demo-pack/other'] }));
    const v2 = writePackSource(join(tmp, 'v2'), { ...PACK, policies: [PACK.policies[0]] }, { 'no-rm-env.mjs': FILES['no-rm-env.mjs'] });
    const result = await addPack({ source: v2, home, cwd: project, env: {} });
    expect(result.enabled).toEqual(['demo-pack/no-rm-env']);
    expect(result.removed).toEqual(['demo-pack/other']);
    expect(projectSwitch().enabledPolicies).toEqual([]);
    expect(userSwitch().enabledPolicies).toEqual(['demo-pack/no-rm-env']);
  });

  it('refuses a category the pack does not have, before installing anything', async () => {
    await expect(addPack({ source, home, cwd: project, env: {}, categories: ['destructve'] })).rejects.toThrow(/no category destructve/);
    expect(existsSync(installedDir())).toBe(false);
  });

  it('refuses a policy file that does not match SHA256SUMS and installs nothing', async () => {
    writeFileSync(join(source, 'other.mjs'), 'export default { changed: true };\n');
    await expect(addPack({ source, home, cwd: project, env: {} })).rejects.toThrow(/checksum/i);
    expect(existsSync(installedDir())).toBe(false);
  });

  it('refuses a pack whose policy file has no checksum line', async () => {
    const all = { 'manifest.json': `${JSON.stringify(PACK, null, 2)}\n`, 'no-rm-env.mjs': FILES['no-rm-env.mjs'] };
    writeFileSync(join(source, 'SHA256SUMS'), sumsOf(all));
    await expect(addPack({ source, home, cwd: project, env: {} })).rejects.toThrow(/checksum/i);
    expect(existsSync(installedDir())).toBe(false);
  });

  it('refuses a pack that needs a newer OMC than this one', async () => {
    writePackSource(source, { ...PACK, minOmcVersion: '99.0.0' });
    await expect(addPack({ source, home, cwd: project, env: {} })).rejects.toThrow(/minOmcVersion/);
    expect(existsSync(installedDir())).toBe(false);
  });

  it('refuses a directory without a manifest', async () => {
    const empty = join(tmp, 'empty');
    mkdirSync(empty);
    await expect(addPack({ source: empty, home, cwd: project, env: {} })).rejects.toThrow(/manifest/i);
  });

  it('--all enables every policy', async () => {
    const result = await addPack({ source, home, cwd: project, env: {}, all: true });
    expect([...result.enabled].sort()).toEqual(['demo-pack/no-rm-env', 'demo-pack/other']);
  });

  it('refuses an unknown policy name even with --all, and installs nothing', async () => {
    await expect(addPack({ source, home, cwd: project, env: {}, all: true, policies: ['no-such'] })).rejects.toThrow(/the pack has no policy no-such/);
    expect(existsSync(join(home, '.omc', 'tool-policy-packs', 'demo-pack'))).toBe(false);
  });

  it('--policy replaces the default selection with the named policies', async () => {
    const result = await addPack({ source, home, cwd: project, env: {}, policies: ['other'] });
    expect(result.enabled).toEqual(['demo-pack/other']);
  });

  it('--category selects the policies of that category', async () => {
    const result = await addPack({ source, home, cwd: project, env: {}, categories: ['remote'] });
    expect(result.enabled).toEqual(['demo-pack/other']);
  });

  it('installs from a .tar.gz archive the same way as from a directory', async () => {
    const archive = makeArchive(source);
    const result = await addPack({ source: archive, home, cwd: project, env: {} });
    expect(result.enabled).toEqual(['demo-pack/no-rm-env']);
    expect(existsSync(join(installedDir(), 'no-rm-env.mjs'))).toBe(true);
  });

  it('refuses an http:// URL before any request is made', async () => {
    const requestSpy = stubHttps();
    await expect(addPack({ source: 'http://packs.example/demo-pack.tar.gz', home, cwd: project, env: {} })).rejects.toThrow(/https/);
    expect(requestSpy).not.toHaveBeenCalled();
    expect(existsSync(installedDir())).toBe(false);
  });

  it('refuses a download when OMC_TOOL_POLICY_NO_DOWNLOAD=1', async () => {
    const requestSpy = stubHttps();
    const env = { OMC_TOOL_POLICY_NO_DOWNLOAD: '1' };
    await expect(addPack({ source: 'https://packs.example/demo-pack.tar.gz', home, cwd: project, env })).rejects.toThrow(/download/i);
    expect(requestSpy).not.toHaveBeenCalled();
  });

  it('downloads an https URL under a timeout signal and installs it', async () => {
    const archive = makeArchive(source);
    const requestSpy = stubHttps({ status: 200, body: readFileSync(archive) });
    const result = await addPack({ source: 'https://packs.example/demo-pack.tar.gz', home, cwd: project, env: {} });
    expect(result.enabled).toEqual(['demo-pack/no-rm-env']);
    expect(existsSync(join(installedDir(), 'manifest.json'))).toBe(true);
    expect(requestSpy.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
    expect(requestSpy.mock.calls[0][1].headers).toEqual({ 'user-agent': 'oh-my-claudecode', accept: '*/*', 'accept-encoding': 'identity' });
  });

  it('refuses a download larger than the 10 MiB cap and installs nothing', async () => {
    stubHttps({ status: 200, body: Buffer.alloc(10 * 1024 * 1024 + 1) });
    await expect(addPack({ source: 'https://packs.example/demo-pack.tar.gz', home, cwd: project, env: {} })).rejects.toThrow(/larger than/);
    expect(existsSync(installedDir())).toBe(false);
  });

  it('refuses a download whose SHA-256 differs from --sha256, and installs a matching one', async () => {
    const archive = makeArchive(source);
    const bytes = readFileSync(archive);
    const url = 'https://packs.example/demo-pack.tar.gz';
    stubHttps({ status: 200, body: bytes });
    await expect(addPack({ source: url, home, cwd: project, env: {}, sha256Pin: '0'.repeat(64) })).rejects.toThrow(/sha256/i);
    expect(existsSync(installedDir())).toBe(false);
    const result = await addPack({ source: url, home, cwd: project, env: {}, sha256Pin: sha256(bytes) });
    expect(result.enabled).toEqual(['demo-pack/no-rm-env']);
  });

  it('refuses --sha256 for a source that is not an https URL', async () => {
    await expect(addPack({ source, home, cwd: project, env: {}, sha256Pin: '0'.repeat(64) })).rejects.toThrow(/https URL only/);
  });

  it('refuses a malformed --sha256 before any download', async () => {
    const requestSpy = stubHttps();
    for (const sha256Pin of ['zz', '']) {
      await expect(addPack({ source: 'https://packs.example/demo-pack.tar.gz', home, cwd: project, env: {}, sha256Pin })).rejects.toThrow(/64-digit/);
    }
    expect(requestSpy).not.toHaveBeenCalled();
  });

  it('refuses a redirect to an http:// URL, and installs nothing', async () => {
    stubHttps({ status: 302, headers: { location: 'http://mirror.example/demo-pack.tar.gz' } });
    await expect(addPack({ source: 'https://packs.example/demo-pack.tar.gz', home, cwd: project, env: {} })).rejects.toThrow(/only https/);
    expect(existsSync(installedDir())).toBe(false);
  });

  it('refuses a literal loopback, private or link-local host before any request is made', async () => {
    const requestSpy = stubHttps();
    for (const host of ['127.0.0.1', '10.0.0.5', '192.168.1.9', '169.254.169.254', '[::1]', '[::ffff:127.0.0.1]', '[fd00::1]']) {
      await expect(addPack({ source: `https://${host}/demo-pack.tar.gz`, home, cwd: project, env: {} })).rejects.toThrow(/not a public address/);
    }
    expect(requestSpy).not.toHaveBeenCalled();
  });

  it('refuses the IPv6 and IPv4 ranges that embed or document an address, as ssrf-guard does', async () => {
    const requestSpy = stubHttps();
    for (const host of ['[::7f00:1]', '[::127.0.0.1]', '[64:ff9b::7f00:1]', '[64:ff9b:1::1]', '[100::1]', '[2001::1]', '[2002:7f00:1::]', '[3fff::1]', '[fec0::1]', '192.0.0.1', '192.0.2.1', '198.51.100.1', '203.0.113.5']) {
      await expect(addPack({ source: `https://${host}/demo-pack.tar.gz`, home, cwd: project, env: {} })).rejects.toThrow(/not a public address/);
    }
    expect(requestSpy).not.toHaveBeenCalled();
  });

  it('connects to the addresses its check accepted, and checks each redirect hop on its own', async () => {
    dnsPromises.lookup.mockImplementation(async (host) => [{ address: host === 'mirror.example' ? '93.184.216.35' : '93.184.216.34', family: 4 }]);
    const requestSpy = stubHttps(
      { status: 302, headers: { location: 'https://mirror.example/demo-pack.tar.gz' } },
      { status: 200, body: readFileSync(makeArchive(source)) },
    );
    const result = await addPack({ source: 'https://packs.example/demo-pack.tar.gz', home, cwd: project, env: {} });
    expect(result.enabled).toEqual(['demo-pack/no-rm-env']);
    const pinned = (call, all) => new Promise((resolve, reject) => {
      requestSpy.mock.calls[call][1].lookup('ignored.example', { all }, (error, address) => (error ? reject(error) : resolve(address)));
    });
    expect(await pinned(0, false)).toBe('93.184.216.34');
    expect(await pinned(1, false)).toBe('93.184.216.35');
    expect(await pinned(0, true)).toEqual([{ address: '93.184.216.34', family: 4 }]);
    expect(await pinned(1, true)).toEqual([{ address: '93.184.216.35', family: 4 }]);
    expect(dnsPromises.lookup).toHaveBeenCalledTimes(2);
  });

  it('refuses a name that resolves to a private address, before any request is made', async () => {
    dnsPromises.lookup.mockResolvedValueOnce([{ address: '93.184.216.34', family: 4 }, { address: '10.1.2.3', family: 4 }]);
    const requestSpy = stubHttps();
    await expect(addPack({ source: 'https://packs.example/demo-pack.tar.gz', home, cwd: project, env: {} })).rejects.toThrow(/not a public address/);
    expect(requestSpy).not.toHaveBeenCalled();
  });

  it('checks the host of a redirect before it is requested, and refuses a hop to a private address', async () => {
    const requestSpy = stubHttps({ status: 302, headers: { location: 'https://10.0.0.1/demo-pack.tar.gz' } });
    await expect(addPack({ source: 'https://packs.example/demo-pack.tar.gz', home, cwd: project, env: {} })).rejects.toThrow(/not a public address/);
    expect(requestSpy).toHaveBeenCalledTimes(1);
    expect(existsSync(installedDir())).toBe(false);
  });

  it('stops a download whose body stalls when the timeout signal fires', async () => {
    const controller = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
    const requestSpy = stubHttps({ status: 200, body: Buffer.from('partial'), stall: true, after: () => controller.abort() });
    await expect(addPack({ source: 'https://packs.example/demo-pack.tar.gz', home, cwd: project, env: {} })).rejects.toThrow('download of https://packs.example/demo-pack.tar.gz timed out (limit 30 s)');
    expect(timeout).toHaveBeenCalledWith(30000);
    expect(requestSpy.mock.calls[0][1].signal).toBe(controller.signal);
    timeout.mockRestore();
    expect(existsSync(installedDir())).toBe(false);
  });

  it('refuses an archive whose file does not match SHA256SUMS, and a download of the same bytes', async () => {
    writeFileSync(join(source, 'other.mjs'), 'changed\n');
    const archive = makeArchive(source);
    await expect(addPack({ source: archive, home, cwd: project, env: {} })).rejects.toThrow(/checksum missing or mismatched/);
    stubHttps({ status: 200, body: readFileSync(archive) });
    await expect(addPack({ source: 'https://packs.example/demo-pack.tar.gz', home, cwd: project, env: {} })).rejects.toThrow(/checksum missing or mismatched/);
    expect(existsSync(installedDir())).toBe(false);
  });

  it('refuses a manifest whose policy file lies outside the pack, and installs nothing', async () => {
    for (const [index, file] of ['../evil.mjs', '/tmp/evil.mjs'].entries()) {
      const dir = writePackSource(join(tmp, `escaping-${index}`), { ...PACK, policies: [{ ...PACK.policies[0], file }] }, { 'other.mjs': FILES['other.mjs'] });
      await expect(addPack({ source: dir, home, cwd: project, env: {} })).rejects.toThrow(/inside the pack/);
    }
    expect(existsSync(installedDir())).toBe(false);
  });

  it('refuses an archive with a link member, and installs nothing', async () => {
    const archive = join(tmp, 'link.tar.gz');
    writeFileSync(archive, rawTarGz([
      { name: 'manifest.json', body: JSON.stringify(PACK) },
      { name: 'x', type: '2', linkname: '/etc' },
    ]));
    await expect(addPack({ source: archive, home, cwd: project, env: {} })).rejects.toThrow(/regular files/);
    expect(existsSync(installedDir())).toBe(false);
  });

  it('refuses an archive with a member whose name is absolute or has .., and installs nothing', async () => {
    for (const name of ['../escape.txt', '/tmp/escape.txt']) {
      const archive = join(tmp, 'escape.tar.gz');
      writeFileSync(archive, rawTarGz([{ name: 'manifest.json', body: JSON.stringify(PACK) }, { name, body: 'x' }]));
      await expect(addPack({ source: archive, home, cwd: project, env: {} })).rejects.toThrow(/absolute path or has \.\./);
    }
    expect(existsSync(installedDir())).toBe(false);
  });
});

// Over the 100 MiB cap. A sparse file of this length takes no disk space beyond the extent it stores, and its tar stream is small.
const SPARSE_BYTES = 200 * 1024 * 1024;
const CAP_ERROR = /unpacks to more than 104857600 bytes/;

// The GNU tar that writes --sparse. bsdtar (macOS, Windows) does not know the option, so the tests that use it are skipped there.
const hasGnuTar = String(spawnSync('tar', ['--version']).stdout).includes('GNU tar');
const itGnuTar = it.skipIf(!hasGnuTar);

// A pack directory whose big.bin is a 200 MiB sparse file: one written byte, and a hole that truncateSync makes.
function writeHugeSparsePack(name) {
  const dir = join(tmp, name);
  mkdirSync(dir);
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(PACK));
  writeFileSync(join(dir, 'big.bin'), 'x');
  truncateSync(join(dir, 'big.bin'), SPARSE_BYTES);
  return dir;
}

// A .tar.gz of the directory, written by tar --sparse in the given format.
function tarSparse(dir, format) {
  const archive = join(tmp, `sparse-${format}.tar.gz`);
  const made = spawnSync('tar', [`--format=${format}`, '--sparse', '-czf', archive, '-C', dir, '.']);
  expect(made.status, String(made.stderr)).toBe(0);
  // The gunzipped tar stream holds the stored extent, not the 200 MiB the file reports. Its length is checked against 1 MiB, well under
  // the 100 MiB gunzip cap, so the refusal below comes from the size check after unpacking and not from the gunzip cap.
  expect(gunzipSync(readFileSync(archive)).length).toBeLessThan(1024 * 1024);
  return archive;
}

// The archive is refused by its unpacked size, installs nothing, and the unpack directory is removed (TMPDIR is pointed at a scratch
// directory that must be empty afterwards).
async function expectSizeRefusal(archive) {
  const scratch = join(tmp, 'scratch');
  mkdirSync(scratch);
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = scratch;
  try {
    await expect(addPack({ source: archive, home, cwd: project, env: {} })).rejects.toThrow(CAP_ERROR);
  } finally {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  }
  expect(readdirSync(scratch)).toEqual([]);
  expect(existsSync(installedDir())).toBe(false);
}

describe('tool policy packs: sparse members', () => {
  itGnuTar('refuses a GNU sparse file over the cap, as tar --format=gnu --sparse writes it, and installs nothing', async () => {
    await expectSizeRefusal(tarSparse(writeHugeSparsePack('gnu-huge'), 'gnu'));
  });

  itGnuTar('refuses a PAX sparse file over the cap, as tar --format=pax --sparse writes it, and installs nothing', async () => {
    await expectSizeRefusal(tarSparse(writeHugeSparsePack('pax-huge'), 'pax'));
  });

  itGnuTar('installs a small sparse file that tar --sparse writes, when its checksum over the full content holds', async () => {
    // big.bin is 48 KiB: 'head', a hole that tar records as no data, then 'tail' at the end. The sums are computed from the full bytes.
    const head = Buffer.from('head');
    const tail = Buffer.from('tail');
    const hole = 48 * 1024;
    const body = Buffer.concat([head, Buffer.alloc(hole - head.length), tail]);
    const dir = writePackSource(join(tmp, 'small-sparse'), PACK, { ...FILES, 'big.bin': body });
    writeFileSync(join(dir, 'big.bin'), head);
    truncateSync(join(dir, 'big.bin'), hole);
    appendFileSync(join(dir, 'big.bin'), tail);
    const archive = join(tmp, 'sparse-small.tar.gz');
    const made = spawnSync('tar', ['--sparse', '-czf', archive, '-C', dir, '.']);
    expect(made.status, String(made.stderr)).toBe(0);
    // The gunzipped stream is shorter than the file content: tar stored the data blocks and left the hole out of the archive.
    expect(gunzipSync(readFileSync(archive)).length).toBeLessThan(body.length);
    const result = await addPack({ source: archive, home, cwd: project, env: {} });
    expect(result.name).toBe('demo-pack');
    expect(readFileSync(join(installedDir(), 'big.bin'))).toEqual(body);
  });
});

describe('tool policy packs: show and remove', () => {
  it('show reads the manifest and checks the sums without importing a policy file', async () => {
    const dir = writePackSource(join(tmp, 'shown'), PACK, {
      ...FILES,
      'no-rm-env.mjs': "throw new Error('imported');\n",
    });
    const shown = await showPack({ source: dir, env: {} });
    expect(shown.name).toBe('demo-pack');
    expect(shown.checksums).toBe('ok');
    expect(shown.policies.map((policy) => policy.name)).toEqual(['no-rm-env', 'other']);
    expect(shown.policies[0]).toMatchObject({ safeUnattended: true, tools: ['Bash'], category: 'destructive' });
  });

  it('show reports a checksum mismatch without refusing to read the manifest', async () => {
    writeFileSync(join(source, 'other.mjs'), 'changed\n');
    const shown = await showPack({ source, env: {} });
    expect(shown.checksums).toBe('mismatch');
  });

  it('remove refuses a pack name that is a path, and deletes nothing outside the packs directory', () => {
    const outside = join(home, '.omc', 'x');
    mkdirSync(outside, { recursive: true });
    expect(() => removePack({ name: '../x', home, cwd: project })).toThrow(/invalid pack name/);
    expect(existsSync(outside)).toBe(true);
  });

  it('remove deletes the installed pack and disables its policies', async () => {
    await addPack({ source, home, cwd: project, env: {}, all: true });
    await removePack({ name: 'demo-pack', home, cwd: project });
    expect(existsSync(installedDir())).toBe(false);
    expect(userSwitch().enabledPolicies).toEqual([]);
  });
});
