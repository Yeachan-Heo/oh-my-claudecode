import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import { tmpdir } from 'os';
import { dirname, join, relative, resolve } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionSearchCommand } from '../cli/commands/session-search.js';
import { searchSessionHistory, type SessionHistorySearchOptions } from '../features/session-history-search/index.js';
import { encodeProjectPath } from '../utils/encode-project-path.js';
import { getProjectIdentifier } from '../lib/worktree-paths.js';

vi.mock('child_process', () => ({ execFileSync: vi.fn() }));
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    createReadStream: vi.fn(actual.createReadStream),
    readdirSync: vi.fn(actual.readdirSync),
    statSync: vi.fn(actual.statSync),
  };
});
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return { ...actual, open: vi.fn(actual.open), readFile: vi.fn(actual.readFile) };
});

const query = 'workspace fixture needle';

function writeJson(filePath: string, payload: unknown): string {
  fs.mkdirSync(dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(payload) + '\n');
  return filePath;
}

function row(sessionId: string, cwd?: unknown): Record<string, unknown> {
  return { sessionId, ...(cwd === undefined ? {} : { cwd }), message: { role: 'user', content: query } };
}

function normalized(filePath: string): string {
  const canonical = resolve(filePath).replace(/\\/g, '/');
  return process.platform === 'win32' ? canonical.toLowerCase() : canonical;
}

describe('workspace-only session history', () => {
  const originalCwd = process.cwd();
  let home: string;
  let claude: string;
  let main: string;
  let active: string;
  let sibling: string;
  let nested: string;
  let canaries: string[];
  let foreignDirs: string[];

  function transcript(root: string, id: string, cwd: unknown = root): string {
    return writeJson(join(claude, 'projects', encodeProjectPath(root), `${id}.jsonl`), row(id, cwd));
  }

  function search(options: Partial<SessionHistorySearchOptions> = {}) {
    return searchSessionHistory({ query, workspaceOnly: true, ...options });
  }

  function clearReadEvidence() {
    vi.mocked(fs.createReadStream).mockClear();
    vi.mocked(fs.readdirSync).mockClear();
    vi.mocked(fsp.readFile).mockClear();
    vi.mocked(fsp.open).mockClear();
  }

  function expectNoForeignReads() {
    const recordedPath = (value: unknown) => {
      try {
        return normalized(fs.realpathSync(String(value)));
      } catch {
        return normalized(String(value));
      }
    };
    const opened = [
      ...vi.mocked(fs.createReadStream).mock.calls.map(call => recordedPath(call[0])),
      ...vi.mocked(fsp.readFile).mock.calls.map(call => recordedPath(call[0])),
      ...vi.mocked(fsp.open).mock.calls.map(call => recordedPath(call[0])),
    ];
    const enumerated = vi.mocked(fs.readdirSync).mock.calls.map(call => recordedPath(call[0]));
    for (const canary of canaries) expect(opened).not.toContain(normalized(canary));
    for (const dir of foreignDirs) {
      const prefix = normalized(dir);
      expect(enumerated.filter(path => path === prefix || path.startsWith(`${prefix}/`))).toEqual([]);
    }
  }

  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'omc-workspace-scope-')));
    claude = join(home, 'claude');
    main = join(home, 'main');
    active = join(main, '.claude', 'worktrees', 'active');
    sibling = join(main, '.claude', 'worktrees', 'sibling');
    nested = join(active, '.claude', 'worktrees', 'nested');
    for (const root of [main, active, sibling, nested]) {
      fs.mkdirSync(root, { recursive: true });
      if (root === main) fs.mkdirSync(join(root, '.git'));
      else fs.writeFileSync(join(root, '.git'), `gitdir: ${join(main, '.git', 'worktrees', root === active ? 'active' : 'other')}\n`);
    }
    fs.mkdirSync(join(active, 'src', 'deep'), { recursive: true });
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('CLAUDE_CONFIG_DIR', claude);
    vi.stubEnv('OMC_STATE_DIR', undefined);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', undefined);
    vi.mocked(execFileSync).mockImplementation(((_command: unknown, args: string[], options: { cwd?: string }) => {
      if (args.includes('--show-toplevel')) {
        let current = resolve(options.cwd!);
        while (normalized(current) === normalized(home) || normalized(current).startsWith(`${normalized(home)}/`)) {
          if (fs.existsSync(join(current, '.git'))) return current;
          if (current === home) break;
          current = dirname(current);
        }
        throw Object.assign(new Error('not a repository'), { status: 128, stderr: 'fatal: not a git repository' });
      }
      if (args[0] === 'ls-files') {
        if (args.some(arg => arg.startsWith('--format'))) throw new Error('unknown option `format`');
        return `100644 ${'a'.repeat(40)} 0\t160000 notes.md\0`;
      }
      if (args.includes('--show-superproject-working-tree')) return '';
      if (args.includes('--git-common-dir')) return join(main, '.git');
      throw new Error('Fixture has no remote');
    }) as typeof execFileSync);
    process.chdir(active);
    canaries = [];
    foreignDirs = [];
    clearReadEvidence();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    vi.unstubAllEnvs();
    vi.clearAllMocks();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it('opens only the active encoded directory, not main, parent, sibling, nested, or legacy directories', async () => {
    const own = transcript(active, 'own');
    const parent = dirname(main);
    for (const root of [main, parent, sibling, nested]) {
      const canary = transcript(root, 'foreign', active);
      canaries.push(canary);
      foreignDirs.push(dirname(canary));
    }
    const legacy = writeJson(join(claude, 'transcripts', 'legacy.jsonl'), row('legacy', active));
    canaries.push(legacy);
    foreignDirs.push(dirname(legacy));

    const report = await search();

    expect(report).toMatchObject({
      scope: { mode: 'workspace', workingDirectory: active },
      searchedFiles: 1,
      totalMatches: 1,
      results: [{ sessionId: 'own', sourcePath: own }],
    });
    expect(vi.mocked(fs.createReadStream).mock.calls.map(call => String(call[0]))).toContain(own);
    expectNoForeignReads();
  });

  it('keeps legacy and main-checkout discovery when workspaceOnly is omitted or false', async () => {
    transcript(active, 'own');
    transcript(main, 'main');
    writeJson(join(claude, 'transcripts', 'legacy.jsonl'), row('legacy', active));

    for (const options of [{}, { workspaceOnly: false }]) {
      const report = await searchSessionHistory({ query, ...options });
      expect(report.scope.mode).toBe('current');
      expect(report.results.map(result => result.sessionId).sort()).toEqual(['legacy', 'main', 'own']);
    }
  });

  it('includes literal nested cwd transcripts without including nested Git worktrees', async () => {
    const cwd = join(active, 'src', 'deep');
    transcript(active, 'root');
    transcript(cwd, 'child');
    const canary = transcript(nested, 'nested', active);
    canaries.push(canary);
    foreignDirs.push(dirname(canary));
    process.chdir(cwd);

    const implicit = await search();
    const explicit = await search({ workingDirectory: cwd, project: 'current' });

    for (const report of [implicit, explicit]) {
      expect(report.scope).toMatchObject({ mode: 'workspace', workingDirectory: active });
      expect(report.results.map(result => result.sessionId).sort()).toEqual(['child', 'root']);
      expect(report.searchedFiles).toBe(2);
    }
    expectNoForeignReads();
  });

  it('includes same-workspace subagent transcripts and preserves session, since, limit, and case filters', async () => {
    const projectDir = join(claude, 'projects', encodeProjectPath(active));
    const subagent = writeJson(join(projectDir, 'session', 'subagents', 'agent-a.jsonl'), {
      ...row('session', active), agentId: 'a', timestamp: '2026-03-11T10:00:00Z',
    });
    writeJson(join(projectDir, 'older.jsonl'), {
      ...row('older', active), timestamp: '2025-03-11T10:00:00Z',
    });
    const report = await search({ sessionId: 'session', since: '2026-01-01', limit: 1 });
    expect(report).toMatchObject({ totalMatches: 1, results: [{ sessionId: 'session', agentId: 'a', sourcePath: subagent }] });
    expect((await search({ query: query.toUpperCase(), caseSensitive: true })).totalMatches).toBe(0);
    expect((await search({ query: query.toUpperCase() })).totalMatches).toBe(2);
  });

  it('rejects foreign, nested-worktree, missing, and junction-escaped workingDirectory instead of redirecting it', async () => {
    transcript(active, 'own');
    const alias = join(active, 'foreign-alias');
    fs.symlinkSync(sibling, alias, 'junction');

    for (const workingDirectory of [main, sibling, nested, join(active, 'missing'), alias]) {
      await expect(search({ workingDirectory })).rejects.toThrow('active Git worktree');
    }
    expect(vi.mocked(fs.readdirSync)).not.toHaveBeenCalled();
    expect(vi.mocked(fs.createReadStream)).not.toHaveBeenCalled();
    expect(vi.mocked(fsp.readFile)).not.toHaveBeenCalled();
  });

  it('does not use the legacy state-anchor resolver when it would climb to a parent repository', async () => {
    const implementation = vi.mocked(execFileSync).getMockImplementation()!;
    vi.mocked(execFileSync).mockImplementation(((command: unknown, args: string[], options: { cwd?: string }) =>
      args.includes('--show-superproject-working-tree') ? main : implementation(command as never, args as never, options as never)
    ) as typeof execFileSync);
    transcript(active, 'own');
    const canary = transcript(main, 'parent', active);
    canaries.push(canary);
    foreignDirs.push(dirname(canary));

    expect((await search()).results.map(result => result.sessionId)).toEqual(['own']);
    expectNoForeignReads();
  });

  it('requires an existing absolute row cwd owned by the exact active Git root', async () => {
    const alias = join(active, 'foreign-alias');
    fs.symlinkSync(sibling, alias, 'junction');
    const rows = [
      row('root', active), row('child', join(active, 'src')),
      row('main', main), row('sibling', sibling), row('nested', nested),
      row('missing'), row('null', null), row('relative', relative(active, join(active, 'src'))),
      row('unknown', join(active, 'missing')), row('alias', alias),
    ];
    const file = join(claude, 'projects', encodeProjectPath(active), 'mixed.jsonl');
    fs.mkdirSync(dirname(file), { recursive: true });
    fs.writeFileSync(file, rows.map(entry => JSON.stringify(entry)).join('\n') + '\n');

    expect((await search()).results.map(result => result.sessionId).sort()).toEqual(['child', 'root']);
  });

  it('uses platform-correct canonical path identity for Windows case and separator variants', async () => {
    const cwd = process.platform === 'win32' ? active.toUpperCase().replace(/\\/g, '/') : active;
    transcript(active, 'canonical', cwd);
    const report = await search({ workingDirectory: cwd });
    expect(report.results.map(result => result.sessionId)).toEqual(['canonical']);
    expect(report.scope.workingDirectory).toBe(active);
    const differentCase = join(home, 'MAIN');
    if (process.platform !== 'win32' && !fs.existsSync(differentCase)) {
      fs.mkdirSync(differentCase);
      transcript(active, 'different-case', differentCase);
      expect((await search()).results.map(result => result.sessionId)).toEqual(['canonical']);
    }
  });

  it.each(['encoded root', 'projects root', 'transcript subtree', 'artifact root', 'artifact subtree'])(
    'does not enumerate or open a junction escape at the %s', async (kind) => {
      const foreign = join(home, 'foreign-history');
      const foreignFile = writeJson(join(foreign, kind.startsWith('artifact') ? 'foreign.json' : 'canary.jsonl'),
        kind.startsWith('artifact') ? { session_id: 'foreign', cwd: active, summary: query } : row('foreign', active));
      canaries.push(foreignFile);
      foreignDirs.push(foreign);
      const ownDir = join(claude, 'projects', encodeProjectPath(active));
      let link: string;
      if (kind === 'encoded root') link = ownDir;
      else if (kind === 'projects root') {
        const actualEncoded = join(foreign, encodeProjectPath(active));
        fs.mkdirSync(actualEncoded);
        fs.renameSync(foreignFile, join(actualEncoded, 'canary.jsonl'));
        canaries.push(join(actualEncoded, 'canary.jsonl'));
        link = join(claude, 'projects');
      } else if (kind === 'transcript subtree') {
        transcript(active, 'own');
        link = join(ownDir, 'subagents');
      } else if (kind === 'artifact root') link = join(active, '.omc');
      else link = join(active, '.omc', 'sessions');
      if (kind === 'artifact root') {
        fs.mkdirSync(join(foreign, 'sessions'));
        fs.renameSync(foreignFile, join(foreign, 'sessions', 'foreign.json'));
        canaries.push(join(foreign, 'sessions', 'foreign.json'));
      }
      fs.mkdirSync(dirname(link), { recursive: true });
      fs.symlinkSync(foreign, link, 'junction');

      const report = await search();
      expect(report.results.map(result => result.sessionId)).toEqual(kind === 'transcript subtree' ? ['own'] : []);
      expect(report.searchedFiles).toBe(kind === 'transcript subtree' ? 1 : 0);
      expectNoForeignReads();
    },
  );

  it('rechecks containment before opening a discovered file after its subtree is replaced by a junction', async () => {
    const subtree = join(claude, 'projects', encodeProjectPath(active), 'session', 'subagents');
    const file = writeJson(join(subtree, 'agent-a.jsonl'), row('before', active));
    const foreign = join(home, 'late-foreign');
    const canary = writeJson(join(foreign, 'agent-a.jsonl'), row('foreign', active));
    canaries.push(canary);
    foreignDirs.push(foreign);
    const stat = vi.mocked(fs.statSync).getMockImplementation()!;
    vi.mocked(fs.statSync).mockImplementation(((path: fs.PathLike, options: unknown) => {
      const metadata = stat(path as never, options as never);
      if (String(path) === file) {
        fs.renameSync(subtree, `${subtree}-before`);
        fs.symlinkSync(foreign, subtree, 'junction');
      }
      return metadata;
    }) as typeof fs.statSync);

    try {
      expect((await search()).results).toEqual([]);
      expect(vi.mocked(fs.createReadStream)).not.toHaveBeenCalled();
      expect(vi.mocked(fsp.readFile)).not.toHaveBeenCalled();
    } finally {
      vi.mocked(fs.statSync).mockImplementation(stat);
    }
  });

  it('accepts writer-owned local artifacts and rejects mismatched or missing identity', async () => {
    const sessions = join(active, '.omc', 'sessions');
    const state = join(active, '.omc', 'state');
    writeJson(join(sessions, 'summary.json'), { session_id: 'summary', summary: query });
    writeJson(join(sessions, 'wrong.json'), { session_id: 'other', summary: query });
    writeJson(join(sessions, 'unknown.json'), { summary: query });
    writeJson(join(sessions, 'foreign.json'), { session_id: 'foreign', cwd: sibling, summary: query });
    writeJson(join(sessions, 'nested.json'), { session_id: 'nested', cwd: nested, summary: query });
    writeJson(join(state, 'agent-replay-replay.jsonl'), { t: 0, agent: 'a', event: 'agent_start', task: query });
    writeJson(join(state, 'agent-replay-wrong.jsonl'), { sessionId: 'other', task: query });
    writeJson(join(state, 'agent-replay-malformed.jsonl'), { t: 0, task: query });
    const canary = writeJson(join(sessions, 'other-worktree', 'foreign.json'), { session_id: 'foreign', cwd: active, summary: query });
    canaries.push(canary);
    foreignDirs.push(dirname(canary));

    const report = await search();

    expect(report.results.map(result => result.sessionId).sort()).toEqual(['replay', 'summary']);
    expect(report.results.every(result => result.projectPath === active)).toBe(true);
    expect(vi.mocked(fsp.open).mock.calls.map(call => String(call[0]))).toContain(join(sessions, 'summary.json'));
    expectNoForeignReads();
  });

  it.each(['gitlink', 'unknown'])('requires recorded ownership for native artifacts when the index has %s status', async kind => {
    const git = vi.mocked(execFileSync).getMockImplementation()!;
    vi.mocked(execFileSync).mockImplementation(((command: unknown, args: string[], options: { cwd?: string }) => {
      if (args[0] !== 'ls-files') return git(command as never, args as never, options as never);
      if (kind === 'unknown') throw new Error('Cannot inspect index');
      return `100644 ${'a'.repeat(40)} 0\tREADME.md\x00160000 ${'b'.repeat(40)} 0\tvendor/lib\0`;
    }) as typeof execFileSync);
    const state = join(active, '.omc', 'state');
    const event = { t: 0, agent: 'a', event: 'agent_start', task: query };
    writeJson(join(state, 'agent-replay-child.jsonl'), event);
    writeJson(join(state, 'agent-replay-parent.jsonl'), { ...event, cwd: active });
    writeJson(join(active, '.omc', 'sessions', 'unknown.json'), { session_id: 'unknown', summary: query });
    expect((await search()).results.map(result => result.sessionId)).toEqual(['parent']);
  });

  it('streams workspace replays from the validated handle without reopening the path', async () => {
    const file = writeJson(join(active, '.omc', 'state', 'agent-replay-local.jsonl'), {
      t: 0, agent: 'a', event: 'agent_start', task: query,
    });
    expect((await search()).results.map(result => result.sessionId)).toEqual(['local']);
    expect(vi.mocked(fsp.open).mock.calls.map(call => call[0])).toContain(file);
    const handle = await vi.mocked(fsp.open).mock.results[0].value;
    expect(fs.createReadStream).toHaveBeenCalledWith(file, expect.objectContaining({ fd: handle }));
    expect(handle.fd).toBe(-1);
  });

  it.each(['summary', 'replay'])('rejects a %s directory replaced during a pending read', async kind => {
    const summary = kind === 'summary';
    const directory = join(active, '.omc', summary ? 'sessions' : 'state');
    const name = summary ? 'same.json' : 'agent-replay-same.jsonl';
    const record = (text: string) => summary ? { session_id: 'same', summary: text }
      : { t: 0, agent: 'a', event: 'agent_start', task: text };
    const replacement = join(home, 'replacement');
    writeJson(join(directory, name), record('unrelated'));
    writeJson(join(replacement, name), record(query));
    const pending = search();
    fs.renameSync(directory, `${directory}-old`);
    fs.symlinkSync(replacement, directory, 'junction');
    expect((await pending).results).toEqual([]);
  });

  it('keeps POSIX backslash paths distinct in the workspace ownership cache', async () => {
    const nestedPath = join(active, 'src\\deep');
    if (process.platform === 'win32') {
      expect(normalized(nestedPath)).toBe(normalized(join(active, 'src', 'deep')));
      return;
    }
    fs.mkdirSync(nestedPath);
    fs.mkdirSync(join(nestedPath, '.git'));
    const child = join(active, 'src', 'deep');
    process.chdir(child);
    const owned = transcript(child, 'owned-child');
    const foreign = transcript(nestedPath, 'nested-repository');
    expect(dirname(foreign)).toBe(dirname(owned));
    expect((await search()).results.map(result => result.sessionId)).toEqual(['owned-child']);
    // Both transcripts must be inspected to distinguish their recorded cwd.
    expect(vi.mocked(fs.createReadStream).mock.calls.map(call => call[0])).toContain(foreign);
  });

  it.each(['home', 'workspace'])('does not infer artifact ownership at a shared %s root', async kind => {
    if (kind === 'home') {
      vi.stubEnv('HOME', active);
      vi.stubEnv('USERPROFILE', active);
    } else {
      fs.writeFileSync(join(active, '.omc-workspace'), '{}');
    }
    const sessions = join(active, '.omc', 'sessions');
    canaries.push(writeJson(join(sessions, 'shared.json'), { session_id: 'shared', summary: query }));
    foreignDirs.push(sessions);
    transcript(active, 'local');
    expect((await search()).results.map(result => result.sessionId)).toEqual(['local']);
    expectNoForeignReads();
  });

  it('ignores shared parent and centralized artifacts without opening their files', async () => {
    const parentSummary = writeJson(join(main, '.omc', 'sessions', 'parent.json'), { session_id: 'parent', cwd: active, summary: query });
    const central = join(home, 'central');
    const centralSummary = writeJson(join(central, 'shared', 'sessions', 'central.json'), { session_id: 'central', cwd: active, summary: query });
    fs.writeFileSync(join(main, '.omc-workspace'), '{}');
    vi.stubEnv('OMC_STATE_DIR', central);
    canaries.push(parentSummary, centralSummary);
    foreignDirs.push(join(main, '.omc'), central);
    transcript(active, 'own');

    expect((await search()).results.map(result => result.sessionId)).toEqual(['own']);
    expectNoForeignReads();
  });

  it.each(['all', 'other-project', '', 'CURRENT'])('rejects incompatible project selector %j before discovery', async (project) => {
    await expect(search({ project })).rejects.toThrow('project selector');
    expect(vi.mocked(fs.readdirSync)).not.toHaveBeenCalled();
    expect(vi.mocked(fs.createReadStream)).not.toHaveBeenCalled();
  });

  it.each(['true', 'false', 1, null, {}])('rejects nonboolean workspaceOnly %j before discovery', async (workspaceOnly) => {
    await expect(search({ workspaceOnly: workspaceOnly as boolean })).rejects.toThrow('boolean');
    expect(vi.mocked(fs.readdirSync)).not.toHaveBeenCalled();
    expect(vi.mocked(fs.createReadStream)).not.toHaveBeenCalled();
  });

  it('keeps a marked workspace root shared when multi-repo support is disabled', async () => {
    fs.writeFileSync(join(active, '.omc-workspace'), '{}');
    vi.stubEnv('OMC_DISABLE_MULTIREPO', '1');
    canaries.push(writeJson(join(active, '.omc', 'sessions', 'shared.json'), { session_id: 'shared', summary: query }));
    transcript(active, 'own');
    clearReadEvidence();

    expect((await search()).results.map(result => result.sessionId)).toEqual(['own']);
    expectNoForeignReads();
  });

  it.each([false, true])('reads a member repository .omc unless HOME .omc links to it (linked: %s)', async (linked) => {
    fs.writeFileSync(join(main, '.omc-workspace'), '{}');
    const summary = writeJson(join(active, '.omc', 'sessions', 'member.json'), { session_id: 'member', summary: query });
    if (linked) {
      fs.symlinkSync(join(active, '.omc'), join(home, '.omc'), 'junction');
      canaries.push(summary);
    }
    clearReadEvidence();

    expect((await search()).results.map(result => result.sessionId)).toEqual(linked ? [] : ['member']);
    expectNoForeignReads();
  });

  it.each(['0', '1'])('does not claim state that the workspace root .omc links to (multi-repo disabled: %s)', async (disabled) => {
    fs.writeFileSync(join(main, '.omc-workspace'), '{}');
    vi.stubEnv('OMC_DISABLE_MULTIREPO', disabled);
    canaries.push(writeJson(join(active, '.omc', 'sessions', 'sibling.json'), { session_id: 'sibling', summary: query }));
    writeJson(join(active, '.omc', 'state', 'agent-replay-replayed.jsonl'), { t: 0, agent: 'a', event: 'agent_start', task: query });
    fs.symlinkSync(join(active, '.omc'), join(main, '.omc'), 'junction');
    clearReadEvidence();

    expect((await search()).results).toEqual([]);
    expectNoForeignReads();
  });

  it.each([
    ['workspace', '0'], ['workspace', '1'], ['non-git', '0'],
  ])('does not claim state that the central %s directory links to (multi-repo disabled: %s)', async (kind, disabled) => {
    fs.writeFileSync(join(main, '.omc-workspace'), '{"id":"shared"}');
    const central = join(home, 'central');
    vi.stubEnv('OMC_STATE_DIR', central);
    const name = kind === 'non-git' ? kind : getProjectIdentifier(active);
    vi.stubEnv('OMC_DISABLE_MULTIREPO', disabled);
    const summary = writeJson(join(active, '.omc', 'sessions', 'sibling.json'), { session_id: 'sibling', summary: query });
    writeJson(join(active, '.omc', 'state', 'agent-replay-replayed.jsonl'), { t: 0, agent: 'a', event: 'agent_start', task: query });
    expect((await search()).results).toHaveLength(2);

    canaries.push(summary);
    fs.mkdirSync(central);
    fs.symlinkSync(join(active, '.omc'), join(central, name), 'junction');
    clearReadEvidence();

    expect((await search()).results).toEqual([]);
    expectNoForeignReads();
  });

  it.each([
    ['workspace root', 'sessions'], ['workspace root', 'state'],
    ['HOME', 'sessions'], ['HOME', 'state'],
    ['central', 'sessions'], ['central', 'state'],
  ])('does not claim state when only the %s %s directory links to it', async (kind, name) => {
    fs.writeFileSync(join(main, '.omc-workspace'), '{}');
    const central = join(home, 'central');
    if (kind === 'central') vi.stubEnv('OMC_STATE_DIR', central);
    const shared = kind === 'central' ? join(central, getProjectIdentifier(active))
      : join(kind === 'HOME' ? home : main, '.omc');
    const summary = writeJson(join(active, '.omc', 'sessions', 'sibling.json'), { session_id: 'sibling', summary: query });
    writeJson(join(active, '.omc', 'state', 'agent-replay-replayed.jsonl'), { t: 0, agent: 'a', event: 'agent_start', task: query });
    fs.mkdirSync(shared, { recursive: true });
    expect((await search()).results).toHaveLength(2);

    canaries.push(summary);
    fs.symlinkSync(join(active, '.omc', name), join(shared, name), 'junction');
    clearReadEvidence();

    expect((await search()).results).toEqual([]);
    expectNoForeignReads();
  });

  it.each([['sessions', 'replayed'], ['state', 'summarized']])(
    'keeps the private directory in ordinary searches when only HOME %s is shared', async (name, kept) => {
      process.chdir(main);
      writeJson(join(main, '.omc', 'sessions', 'summarized.json'), { session_id: 'summarized', summary: query });
      writeJson(join(main, '.omc', 'state', 'agent-replay-replayed.jsonl'), { t: 0, agent: 'a', event: 'agent_start', task: query });
      const ids = async () => (await searchSessionHistory({ query })).results.map(result => result.sessionId).sort();
      expect(await ids()).toEqual(['replayed', 'summarized']);

      fs.mkdirSync(join(home, '.omc'), { recursive: true });
      fs.symlinkSync(join(main, '.omc', name), join(home, '.omc', name), 'junction');

      expect(await ids()).toEqual([kept]);
    });

  it('never opens the transcripts of an excluded session', async () => {
    transcript(active, 'own');
    const excluded = transcript(active, 'excluded');
    const subagent = writeJson(
      join(claude, 'projects', encodeProjectPath(active), 'excluded', 'subagents', 'agent-a.jsonl'),
      { ...row('excluded', active), agentId: 'a' },
    );
    canaries.push(excluded, subagent);
    clearReadEvidence();

    const report = await search({ excludeSessionId: 'excluded' });
    expect(report.results.map(result => result.sessionId)).toEqual(['own']);
    expectNoForeignReads();
  });

  it('fails closed when the current Git worktree cannot be established', async () => {
    const unknown = join(home, 'unknown');
    fs.mkdirSync(unknown);
    process.chdir(unknown);
    await expect(search()).rejects.toThrow('known Git worktree');
    expect(vi.mocked(fs.readdirSync)).not.toHaveBeenCalled();
    expect(vi.mocked(fs.createReadStream)).not.toHaveBeenCalled();
    process.chdir(active);
    vi.mocked(execFileSync).mockImplementation(() => { throw new Error('probe failed'); });
    await expect(search()).rejects.toThrow('known Git worktree');
    expect(vi.mocked(fs.readdirSync)).not.toHaveBeenCalled();
  });

  it('registers --workspace-only in the actual source CLI and forwards it to fail before discovery', async () => {
    const { spawnSync } = await vi.importActual<typeof import('child_process')>('child_process');
    const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
    const loader = pathToFileURL(join(repo, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href;
    const entry = join(repo, 'src', 'cli', 'index.ts');
    const env = {
      ...process.env,
      OMC_CLI_SKIP_PARSE: '',
      CLAUDE_CONFIG_DIR: claude,
      OMC_STATE_DIR: join(home, 'isolated-state'),
      XDG_CONFIG_HOME: join(home, 'xdg'),
      NODE_NO_WARNINGS: '1',
    };
    const help = spawnSync(process.execPath, ['--import', loader, entry, 'session', 'search', '--help'], {
      cwd: active, encoding: 'utf8', env, timeout: 20_000, windowsHide: true,
    });
    expect(help.error).toBeUndefined();
    expect(help.status, help.stderr).toBe(0);
    expect(help.stdout).toContain('--workspace-only');
    const rejected = spawnSync(process.execPath, ['--import', loader, entry, 'session', 'search', query, '--workspace-only', '--project', 'all', '--json'], {
      cwd: active, encoding: 'utf8', env, timeout: 20_000, windowsHide: true,
    });
    expect(rejected.error).toBeUndefined();
    expect(rejected.status).not.toBe(0);
    expect(rejected.stderr).toContain('Workspace-only search cannot be combined with a project selector');
    expect(rejected.stdout).not.toContain('"results"');
  });

  it('forwards workspaceOnly through the command and identifies strict scope in JSON and text', async () => {
    transcript(active, 'own');
    const legacy = writeJson(join(claude, 'transcripts', 'legacy.jsonl'), row('legacy', active));
    canaries.push(legacy);
    foreignDirs.push(dirname(legacy));
    const logger = { log: vi.fn() };
    const report = await sessionSearchCommand(query, { workspaceOnly: true, json: true, workingDirectory: active }, logger);

    expect(JSON.parse(String(logger.log.mock.calls[0][0]))).toEqual(report);
    expect(report.scope.mode).toBe('workspace');
    expect(report.results.map(result => result.sessionId)).toEqual(['own']);
    await sessionSearchCommand(query, { workspaceOnly: true }, logger);
    expect(String(logger.log.mock.calls[1][0])).toContain('workspace scope');
    await expect(sessionSearchCommand(query, { workspaceOnly: true, project: 'all' }, logger)).rejects.toThrow('project selector');
    expectNoForeignReads();
  });
});
