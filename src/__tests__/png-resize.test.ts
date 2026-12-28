import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { crc32, decodePng, downscaledReadInput, encodePng, imageMaxPx, isDownscaleCandidate, pngSize, resizeRgba } from '../../scripts/lib/png-resize.mjs';

const HOOK_PATH = join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs');
// The hook makes no copy where orgPolicyPresent sees an organization policy source: a WSL host, a system managed settings file, a Windows managed settings
// file or registry value (HKLM or HKCU), or CLAUDE_CODE_MANAGED_SETTINGS_PATH. The tests that expect a copy are skipped there (copyOff); on the Windows CI runner
// the check below requires that no such source exists, so these tests run there and are never skipped silently.
const onWin32 = process.platform === 'win32';
// On Windows os.tmpdir() may give an 8.3 short name (RUNNER~1): realpathSync keeps it, realpathSync.native spells the long name, so the two differ.
const shortTmpName = onWin32 && realpathSync(tmpdir()) !== realpathSync.native(tmpdir());
const { orgPolicyPresent } = createRequire(import.meta.url)('../../scripts/provider/lib/settings.cjs');
// Judged with the environment the hook child gets: runRead clears CLAUDE_CODE_MANAGED_SETTINGS_PATH and points the override at a file in a temporary home.
const copyOff = orgPolicyPresent(join(tmpdir(), 'omc-png-resize-no-config'), { ...process.env, CLAUDE_CODE_MANAGED_SETTINGS_PATH: '', OMC_PROVIDER_MANAGED_SETTINGS_FILE: '' });
// A skip of the copy tests on the Windows CI runner would hide a broken registry check, so the runner must hold no policy source.
it.runIf(onWin32 && process.env.CI)('the Windows CI runner holds no organization policy source, so the copy tests run', () => {
  expect(copyOff).toBe(false);
});
// The short-name tests are skipped where os.tmpdir() has no short name; on the Windows CI runner they must run, so the runner must give one.
it.runIf(onWin32 && process.env.CI)('the Windows CI runner gives os.tmpdir() a short name, so the short-name tests run', () => {
  expect(shortTmpName).toBe(true);
});

function solid(width: number, height: number, rgba: [number, number, number, number]): { width: number; height: number; data: Uint8Array } {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) data.set(rgba, i);
  return { width, height, data };
}

// A PNG chunk, framed by hand: length, type, data and the CRC-32 of type and data.
function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'latin1'), data])), 0);
  return Buffer.concat([head, data, tail]);
}

// A PNG built from hand-written bytes: the IHDR chunk, the extra chunks (a palette, a transparency chunk), one IDAT with the zlib
// stream of `raw`, and IEND. Nothing here calls encodePng, so the decoder is checked against bytes the test wrote itself.
function pngFrom(width: number, height: number, colorType: number, raw: Buffer, extra: Buffer[] = []): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // bit depth
  header[9] = colorType;
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([signature, chunk('IHDR', header), ...extra, chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

describe('imageMaxPx (OMC_IMAGE_MAX_PX)', () => {
  it('reads an integer from 64 to 8000 and takes the default (768) for anything else', () => {
    expect(imageMaxPx(undefined)).toBe(768);
    expect(imageMaxPx('512')).toBe(512);
    expect(imageMaxPx(' 1024 ')).toBe(1024);
    expect(imageMaxPx('63')).toBe(768);
    expect(imageMaxPx('8001')).toBe(768);
    expect(imageMaxPx('512px')).toBe(768);
    expect(imageMaxPx('')).toBe(768);
  });
});

describe('PreToolUse downscale of a full Read of a PNG (OMC_IMAGE_DOWNSCALE=1)', () => {
  let dir: string;
  let home: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-image-downscale-'));
    execFileSync('git', ['init', '-q', dir]);
    home = mkdtempSync(join(tmpdir(), 'omc-image-home-'));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  function runRead(toolInput: Record<string, unknown>, env: Record<string, string> = {}, options: { cwd?: string; permissionMode?: string } = {}): Record<string, unknown> {
    const cwd = options.cwd ?? dir;
    const stdout = execFileSync(process.execPath, [HOOK_PATH], {
      cwd,
      input: JSON.stringify({ tool_name: 'Read', tool_input: toolInput, cwd, session_id: 'session-image', permission_mode: options.permissionMode }),
      encoding: 'utf-8',
      timeout: 20000,
      env: {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        CLAUDE_CONFIG_DIR: join(home, '.claude'),
        OMC_PROVIDER_MANAGED_SETTINGS_FILE: join(home, 'managed-settings.json'),
        CLAUDE_CODE_MANAGED_SETTINGS_PATH: '',
        NODE_ENV: 'test',
        DISABLE_OMC: '',
        OMC_SKIP_HOOKS: '',
        OMC_STATE_DIR: '',
        CLAUDE_PLUGIN_ROOT: '',
        CLAUDE_PROJECT_DIR: '',
        OMC_QUIET: '',
        OMC_READ_BUDGET: '',
        OMC_IMAGE_DOWNSCALE: '',
        OMC_IMAGE_MAX_PX: '',
        OMC_JEV_COMPACT_PRIVATE_PATHS: '',
        ...env,
      },
    });
    return JSON.parse(stdout);
  }

  function updatedInputOf(output: Record<string, unknown>): Record<string, unknown> | undefined {
    return (output.hookSpecificOutput as { updatedInput?: Record<string, unknown> } | undefined)?.updatedInput;
  }

  function writePng(name: string, width: number, height: number): string {
    const path = join(dir, name);
    writeFileSync(path, encodePng({ width, height, data: new Uint8Array(width * height * 4).fill(180) }));
    return path;
  }

  it.runIf(onWin32)('copies on Windows exactly when no policy source is present (the registry is asked for real)', () => {
    const source = writePng('win-wide.png', 2400, 1600);
    const updated = updatedInputOf(runRead({ file_path: source }, { OMC_IMAGE_DOWNSCALE: '1' }));
    expect(updated === undefined).toBe(copyOff);
  });

  it.skipIf(!shortTmpName || copyOff)('copies a source given by the short name of its directory, when that short name exists', () => {
    const source = writePng('short-name.png', 2400, 1600);
    expect(realpathSync.native(source)).not.toBe(source);
    const updated = updatedInputOf(runRead({ file_path: source }, { OMC_IMAGE_DOWNSCALE: '1' }));
    expect(String(updated?.file_path)).toMatch(/[\\/]state[\\/]images[\\/][0-9a-f]{12}\.png$/);
    expect(decodePng(readFileSync(String(updated?.file_path)))?.width).toBe(768);
  });

  it.skipIf(copyOff)('points a full Read of a PNG wider than the bound at a copy whose longer side is the bound', () => {
    const source = writePng('wide.png', 2400, 1600);
    const updated = updatedInputOf(runRead({ file_path: source }, { OMC_IMAGE_DOWNSCALE: '1' }));
    expect(updated?.file_path).toEqual(expect.stringMatching(/[\\/]state[\\/]images[\\/][0-9a-f]{12}\.png$/));
    const copy = decodePng(readFileSync(String(updated?.file_path)));
    expect(copy?.width).toBe(768);
    expect(copy?.height).toBe(512);
  });

  it.skipIf(copyOff)('honours OMC_IMAGE_MAX_PX', () => {
    const source = writePng('wide-512.png', 2400, 1600);
    const updated = updatedInputOf(runRead({ file_path: source }, { OMC_IMAGE_DOWNSCALE: '1', OMC_IMAGE_MAX_PX: '512' }));
    expect(decodePng(readFileSync(String(updated?.file_path)))?.width).toBe(512);
  });

  it.skipIf(copyOff)('adds a note with the sizes before and after and the path of the original', () => {
    const source = writePng('wide-note.png', 2400, 1600);
    const output = runRead({ file_path: source }, { OMC_IMAGE_DOWNSCALE: '1' });
    const context = (output.hookSpecificOutput as { additionalContext?: string } | undefined)?.additionalContext ?? '';
    expect(context).toContain('[OMC IMAGE DOWNSCALE]');
    expect(context).toContain(source);
    expect(context).toContain('2400x1600');
    expect(context).toContain('768x512');
  });

  it.skipIf(copyOff).each<[string, (root: string) => string]>([
    ['managed-settings.json', (root) => join(root, 'managed-settings.json')],
    ['a managed-settings.d drop-in', (root) => join(root, 'managed-settings.d', '10-team.json')],
    ['remote-settings.json of the config directory', (root) => join(root, '.claude', 'remote-settings.json')],
    ['a hybrid-settings state file', (root) => join(root, '.claude', 'state', 'hybrid-settings.json')],
    ['a suffixed hybrid-settings state file', (root) => join(root, '.claude', 'state', 'hybrid-settings-staging.json')],
  ])('gives the Read to the host unchanged when %s exists, whatever it holds', (_label, pathOf) => {
    const source = writePng('policy-wide.png', 2400, 1600);
    const policy = pathOf(home);
    mkdirSync(dirname(policy), { recursive: true });
    writeFileSync(policy, '{}');
    expect(updatedInputOf(runRead({ file_path: source }, { OMC_IMAGE_DOWNSCALE: '1' }))).toBeUndefined();
  });

  it.skipIf(copyOff)('keeps the downscale when no policy source exists', () => {
    const source = writePng('no-policy.png', 2400, 1600);
    expect(String(updatedInputOf(runRead({ file_path: source }, { OMC_IMAGE_DOWNSCALE: '1' }))?.file_path)).toMatch(/[\\/]images[\\/][0-9a-f]{12}\.png$/);
  });

  it.skipIf(copyOff)('reads the policy sources of CLAUDE_CONFIG_DIR, not those of HOME/.claude', () => {
    const source = writePng('config-dir.png', 2400, 1600);
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'remote-settings.json'), '{}');
    const configDir = join(home, 'config');
    const env = { OMC_IMAGE_DOWNSCALE: '1', CLAUDE_CONFIG_DIR: configDir };
    expect(String(updatedInputOf(runRead({ file_path: source }, env))?.file_path)).toMatch(/[\\/]images[\\/][0-9a-f]{12}\.png$/);
    mkdirSync(join(configDir, 'state'), { recursive: true });
    writeFileSync(join(configDir, 'state', 'hybrid-settings.json'), '{}');
    expect(updatedInputOf(runRead({ file_path: source }, env))).toBeUndefined();
  });

  it.skipIf(onWin32)('leaves a PNG within the bound alone', () => {
    const source = writePng('small.png', 600, 400);
    expect(updatedInputOf(runRead({ file_path: source }, { OMC_IMAGE_DOWNSCALE: '1' }))).toBeUndefined();
  });

  it.skipIf(onWin32)('leaves a JPEG alone', () => {
    const source = join(dir, 'photo.jpg');
    writeFileSync(source, Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2000, 7)]));
    expect(updatedInputOf(runRead({ file_path: source }, { OMC_IMAGE_DOWNSCALE: '1' }))).toBeUndefined();
  });

  it.skipIf(onWin32)('does nothing without the switch and for a targeted read', () => {
    const source = writePng('wide-off.png', 2400, 1600);
    expect(updatedInputOf(runRead({ file_path: source }))).toBeUndefined();
    expect(updatedInputOf(runRead({ file_path: source, limit: 20 }, { OMC_IMAGE_DOWNSCALE: '1' }))).toBeUndefined();
  });

  it.skipIf(onWin32)('leaves the read alone when a settings file has a Read deny rule', () => {
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { deny: ['Read(./secret/**)'] } }));
    const source = writePng('wide-deny.png', 2400, 1600);
    expect(updatedInputOf(runRead({ file_path: source }, { OMC_IMAGE_DOWNSCALE: '1' }))).toBeUndefined();
  });

  it.skipIf(onWin32)('leaves a private path of OMC_JEV_COMPACT_PRIVATE_PATHS alone', () => {
    mkdirSync(join(dir, 'private'), { recursive: true });
    const source = writePng('private/wide.png', 2400, 1600);
    const env = { OMC_IMAGE_DOWNSCALE: '1', OMC_JEV_COMPACT_PRIVATE_PATHS: join(dir, 'private') };
    expect(updatedInputOf(runRead({ file_path: source }, env))).toBeUndefined();
  });

  it.skipIf(onWin32)('leaves the read alone when a settings file has an ask rule', () => {
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'settings.json'), JSON.stringify({ permissions: { ask: ['Read(./ask/**)'] } }));
    const source = writePng('wide-ask.png', 2400, 1600);
    expect(updatedInputOf(runRead({ file_path: source }, { OMC_IMAGE_DOWNSCALE: '1' }))).toBeUndefined();
  });

  it.skipIf(copyOff)('leaves every read alone when the user settings file of CLAUDE_CONFIG_DIR has a Read deny rule', () => {
    const source = writePng('wide-user.png', 2400, 1600);
    expect(updatedInputOf(runRead({ file_path: source }, { OMC_IMAGE_DOWNSCALE: '1' }))).toBeDefined();
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude', 'settings.json'), JSON.stringify({ permissions: { deny: ['Read(./secret/**)'] } }));
    expect(updatedInputOf(runRead({ file_path: source }, { OMC_IMAGE_DOWNSCALE: '1' }))).toBeUndefined();
  });

  it.skipIf(onWin32)('leaves the read alone when a settings file is not valid JSON', () => {
    mkdirSync(join(dir, '.claude'), { recursive: true });
    writeFileSync(join(dir, '.claude', 'settings.local.json'), '{ "permissions": ');
    const source = writePng('wide-json.png', 2400, 1600);
    const output = runRead({ file_path: source }, { OMC_IMAGE_DOWNSCALE: '1' });
    expect(updatedInputOf(output)).toBeUndefined();
    expect((output.hookSpecificOutput as { permissionDecision?: string } | undefined)?.permissionDecision).not.toBe('deny');
  });

  it.skipIf(copyOff)('reads the rules of the project directory when the working directory is a subdirectory of it', () => {
    const repo = join(dir, 'repo');
    mkdirSync(join(repo, '.claude'), { recursive: true });
    mkdirSync(join(repo, 'sub'), { recursive: true });
    writeFileSync(join(repo, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { deny: ['Read(./secret/**)'] } }));
    const source = writePng('repo/wide.png', 2400, 1600);
    const env = { OMC_IMAGE_DOWNSCALE: '1', CLAUDE_PROJECT_DIR: repo, OMC_STATE_DIR: join(repo, 'state') };
    const cwd = join(repo, 'sub');
    expect(updatedInputOf(runRead({ file_path: source }, env, { cwd }))).toBeUndefined();
    rmSync(join(repo, '.claude'), { recursive: true, force: true });
    expect(updatedInputOf(runRead({ file_path: source }, env, { cwd }))).toBeDefined();
  });

  function wideAt(path: string): string {
    writeFileSync(path, encodePng({ width: 2400, height: 1600, data: new Uint8Array(2400 * 1600 * 4).fill(180) }));
    return path;
  }

  it.skipIf(copyOff)('leaves the read alone outside a git repository, where the state directory lies in the home directory', () => {
    const plain = mkdtempSync(join(tmpdir(), 'omc-image-plain-'));
    try {
      const source = wideAt(join(plain, 'wide.png'));
      expect(updatedInputOf(runRead({ file_path: source }, { OMC_IMAGE_DOWNSCALE: '1' }, { cwd: plain }))).toBeUndefined();
      expect(updatedInputOf(runRead({ file_path: source }, { OMC_IMAGE_DOWNSCALE: '1', OMC_STATE_DIR: join(plain, 'state') }, { cwd: plain }))).toBeDefined();
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it.skipIf(copyOff)('leaves the read alone in a session started in a subdirectory of a repository, where the state directory lies at its top level', () => {
    const sub = join(dir, 'sub');
    mkdirSync(sub);
    const source = wideAt(join(sub, 'wide.png'));
    expect(updatedInputOf(runRead({ file_path: source }, { OMC_IMAGE_DOWNSCALE: '1' }, { cwd: sub }))).toBeUndefined();
    expect(updatedInputOf(runRead({ file_path: source }, { OMC_IMAGE_DOWNSCALE: '1', OMC_STATE_DIR: join(sub, 'state') }, { cwd: sub }))).toBeDefined();
  });

  it.skipIf(copyOff)('reads the Read deny rule of the main checkout in a linked worktree, and substitutes once the rule is removed', () => {
    const main = join(dir, 'main');
    const wt = join(dir, 'wt');
    mkdirSync(main);
    execFileSync('git', ['init', '-q', main]);
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: main });
    execFileSync('git', ['worktree', 'add', '-q', '--detach', wt], { cwd: main });
    mkdirSync(join(main, '.claude'), { recursive: true });
    writeFileSync(join(main, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { deny: ['Read(./secret/**)'] } }));
    const source = wideAt(join(wt, 'wide.png'));
    const env = { OMC_IMAGE_DOWNSCALE: '1', OMC_STATE_DIR: join(wt, 'state') };
    expect(updatedInputOf(runRead({ file_path: source }, env, { cwd: wt }))).toBeUndefined();
    rmSync(join(main, '.claude'), { recursive: true, force: true });
    expect(updatedInputOf(runRead({ file_path: source }, env, { cwd: wt }))).toBeDefined();
  });

  it.skipIf(onWin32)('reads the file that passed the check when the path goes through a link outside the project', () => {
    const project = join(dir, 'project');
    const outside = join(dir, 'outside');
    mkdirSync(project);
    mkdirSync(outside);
    wideAt(join(dir, 'x.png'));
    symlinkSync(outside, join(project, 'link'));
    const env = { OMC_IMAGE_DOWNSCALE: '1', CLAUDE_PROJECT_DIR: project, OMC_STATE_DIR: join(project, 'state') };
    expect(updatedInputOf(runRead({ file_path: `${project}/link/../x.png` }, env, { cwd: project }))).toBeUndefined();
  });

  it.skipIf(copyOff)('leaves a file outside the project directory alone, and a link inside it to a file outside', () => {
    const project = join(dir, 'project');
    mkdirSync(project, { recursive: true });
    const env = { OMC_IMAGE_DOWNSCALE: '1', CLAUDE_PROJECT_DIR: project, OMC_STATE_DIR: join(project, 'state') };
    const inside = writePng('project/inside.png', 2400, 1600);
    expect(updatedInputOf(runRead({ file_path: inside }, env))).toBeDefined();
    const outside = writePng('outside.png', 2400, 1600);
    expect(updatedInputOf(runRead({ file_path: outside }, env))).toBeUndefined();
    symlinkSync(outside, join(project, 'link.png'));
    expect(updatedInputOf(runRead({ file_path: join(project, 'link.png') }, env))).toBeUndefined();
  });

  it.skipIf(copyOff)('leaves the read alone when OMC_STATE_DIR is outside the project directory', () => {
    const project = join(dir, 'project');
    mkdirSync(project, { recursive: true });
    const source = writePng('project/inside.png', 2400, 1600);
    const env = { OMC_IMAGE_DOWNSCALE: '1', CLAUDE_PROJECT_DIR: project };
    expect(updatedInputOf(runRead({ file_path: source }, { ...env, OMC_STATE_DIR: join(dir, 'outside-state') }))).toBeUndefined();
    expect(updatedInputOf(runRead({ file_path: source }, { ...env, OMC_STATE_DIR: join(project, 'state') }))).toBeDefined();
  });

  it.skipIf(onWin32)('leaves a link to a private path alone', () => {
    mkdirSync(join(dir, 'private'), { recursive: true });
    const source = writePng('private/wide.png', 2400, 1600);
    symlinkSync(source, join(dir, 'alias.png'));
    const env = { OMC_IMAGE_DOWNSCALE: '1', OMC_JEV_COMPACT_PRIVATE_PATHS: realpathSync(join(dir, 'private')) };
    expect(updatedInputOf(runRead({ file_path: join(dir, 'alias.png') }, env))).toBeUndefined();
  });

  it.skipIf(onWin32 || copyOff)('leaves a file alone when its private entry is a link to the directory the file is read from', () => {
    mkdirSync(join(dir, 'private'), { recursive: true });
    const source = writePng('private/wide.png', 2400, 1600);
    symlinkSync(join(dir, 'private'), join(dir, 'link'));
    expect(updatedInputOf(runRead({ file_path: source }, { OMC_IMAGE_DOWNSCALE: '1' }))).toBeDefined();
    expect(updatedInputOf(runRead({ file_path: source }, { OMC_IMAGE_DOWNSCALE: '1', OMC_JEV_COMPACT_PRIVATE_PATHS: join(dir, 'link') }))).toBeUndefined();
  });

  it.skipIf(copyOff)('leaves a file alone when its private entry is the 150th of the list, past the first 100 entries', () => {
    mkdirSync(join(dir, 'private'), { recursive: true });
    const source = writePng('private/wide.png', 2400, 1600);
    const unused = Array.from({ length: 149 }, (_, index) => join(dir, 'unused', String(index)));
    expect(updatedInputOf(runRead({ file_path: source }, { OMC_IMAGE_DOWNSCALE: '1', OMC_JEV_COMPACT_PRIVATE_PATHS: unused.join(',') }))).toBeDefined();
    const listed = [...unused, join(dir, 'private')].join(',');
    expect(updatedInputOf(runRead({ file_path: source }, { OMC_IMAGE_DOWNSCALE: '1', OMC_JEV_COMPACT_PRIVATE_PATHS: listed }))).toBeUndefined();
  });

  it.skipIf(!shortTmpName || copyOff)('leaves a file alone when its private entry has the short name of its directory and the file is read by the long name', () => {
    mkdirSync(join(dir, 'private'), { recursive: true });
    const source = realpathSync.native(writePng('private/wide.png', 2400, 1600));
    expect(updatedInputOf(runRead({ file_path: source }, { OMC_IMAGE_DOWNSCALE: '1' }))).toBeDefined();
    expect(updatedInputOf(runRead({ file_path: source }, { OMC_IMAGE_DOWNSCALE: '1', OMC_JEV_COMPACT_PRIVATE_PATHS: join(dir, 'private') }))).toBeUndefined();
  });

  it.skipIf(copyOff)('leaves the read alone in auto permission mode, as the Bash rewrite does', () => {
    const source = writePng('wide-auto.png', 2400, 1600);
    const env = { OMC_IMAGE_DOWNSCALE: '1' };
    expect(updatedInputOf(runRead({ file_path: source }, env))).toBeDefined();
    expect(updatedInputOf(runRead({ file_path: source }, env, { permissionMode: 'auto' }))).toBeUndefined();
  });
});

describe('png-resize codec', () => {
  it('computes the CRC-32 of the standard check string', () => {
    expect(crc32(Buffer.from('123456789', 'latin1'))).toBe(0xcbf43926);
  });

  it('round-trips RGBA pixels through encodePng and decodePng', () => {
    const image = { width: 3, height: 2, data: Uint8Array.from({ length: 24 }, (_, i) => (i * 37) % 256) };
    const png = encodePng(image);
    expect(pngSize(png)).toEqual({ width: 3, height: 2 });
    expect(decodePng(png)).toEqual(image);
  });

  it('reads the size of a PNG from its header and nothing else', () => {
    expect(pngSize(Buffer.from('GIF89a'))).toBeNull();
    expect(pngSize(encodePng(solid(7, 5, [1, 2, 3, 255])))).toEqual({ width: 7, height: 5 });
  });

  it('returns null for bytes that are not a supported PNG', () => {
    expect(decodePng(Buffer.from('not a png at all, just text'))).toBeNull();
    const png = Buffer.from(encodePng(solid(2, 2, [0, 0, 0, 255])));
    png[24] = 16; // a bit depth of 16 is not read
    expect(decodePng(png)).toBeNull();
  });

  it('shrinks the longer side to the bound and keeps the aspect ratio', () => {
    const small = resizeRgba(solid(2400, 1600, [200, 100, 50, 255]), 768);
    expect(small.width).toBe(768);
    expect(small.height).toBe(512);
    const tall = resizeRgba(solid(300, 900, [0, 0, 0, 255]), 300);
    expect(tall.height).toBe(300);
    expect(tall.width).toBe(100);
  });

  it('averages the pixels a downscaled pixel covers', () => {
    const data = new Uint8Array(4 * 4 * 4);
    for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) data.set(x < 2 ? [0, 0, 0, 255] : [255, 255, 255, 255], (y * 4 + x) * 4);
    const half = resizeRgba({ width: 4, height: 4, data }, 2);
    expect([...half.data.slice(0, 4)]).toEqual([0, 0, 0, 255]);
    expect([...half.data.slice(4, 8)]).toEqual([255, 255, 255, 255]);
  });

  it('averages a block of 0, 100, 200 and 100 to 100', () => {
    const data = Uint8Array.from([0, 0, 0, 255, 100, 100, 100, 255, 200, 200, 200, 255, 100, 100, 100, 255]);
    expect([...resizeRgba({ width: 4, height: 1, data }, 1).data]).toEqual([100, 100, 100, 255]);
  });

  it('averages the blocks of a scale that is not a whole number of pixels', () => {
    // Five pixels into two: the first output pixel covers source pixels 0 and 1, the second covers 2, 3 and 4.
    const data = Uint8Array.from([0, 0, 0, 255, 30, 30, 30, 255, 60, 60, 60, 255, 90, 90, 90, 255, 120, 120, 120, 255]);
    expect([...resizeRgba({ width: 5, height: 1, data }, 2).data]).toEqual([15, 15, 15, 255, 90, 90, 90, 255]);
  });

  it('weights the colour of a downscaled pixel by alpha, so a transparent pixel adds no colour', () => {
    expect([...resizeRgba({ width: 2, height: 1, data: Uint8Array.from([255, 0, 0, 0, 0, 0, 255, 255]) }, 1).data]).toEqual([0, 0, 255, 128]);
    expect([...resizeRgba({ width: 2, height: 1, data: Uint8Array.from([9, 9, 9, 0, 9, 9, 9, 0]) }, 1).data]).toEqual([0, 0, 0, 0]);
  });

  it('leaves an image within the bound as it is', () => {
    const image = solid(600, 400, [9, 9, 9, 255]);
    expect(resizeRgba(image, 768)).toBe(image);
  });

  it('writes a PNG whose IDAT inflates to the scanlines it was given', () => {
    const png = encodePng(solid(2, 1, [5, 6, 7, 8]));
    let at = 8;
    let idat: Buffer | undefined;
    while (at < png.length) {
      const length = png.readUInt32BE(at);
      if (png.toString('latin1', at + 4, at + 8) === 'IDAT') idat = png.subarray(at + 8, at + 8 + length);
      at += 12 + length;
    }
    expect([...inflateSync(idat as Buffer)]).toEqual([0, 5, 6, 7, 8, 5, 6, 7, 8]);
  });

  it('refuses an IDAT that inflates past the scanlines its header declares', () => {
    // A 2x2 RGB image needs 2 * (2 * 3 + 1) = 14 bytes; the stream holds a megabyte.
    expect(decodePng(pngFrom(2, 2, 2, Buffer.alloc(1_000_000)))).toBeNull();
  });

  it('refuses a PNG with a tRNS chunk', () => {
    const trns = chunk('tRNS', Buffer.from([0, 1, 0, 2, 0, 3]));
    expect(decodePng(pngFrom(2, 2, 2, Buffer.alloc(2 * (2 * 3 + 1)), [trns]))).toBeNull();
  });

  it('decodes hand-built gray pixels with the filters None, Sub, Up, Paeth and Average', () => {
    // Pixel rows [10,20,30,40] [15,25,35,45] [16,26,36,46] [40,42,50,52] [20,33,45,55], filtered by hand:
    // row 1 Sub (1), row 2 Up (2), row 3 Paeth (4), row 4 Average (3); the first byte of each row is the filter type.
    const raw = Buffer.from([
      0, 10, 20, 30, 40,
      1, 15, 10, 10, 10,
      2, 1, 1, 1, 1,
      4, 24, 2, 8, 2,
      3, 0, 2, 4, 7,
    ]);
    const rows = [[10, 20, 30, 40], [15, 25, 35, 45], [16, 26, 36, 46], [40, 42, 50, 52], [20, 33, 45, 55]];
    const expected = Uint8Array.from(rows.flat().flatMap((g) => [g, g, g, 255]));
    expect(decodePng(pngFrom(4, 5, 0, raw))).toEqual({ width: 4, height: 5, data: expected });
  });

  it('takes the up-left pixel when the Paeth predictor picks it, past the first column', () => {
    // Row 0 [10 12]; row 1 [8 13]. At x = 1 the predictor is a = 8, b = 12, c = 10: p = 10, pa = 2, pb = 2, pc = 0, so c = 10 and the filter byte is 13 - 10 = 3.
    // At x = 0 the predictor is b = 10 (a and c are 0), so the filter byte is 8 - 10 = 254.
    const raw = Buffer.from([0, 10, 12, 4, 254, 3]);
    expect(decodePng(pngFrom(2, 2, 0, raw))).toEqual({ width: 2, height: 2, data: Uint8Array.from([10, 10, 10, 255, 12, 12, 12, 255, 8, 8, 8, 255, 13, 13, 13, 255]) });
  });

  it('decodes a hand-built gray image with alpha (colour type 4)', () => {
    // Two pixels, grey 50 with alpha 255 and grey 60 with alpha 128, filter None.
    const raw = Buffer.from([0, 50, 255, 60, 128]);
    expect(decodePng(pngFrom(2, 1, 4, raw))).toEqual({ width: 2, height: 1, data: Uint8Array.from([50, 50, 50, 255, 60, 60, 60, 128]) });
  });

  it('decodes hand-built RGB pixels with the filters Sub, Up, Average and Paeth', () => {
    // Rows: [10,20,30 | 40,50,60], [12,22,32 | 42,52,62], [20,30,40 | 50,60,70], [100,110,120 | 130,140,150].
    const raw = Buffer.from([
      1, 10, 20, 30, 30, 30, 30,
      2, 2, 2, 2, 2, 2, 2,
      3, 14, 19, 24, 19, 19, 19,
      4, 80, 80, 80, 30, 30, 30,
    ]);
    const expected = Uint8Array.from([
      10, 20, 30, 255, 40, 50, 60, 255,
      12, 22, 32, 255, 42, 52, 62, 255,
      20, 30, 40, 255, 50, 60, 70, 255,
      100, 110, 120, 255, 130, 140, 150, 255,
    ]);
    expect(decodePng(pngFrom(2, 4, 2, raw))).toEqual({ width: 2, height: 4, data: expected });
  });

  it('decodes a hand-built palette image with the filters Sub, Up, Average and Paeth', () => {
    // Indices [0,1] [2,3] [1,2] [3,3] into the palette red, green, blue, grey.
    const palette = chunk('PLTE', Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 9, 9, 9]));
    const raw = Buffer.from([
      1, 0, 1,
      2, 2, 2,
      3, 0, 0,
      4, 2, 0,
    ]);
    const expected = Uint8Array.from([
      255, 0, 0, 255, 0, 255, 0, 255,
      0, 0, 255, 255, 9, 9, 9, 255,
      0, 255, 0, 255, 0, 0, 255, 255,
      9, 9, 9, 255, 9, 9, 9, 255,
    ]);
    expect(decodePng(pngFrom(2, 4, 3, raw, [palette]))).toEqual({ width: 2, height: 4, data: expected });
  });

  it('shrinks a PNG wider than the bound through downscaledReadInput and reuses the copy of a second Read', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-png-resize-'));
    try {
      const source = join(dir, 'wide.png');
      writeFileSync(source, encodePng(solid(1000, 600, [30, 60, 90, 255])));
      const stateDir = join(dir, 'state');
      const input = { toolName: 'Read', toolInput: { file_path: source }, cwd: dir, stateDir, env: { OMC_IMAGE_DOWNSCALE: '1' } };
      const first = downscaledReadInput(input);
      expect(first?.from).toEqual({ width: 1000, height: 600 });
      expect(first?.to).toEqual({ width: 768, height: 461 });
      expect(first?.original).toBe(source);
      const second = downscaledReadInput(input);
      expect(second?.toolInput.file_path).toBe(first?.toolInput.file_path);
      // A reused copy gets a fresh mtime; a copy of another image written next runs the cleanup of old copies and must keep it.
      const copy = String(first?.toolInput.file_path);
      const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
      utimesSync(copy, eightDaysAgo, eightDaysAgo);
      expect(downscaledReadInput(input)?.toolInput.file_path).toBe(copy);
      expect(statSync(copy).mtimeMs).toBeGreaterThan(Date.now() - 60_000);
      const other = join(dir, 'other.png');
      writeFileSync(other, encodePng(solid(1000, 600, [200, 10, 10, 255])));
      expect(downscaledReadInput({ ...input, toolInput: { file_path: other } })).not.toBeNull();
      expect(existsSync(copy)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('downscaledReadInput on files that are not read', () => {
  let dir: string;
  let stateDir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-png-files-'));
    stateDir = join(dir, 'state');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function downscale(filePath: string) {
    return downscaledReadInput({ toolName: 'Read', toolInput: { file_path: filePath }, cwd: dir, stateDir, env: { OMC_IMAGE_DOWNSCALE: '1' } });
  }

  it('never opens a directory or a FIFO', () => {
    expect(downscale(dir)).toBeNull();
    if (process.platform === 'win32') return;
    const fifo = join(dir, 'pipe.png');
    execFileSync('mkfifo', [fifo]);
    expect(downscale(fifo)).toBeNull();
  });

  it('does not read a valid PNG above the size bound, its padding after IEND included', () => {
    const big = join(dir, 'big.png');
    writeFileSync(big, encodePng(solid(1000, 600, [30, 60, 90, 255])));
    truncateSync(big, 64 * 1024 * 1024 + 1);
    expect(downscale(big)).toBeNull();
  });

  it('reads a valid PNG of exactly the size bound', () => {
    const edge = join(dir, 'edge.png');
    writeFileSync(edge, encodePng(solid(1000, 600, [30, 60, 90, 255])));
    truncateSync(edge, 64 * 1024 * 1024);
    expect(downscale(edge)?.to).toEqual({ width: 768, height: 461 });
  });

  it('removes its own temporary files older than seven days and leaves other files', () => {
    const images = join(stateDir, 'images');
    mkdirSync(images, { recursive: true });
    const eightDaysAgo = (Date.now() - 8 * 24 * 60 * 60 * 1000) / 1000;
    const temp = join(images, 'aaaaaaaaaaaa.png.bbbbbbbbbbbb.tmp');
    const other = join(images, 'aaaaaaaaaaaa.tmp');
    writeFileSync(temp, 'partial copy');
    writeFileSync(other, 'not a copy of this module');
    utimesSync(temp, eightDaysAgo, eightDaysAgo);
    utimesSync(other, eightDaysAgo, eightDaysAgo);
    const source = join(dir, 'wide.png');
    writeFileSync(source, encodePng(solid(1000, 600, [30, 60, 90, 255])));
    expect(downscale(source)).not.toBeNull();
    expect(existsSync(temp)).toBe(false);
    expect(existsSync(other)).toBe(true);
  });

  it('writes no copy into a copies directory that is a link', () => {
    if (process.platform === 'win32') return;
    const source = join(dir, 'wide.png');
    writeFileSync(source, encodePng(solid(1000, 600, [30, 60, 90, 255])));
    const decoy = join(dir, 'decoy');
    mkdirSync(decoy);
    mkdirSync(stateDir, { recursive: true });
    symlinkSync(decoy, join(stateDir, 'images'));
    expect(downscale(source)).toBeNull();
    expect(readdirSync(decoy)).toEqual([]);
  });

  it('replaces a link at the copy path with a regular copy and leaves the link target alone', () => {
    if (process.platform === 'win32') return;
    const source = join(dir, 'wide.png');
    writeFileSync(source, encodePng(solid(1000, 600, [30, 60, 90, 255])));
    const sha12 = createHash('sha256').update('768\n').update(readFileSync(source)).digest('hex').slice(0, 12);
    mkdirSync(join(stateDir, 'images'), { recursive: true });
    const decoy = join(dir, 'decoy.txt');
    writeFileSync(decoy, 'decoy');
    const target = join(stateDir, 'images', `${sha12}.png`);
    symlinkSync(decoy, target);
    const result = downscale(source);
    expect(result?.toolInput.file_path).toBe(target);
    expect(lstatSync(target).isFile()).toBe(true);
    expect(readFileSync(decoy, 'utf-8')).toBe('decoy');
    expect(decodePng(readFileSync(target))?.width).toBe(768);
  });

  it('removes copies older than seven days when it writes a new one', () => {
    const images = join(stateDir, 'images');
    mkdirSync(images, { recursive: true });
    const eightDaysAgo = (Date.now() - 8 * 24 * 60 * 60 * 1000) / 1000;
    const old = join(images, 'aaaaaaaaaaaa.png');
    const oldSource = join(images, 'aaaaaaaaaaaa.png.bbbbbbbbbbbb.source');
    const other = join(images, 'notes.txt');
    writeFileSync(old, 'old copy');
    writeFileSync(oldSource, 'old source');
    writeFileSync(other, 'not a copy');
    utimesSync(old, eightDaysAgo, eightDaysAgo);
    utimesSync(oldSource, eightDaysAgo, eightDaysAgo);
    utimesSync(other, eightDaysAgo, eightDaysAgo);
    const recent = join(images, 'bbbbbbbbbbbb.png');
    writeFileSync(recent, 'recent copy');
    const source = join(dir, 'wide.png');
    writeFileSync(source, encodePng(solid(1000, 600, [30, 60, 90, 255])));
    expect(downscale(source)).not.toBeNull();
    expect(existsSync(old)).toBe(false);
    expect(existsSync(oldSource)).toBe(false);
    expect(existsSync(recent)).toBe(true);
    expect(existsSync(other)).toBe(true);
  });

  it('leaves a PNG with a tRNS chunk alone', () => {
    const source = join(dir, 'wide-trns.png');
    writeFileSync(source, pngFrom(800, 2, 2, Buffer.alloc(2 * (800 * 3 + 1)), [chunk('tRNS', Buffer.from([0, 1, 0, 2, 0, 3]))]));
    expect(downscale(source)).toBeNull();
  });
});

describe('isDownscaleCandidate (the header test that runs before the organization policy check)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-png-candidate-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const candidate = (file_path: string, extra: Record<string, unknown> = {}, env: Record<string, string | undefined> = { OMC_IMAGE_DOWNSCALE: '1' }) =>
    isDownscaleCandidate({ toolName: 'Read', toolInput: { file_path, ...extra }, cwd: dir, env });

  it('is true for a PNG whose longer side is above the bound', () => {
    const wide = join(dir, 'wide.png');
    writeFileSync(wide, encodePng(solid(2400, 1600, [30, 60, 90, 255])));
    expect(candidate(wide)).toBe(true);
  });

  it('is false for a JPEG, for a PNG at or within the bound, for a targeted read, and with the switch off', () => {
    const jpeg = join(dir, 'photo.jpg');
    writeFileSync(jpeg, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0xff, 0xd9]));
    expect(candidate(jpeg)).toBe(false);
    const small = join(dir, 'small.png');
    writeFileSync(small, encodePng(solid(600, 400, [30, 60, 90, 255])));
    expect(candidate(small)).toBe(false);
    const atBound = join(dir, 'at-bound.png');
    writeFileSync(atBound, encodePng(solid(768, 100, [30, 60, 90, 255])));
    expect(candidate(atBound)).toBe(false);
    const wide = join(dir, 'wide-offset.png');
    writeFileSync(wide, encodePng(solid(2400, 1600, [30, 60, 90, 255])));
    expect(candidate(wide, { offset: 1 })).toBe(false);
    expect(candidate(wide, {}, {})).toBe(false);
  });
});
