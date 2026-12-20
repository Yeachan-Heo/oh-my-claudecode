import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { processPermissionRequest, type PermissionRequestInput } from '../../src/hooks/permission-handler/index.js';
import {
  addReference,
  isInsideReferenceClone,
  loadReferences,
  referenceCacheDir,
  referenceContextBlock,
  referenceMentionNotes,
  referenceSpecFromTarget,
  removeReference,
  repositoryUrl,
  startReferenceSyncInBackground,
  syncReferences,
} from '../../scripts/lib/references.mjs';

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawn: vi.fn(actual.spawn), spawnSync: vi.fn(actual.spawnSync) };
});

const keywordDetector = fileURLToPath(new URL('../../scripts/keyword-detector.mjs', import.meta.url));
const sessionStart = fileURLToPath(new URL('../../scripts/session-start.mjs', import.meta.url));
const referencesSync = fileURLToPath(new URL('../../scripts/references-sync.mjs', import.meta.url));
const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
};

let root: string;
let project: string;

function writeProject(references: Record<string, unknown>): void {
  writeFileSync(join(project, '.omc', 'references.json'), JSON.stringify({ references }));
}

// The user file lives in the OMC config directory under CLAUDE_CONFIG_DIR, which beforeEach points at root/claude.
function writeUser(references: Record<string, unknown>): void {
  mkdirSync(join(root, 'claude', '.omc'), { recursive: true });
  writeFileSync(join(root, 'claude', '.omc', 'references.json'), JSON.stringify({ references }));
}

// The clone calls the module made, as [command, args, options] tuples.
function cloneCalls(): unknown[][] {
  return vi.mocked(spawnSync).mock.calls.filter(([, args]) => Array.isArray(args) && args.includes('clone'));
}

// A bare repository with one commit on main, served through file://.
function makeRemote(): string {
  const work = join(root, 'work');
  const bare = join(root, 'r.git');
  mkdirSync(work);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: work, env: GIT_ENV });
  writeFileSync(join(work, 'README'), 'hi\n');
  execFileSync('git', ['add', 'README'], { cwd: work, env: GIT_ENV });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: work, env: GIT_ENV });
  execFileSync('git', ['clone', '-q', '--bare', work, bare], { cwd: root, env: GIT_ENV });
  return `file://${bare}`;
}

let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-references-'));
  project = join(root, 'project');
  mkdirSync(join(project, '.omc'), { recursive: true });
  mkdirSync(join(project, 'd'));
  savedEnv = { CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR, OMC_REFERENCES: process.env.OMC_REFERENCES };
  process.env.CLAUDE_CONFIG_DIR = join(root, 'claude');
  process.env.OMC_REFERENCES = '1';
  vi.mocked(spawnSync).mockClear();
});

// Restores what each test found, so no other test file in the same worker sees a changed or removed variable.
afterEach(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(root, { recursive: true, force: true });
});

describe('project references: session block and @alias mentions', () => {
  it('lists only described references, with the absolute path and the description', () => {
    writeProject({
      docs: { path: '../d', description: 'api docs' },
      bare: { path: '../d' },
    });
    const block = referenceContextBlock(project);
    expect(block).toContain('[OMC REFERENCES]');
    expect(block).toContain(`@docs: ${join(project, 'd')}`);
    expect(block).toContain('api docs');
    expect(block).not.toContain('@bare');
  });

  it('keeps the block within 800 bytes with twenty references', () => {
    const entries: Record<string, unknown> = {};
    for (let i = 0; i < 20; i += 1) {
      entries[`ref${i}`] = { path: '../d', description: `description ${i} `.repeat(12) };
    }
    writeProject(entries);
    const block = referenceContextBlock(project);
    expect(block.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(block, 'utf8')).toBeLessThanOrEqual(800);
  });

  it('is empty when the switch is off', () => {
    writeProject({ docs: { path: '../d', description: 'api docs' } });
    delete process.env.OMC_REFERENCES;
    expect(referenceContextBlock(project)).toBe('');
    expect(referenceMentionNotes('@docs/a.ts', project)).toBe('');
  });

  it('adds the @alias = path line for a mention in the prompt', () => {
    writeProject({ docs: { path: '../d', description: 'api docs' }, hid: { path: '../d', hidden: true } });
    expect(referenceMentionNotes('porównaj z @docs/a.ts', project)).toContain(`@docs = ${join(project, 'd')}`);
    expect(referenceMentionNotes('see @hid', project)).toBe('');
  });

  it('reaches the SessionStart output when the switch is on', () => {
    // SessionStart builds the workspace advisories only inside a git repository.
    execFileSync('git', ['init', '-q'], { cwd: project, stdio: 'ignore' });
    writeProject({ docs: { path: '../d', description: 'api docs' } });
    const result = spawnSync(process.execPath, [sessionStart], {
      cwd: project,
      encoding: 'utf8',
      timeout: 30000,
      input: JSON.stringify({ hook_event_name: 'SessionStart', source: 'startup', session_id: 'refs', cwd: project }),
      env: {
        ...process.env,
        HOME: root,
        USERPROFILE: root,
        CLAUDE_CONFIG_DIR: join(root, 'claude'),
        OMC_HOOK_BACKGROUND_CHILD: '1',
      },
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    const output = JSON.parse(result.stdout.trim());
    expect(output.hookSpecificOutput.additionalContext).toContain('[OMC REFERENCES]');
  });

  it('reaches the keyword detector output for a mention', () => {
    writeProject({ docs: { path: '../d', description: 'api docs' } });
    const result = spawnSync(process.execPath, [keywordDetector], {
      cwd: project,
      encoding: 'utf8',
      timeout: 30000,
      input: JSON.stringify({ prompt: 'porównaj z @docs/a.ts', cwd: project, session_id: 'refs' }),
      env: { ...process.env, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: join(root, 'claude') },
    });
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout.trim()).hookSpecificOutput.additionalContext).toContain(`@docs = ${join(project, 'd')}`);
  });
});

describe('repository references: validation, clone and cache', () => {
  it('expands owner/repo to a github.com https URL', () => {
    expect(repositoryUrl('anomalyco/opencode-sdk-js')).toBe('https://github.com/anomalyco/opencode-sdk-js.git');
  });

  it('refuses a dash-led value and an ext:: URL, and starts no git process', () => {
    expect(() => repositoryUrl('--upload-pack=x')).toThrow();
    expect(() => repositoryUrl('ext::sh -c id')).toThrow();
    writeUser({ a: { repository: '--upload-pack=x' }, b: { repository: 'ext::sh -c id' } });
    const results = syncReferences(project);
    expect(results.map((result) => result.ok)).toEqual([false, false]);
    expect(vi.mocked(spawnSync).mock.calls.filter(([command]) => command === 'git')).toHaveLength(0);
  });

  it('clones a file:// repository once and does not clone it again on a second sync', () => {
    const url = makeRemote();
    writeUser({ r: { repository: url, branch: 'main' } });
    vi.mocked(spawnSync).mockClear();

    expect(syncReferences(project)).toEqual([expect.objectContaining({ alias: 'r', ok: true })]);
    const cache = referenceCacheDir(url, 'main');
    expect(readFileSync(join(cache, 'README'), 'utf8')).toBe('hi\n');
    expect(cloneCalls()).toHaveLength(1);

    expect(syncReferences(project)).toEqual([expect.objectContaining({ alias: 'r', ok: true })]);
    expect(cloneCalls()).toHaveLength(1);
  });

  it('ignores a repository reference in the project file: no clone and no read grant', () => {
    const url = makeRemote();
    writeProject({ r: { repository: url, branch: 'main' } });
    const cache = referenceCacheDir(url, 'main');
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, 'README'), 'hi\n');
    vi.mocked(spawnSync).mockClear();

    expect(syncReferences(project)).toEqual([]);
    expect(cloneCalls()).toHaveLength(0);
    expect(isInsideReferenceClone(join(cache, 'README'), project)).toBe(false);
  });

  it('starts the clone with windowsHide, a positive timeout and a working directory outside the project', () => {
    const url = makeRemote();
    writeUser({ r: { repository: url, branch: 'main' } });
    vi.mocked(spawnSync).mockClear();
    syncReferences(project);
    const [clone] = cloneCalls();
    expect(clone).toBeDefined();
    const options = clone[2] as { windowsHide?: boolean; timeout?: number; cwd?: string };
    expect(options.windowsHide).toBe(true);
    expect(options.timeout ?? 0).toBeGreaterThan(0);
    expect(options.cwd).toBeDefined();
    expect(relative(project, options.cwd as string).startsWith('..')).toBe(true);
  });

  it('starts the detached sync with a working directory outside the project', () => {
    writeUser({ r: { repository: 'file:///unused.git', branch: 'main' } });
    vi.mocked(spawn).mockClear();
    vi.mocked(spawn).mockImplementationOnce((() => ({ on() {}, unref() {} })) as unknown as typeof spawn);
    startReferenceSyncInBackground(project);
    const call = vi.mocked(spawn).mock.calls.find(([, args]) => Array.isArray(args) && args.includes(referencesSync));
    expect(call).toBeDefined();
    const cwd = (call?.[2] as { cwd?: string } | undefined)?.cwd;
    expect(cwd).toBeDefined();
    expect(relative(project, cwd as string).startsWith('..')).toBe(true);
  });

  it('hardens the Windows executable search in the sync entry point before it runs git', () => {
    const source = readFileSync(referencesSync, 'utf8');
    expect(source).toMatch(/import \{ hardenWindowsExeSearch \} from '\.\/lib\/windows-search\.mjs';/);
    const call = source.indexOf('hardenWindowsExeSearch();');
    expect(call).toBeGreaterThan(-1);
    expect(call).toBeLessThan(source.indexOf('syncReferences(cwd)'));
  });
});

describe('repository references: read permission inside a clone', () => {
  const url = 'file:///unused.git';

  function request(tool_name: string, tool_input: Record<string, unknown>): PermissionRequestInput {
    return {
      session_id: 'refs',
      transcript_path: '',
      cwd: project,
      permission_mode: 'default',
      hook_event_name: 'PermissionRequest',
      tool_name,
      tool_input,
      tool_use_id: 'tool-1',
    };
  }

  function behavior(tool_name: string, tool_input: Record<string, unknown>): string | undefined {
    return processPermissionRequest(request(tool_name, tool_input)).hookSpecificOutput?.decision?.behavior;
  }

  it('allows Read, Grep and Glob inside the clone, and nothing outside or for writes', () => {
    writeUser({ r: { repository: url, branch: 'main' } });
    const cache = referenceCacheDir(url, 'main');
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, 'README'), 'hi\n');
    writeFileSync(join(cache, '..', 'x'), 'outside\n');
    symlinkSync(join(cache, '..', 'x'), join(cache, 'link'));

    expect(behavior('Read', { file_path: join(cache, 'README') })).toBe('allow');
    expect(behavior('Read', { file_path: join(cache, '..', 'x') })).toBeUndefined();
    expect(behavior('Read', { file_path: join(cache, 'link') })).toBeUndefined();
    expect(behavior('Grep', { path: cache, pattern: 'hi' })).toBe('allow');
    expect(behavior('Glob', { path: cache, pattern: '*' })).toBe('allow');
    expect(behavior('Edit', { file_path: join(cache, 'README'), content: 'x' })).toBeUndefined();
    expect(isInsideReferenceClone(join(cache, 'README'), project)).toBe(true);
    expect(existsSync(join(cache, 'README'))).toBe(true);
  });
});

describe('references config edits (omc references add and rm)', () => {
  it('adds and removes an alias in the project file and keeps the other aliases', () => {
    writeProject({ docs: { path: '../d', description: 'api docs' } });
    addReference(project, 'project', 'sdk', referenceSpecFromTarget('../e', { description: 'sdk docs' }));
    const file = join(project, '.omc', 'references.json');
    expect(JSON.parse(readFileSync(file, 'utf8')).references).toEqual({
      docs: { path: '../d', description: 'api docs' },
      sdk: { path: join(project, '..', 'e'), description: 'sdk docs' },
    });
    expect(removeReference(project, 'project', 'sdk')).toBe(true);
    expect(removeReference(project, 'project', 'sdk')).toBe(false);
    expect(Object.keys(JSON.parse(readFileSync(file, 'utf8')).references)).toEqual(['docs']);
  });

  it('stores a relative folder from the project folder, so the reader resolves the same folder', () => {
    addReference(project, 'project', 'd', referenceSpecFromTarget('./d'));
    expect(loadReferences(project)).toEqual([expect.objectContaining({ alias: 'd', kind: 'path', location: join(project, 'd') })]);
  });

  it('adds a repository reference only to the user file', () => {
    expect(() => addReference(project, 'project', 'sdk', referenceSpecFromTarget('anomalyco/opencode-sdk-js', { branch: 'main' }))).toThrow(/--user/);
    addReference(project, 'user', 'sdk', referenceSpecFromTarget('anomalyco/opencode-sdk-js', { branch: 'main' }));
    expect(JSON.parse(readFileSync(join(root, 'claude', '.omc', 'references.json'), 'utf8')).references).toEqual({
      sdk: { repository: 'anomalyco/opencode-sdk-js', branch: 'main' },
    });
  });

  it('refuses an unsafe alias or repository and writes nothing', () => {
    expect(() => addReference(project, 'project', 'a b', { path: '../d' })).toThrow();
    expect(() => addReference(project, 'project', 'x', { repository: '--upload-pack=x' })).toThrow();
    expect(existsSync(join(project, '.omc', 'references.json'))).toBe(false);
  });
});
