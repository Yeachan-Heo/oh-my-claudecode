/* global AbortSignal, Buffer, Response */
/**
 * Tool policy packs (scripts/lib/tool-policy-packs.mjs): `add` from a directory, a .tar.gz archive or an http(s) URL, the
 * checksum and minimum-version checks, the policies each selector enables, `show` (reads the manifest only) and `remove`.
 */

import { createHash } from 'crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.unmock('child_process');
vi.unmock('node:child_process');

import { spawnSync } from 'child_process';
import { addPack, removePack, showPack } from '../../scripts/lib/tool-policy-packs.mjs';

const sha256 = (text) => createHash('sha256').update(text).digest('hex');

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
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'tool-pack-')));
  home = join(tmp, 'home');
  project = join(tmp, 'project');
  mkdirSync(home, { recursive: true });
  mkdirSync(project, { recursive: true });
  source = writePackSource(join(tmp, 'src'));
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(tmp, { recursive: true, force: true });
});

const installedDir = () => join(home, '.omc', 'tool-policy-packs', 'demo-pack');

function userSwitch() {
  return JSON.parse(readFileSync(join(home, '.omc', 'tool-policies.json'), 'utf8'));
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
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    await expect(addPack({ source: 'http://packs.example/demo-pack.tar.gz', home, cwd: project, env: {} })).rejects.toThrow(/https/);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(existsSync(installedDir())).toBe(false);
  });

  it('refuses a download when OMC_TOOL_POLICY_NO_DOWNLOAD=1', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const env = { OMC_TOOL_POLICY_NO_DOWNLOAD: '1' };
    await expect(addPack({ source: 'https://packs.example/demo-pack.tar.gz', home, cwd: project, env })).rejects.toThrow(/download/i);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('downloads an https URL under a timeout signal and installs it', async () => {
    const archive = makeArchive(source);
    const fetchSpy = vi.fn(async () => new Response(readFileSync(archive)));
    vi.stubGlobal('fetch', fetchSpy);
    const result = await addPack({ source: 'https://packs.example/demo-pack.tar.gz', home, cwd: project, env: {} });
    expect(result.enabled).toEqual(['demo-pack/no-rm-env']);
    expect(existsSync(join(installedDir(), 'manifest.json'))).toBe(true);
    expect(fetchSpy.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });

  it('refuses a download larger than the 10 MiB cap and installs nothing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(Buffer.alloc(10 * 1024 * 1024 + 1))));
    await expect(addPack({ source: 'https://packs.example/demo-pack.tar.gz', home, cwd: project, env: {} })).rejects.toThrow(/larger than/);
    expect(existsSync(installedDir())).toBe(false);
  });

  it('refuses a download whose SHA-256 differs from --sha256, and installs a matching one', async () => {
    const archive = makeArchive(source);
    const bytes = readFileSync(archive);
    const url = 'https://packs.example/demo-pack.tar.gz';
    vi.stubGlobal('fetch', vi.fn(async () => new Response(bytes)));
    await expect(addPack({ source: url, home, cwd: project, env: {}, sha256Pin: '0'.repeat(64) })).rejects.toThrow(/sha256/i);
    expect(existsSync(installedDir())).toBe(false);
    const result = await addPack({ source: url, home, cwd: project, env: {}, sha256Pin: sha256(bytes) });
    expect(result.enabled).toEqual(['demo-pack/no-rm-env']);
  });

  it('refuses --sha256 for a source that is not an https URL', async () => {
    await expect(addPack({ source, home, cwd: project, env: {}, sha256Pin: '0'.repeat(64) })).rejects.toThrow(/https URL only/);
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

  it('remove deletes the installed pack and disables its policies', async () => {
    await addPack({ source, home, cwd: project, env: {}, all: true });
    await removePack({ name: 'demo-pack', home, cwd: project });
    expect(existsSync(installedDir())).toBe(false);
    expect(userSwitch().enabledPolicies).toEqual([]);
  });
});
