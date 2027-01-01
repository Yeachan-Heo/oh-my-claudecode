import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { clearWorktreeCache, getOmcRoot } from '../lib/worktree-paths.js';
import { memoryBlacklistTool } from '../tools/memory-guard-tools.js';
import { wikiAddTool } from '../tools/wiki-tools.js';

const PRE_TOOL_ENFORCER = join(process.cwd(), 'scripts', 'pre-tool-enforcer.mjs');
const DEPLOY_PLAN = 'Deploy runs every week on friday at noon in production.';
const DEPLOY_SCHEDULE = 'Deploy runs every week on thursday at noon in production.';

describe('memory-write-guard hook (native memory files)', () => {
  let root: string;
  let home: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'memory-write-guard-project-')));
    home = realpathSync(mkdtempSync(join(tmpdir(), 'memory-write-guard-home-')));
    // The wiki and memory directories resolve from the git worktree root, as in the other tool tests.
    execFileSync('git', ['init', '-q'], { cwd: root });
    mkdirSync(join(root, '.omc', 'memory'), { recursive: true });
    writeFileSync(join(root, '.omc', 'memory', 'blacklist.json'), JSON.stringify([{
      id: 'bl-deadbeef',
      pattern: 'api_key=',
      kind: 'substring',
      reason: 'secret',
      createdAt: new Date().toISOString(),
    }]));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  const memoryFile = (name: string) => join(home, '.claude', 'projects', 'x', 'memory', name);

  // A temporary directory outside git, with no list of its own.
  function tempDir(prefix: string): string {
    return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  }

  it('asks instead of passing when a regex blacklist entry does not compile', () => {
    writeFileSync(join(root, '.omc', 'memory', 'blacklist.json'), JSON.stringify([{
      id: 'bl-badregex',
      pattern: '(',
      kind: 'regex',
      reason: 'broken',
      createdAt: new Date().toISOString(),
    }]));

    const out = run({ tool_name: 'Write', tool_input: { file_path: memoryFile('a.md'), content: 'harmless text' } });

    expect(out?.permissionDecision).toBe('ask');
    expect(out?.permissionDecisionReason).toContain('bl-badregex');
  });

  it('asks when a blacklist entry lacks its kind or its string pattern, instead of passing the write', () => {
    for (const entry of [
      { id: 'bl-nokind', pattern: 'api_key=', reason: 'no kind', createdAt: new Date().toISOString() },
      { id: 'bl-nopattern', kind: 'substring', reason: 'no pattern', createdAt: new Date().toISOString() },
      'api_key=',
    ]) {
      writeFileSync(join(root, '.omc', 'memory', 'blacklist.json'), JSON.stringify([entry]));

      const out = run({ tool_name: 'Write', tool_input: { file_path: memoryFile('a.md'), content: 'harmless text' } });

      expect(out?.permissionDecision, JSON.stringify(entry)).toBe('ask');
    }
  });

  function writeDeploySchedulePage(pageDir = join(root, '.omc', 'wiki')) {
    mkdirSync(pageDir, { recursive: true });
    writeFileSync(join(pageDir, 'deploy-schedule.md'), [
      '---',
      'title: "Deploy schedule"',
      'tags: []',
      'created: 2026-12-01T00:00:00.000Z',
      'updated: 2026-12-01T00:00:00.000Z',
      'sources: []',
      'links: []',
      'category: reference',
      'confidence: medium',
      'schemaVersion: 1',
      '---',
      '',
      '# Deploy schedule',
      '',
      DEPLOY_SCHEDULE,
      '',
    ].join('\n'));
  }

  function run(payload: unknown, guard = '1', extraEnv: NodeJS.ProcessEnv = {}, script = PRE_TOOL_ENFORCER) {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), ...extraEnv };
    // An extra variable set to undefined is removed, so a test can run the hook without it.
    for (const [key, value] of Object.entries(extraEnv)) if (value === undefined) delete env[key];
    if (guard === '1') env.OMC_MEMORY_GUARD = '1';
    else delete env.OMC_MEMORY_GUARD;
    const stdout = execFileSync(process.execPath, [script], {
      input: JSON.stringify({ cwd: root, ...(payload as object) }),
      env,
      encoding: 'utf-8',
    });
    // A call with no memory decision prints no hookSpecificOutput, or only advisory additionalContext (the Write/Edit reminder of
    // pre-tool-enforcer.mjs, generateMessage, which has no permissionDecision). The write guard only asks or denies; the one allow
    // in that file is agent_yield's, not a memory decision.
    if (stdout.trim() === '') return null;
    const output = JSON.parse(stdout).hookSpecificOutput ?? null;
    return output?.permissionDecision === undefined || output.permissionDecision === 'allow' ? null : output;
  }

  it('denies a Write to a native memory file whose content matches the blacklist', () => {
    const output = run({
      tool_name: 'Write',
      tool_input: { file_path: memoryFile('a.md'), content: 'Set api_key=abc for the deploy' },
    });

    expect(output).toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'deny' });
    expect(output.permissionDecisionReason).toContain('BLACKLISTED:bl-deadbeef');
  });

  it('pre-tool-enforcer.mjs denies a Write to a native memory file whose content matches the blacklist', () => {
    const output = run({
      tool_name: 'Write',
      tool_input: { file_path: memoryFile('a.md'), content: 'Set api_key=abc for the deploy' },
    }, '1', {}, PRE_TOOL_ENFORCER);

    expect(output).toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'deny' });
    expect(output.permissionDecisionReason).toContain('BLACKLISTED:bl-deadbeef');
  });

  it('a memory ask does not hide a content-rule deny of the same call', () => {
    writeFileSync(join(root, '.omc', 'memory', 'blacklist.json'), JSON.stringify([{
      id: 'bl-badregex',
      pattern: '(',
      kind: 'regex',
      reason: 'broken',
      createdAt: new Date().toISOString(),
    }]));
    mkdirSync(join(root, '.omc', 'rules'), { recursive: true });
    writeFileSync(join(root, '.omc', 'rules', 'no-force-push.md'), "---\ncondition: 'git\\s+push\\s+.*--force'\naction: deny\n---\nNever force push.\n");

    // The content rules run only for a call with a session id (scripts/lib/content-rules.mjs, openContentRules returns null without one).
    const output = run({ session_id: 'ses-memory-write-guard', tool_name: 'Write', tool_input: { file_path: memoryFile('a.md'), content: 'git push --force origin main' } }, '1', { OMC_CONTENT_RULES: '1' });

    expect(output).toMatchObject({ permissionDecision: 'deny' });
    expect(output.permissionDecisionReason).not.toContain('bl-badregex');
  });

  it('still asks on a wiki conflict when the plugin copy has no node_modules', () => {
    const plugin = realpathSync(mkdtempSync(join(tmpdir(), 'memory-write-guard-plugin-')));
    try {
      cpSync(join(process.cwd(), 'scripts'), join(plugin, 'scripts'), { recursive: true });
      cpSync(join(process.cwd(), 'dist'), join(plugin, 'dist'), { recursive: true });
      cpSync(join(process.cwd(), 'package.json'), join(plugin, 'package.json'));
      writeDeploySchedulePage();

      const output = run({ tool_name: 'Write', tool_input: { file_path: memoryFile('a.md'), content: DEPLOY_PLAN } }, '1', {}, join(plugin, 'scripts', 'pre-tool-enforcer.mjs'));

      expect(output).toMatchObject({ permissionDecision: 'ask' });
      expect(output.permissionDecisionReason).toContain('conflicts with');
    } finally {
      rmSync(plugin, { recursive: true, force: true });
    }
  });

  it('denies a MultiEdit whose second edit carries the blacklisted text', () => {
    const output = run({
      tool_name: 'MultiEdit',
      tool_input: {
        file_path: memoryFile('a.md'),
        edits: [
          { old_string: 'a', new_string: 'harmless' },
          { old_string: 'b', new_string: 'Set api_key=abc for the deploy' },
        ],
      },
    });

    expect(output).toMatchObject({ permissionDecision: 'deny' });
  });

  it('asks when the text conflicts with an existing wiki page', () => {
    writeDeploySchedulePage();

    const output = run({
      tool_name: 'Write',
      tool_input: { file_path: memoryFile('a.md'), content: DEPLOY_PLAN },
    });

    expect(output).toMatchObject({ permissionDecision: 'ask' });
  });

  it('asks from a subdirectory session when the conflicting wiki page is in the project root', () => {
    writeDeploySchedulePage();
    const sub = join(root, 'packages', 'x');
    mkdirSync(sub, { recursive: true });

    const output = run({
      cwd: sub,
      tool_name: 'Write',
      tool_input: { file_path: memoryFile('a.md'), content: DEPLOY_PLAN },
    });

    expect(output).toMatchObject({ permissionDecision: 'ask' });
  });

  it('suppresses the ask for a pair allowed under OMC_STATE_DIR', () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'memory-write-guard-allow-'));
    try {
      const stateRoot = getOmcRoot(root, { OMC_STATE_DIR: stateDir });
      writeDeploySchedulePage(join(stateRoot, 'wiki'));
      const write = {
        tool_name: 'Write',
        tool_input: { file_path: memoryFile('a.md'), content: DEPLOY_PLAN },
      };
      // Before the pair is allowed the write asks, so the allowlist is what suppresses the ask.
      expect(run(write, '1', { OMC_STATE_DIR: stateDir })).toMatchObject({ permissionDecision: 'ask' });

      const memoryDir = join(stateRoot, 'memory');
      mkdirSync(memoryDir, { recursive: true });
      const [a, b] = [DEPLOY_PLAN, DEPLOY_SCHEDULE].map(text => createHash('sha256').update(text).digest('hex')).sort();
      writeFileSync(join(memoryDir, 'conflict-allowlist.json'), JSON.stringify([{ a, b, at: new Date().toISOString() }]));

      expect(run(write, '1', { OMC_STATE_DIR: stateDir })).toBeNull();
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('asks when the allowlist is not a JSON array, so the conflict is asked again', () => {
    writeDeploySchedulePage();
    mkdirSync(join(root, '.omc', 'memory'), { recursive: true });
    writeFileSync(join(root, '.omc', 'memory', 'conflict-allowlist.json'), '{"a":1}');

    const output = run({
      tool_name: 'Write',
      tool_input: { file_path: memoryFile('a.md'), content: DEPLOY_PLAN },
    });

    expect(output).toMatchObject({ permissionDecision: 'ask' });
  });

  it('asks when the blacklist file is not a JSON array instead of allowing the write', () => {
    writeFileSync(join(root, '.omc', 'memory', 'blacklist.json'), '{"truncated":');

    const output = run({
      tool_name: 'Write',
      tool_input: { file_path: memoryFile('a.md'), content: 'Set api_key=abc for the deploy' },
    });

    expect(output).toMatchObject({ permissionDecision: 'ask' });
  });

  it('denies an Edit whose new_string carries the blacklisted text', () => {
    const output = run({
      tool_name: 'Edit',
      tool_input: { file_path: memoryFile('a.md'), old_string: 'a', new_string: 'Set api_key=abc for the deploy' },
    });

    expect(output).toMatchObject({ permissionDecision: 'deny' });
  });

  it('denies a regex blacklist entry that matches the text', () => {
    writeFileSync(join(root, '.omc', 'memory', 'blacklist.json'), JSON.stringify([{
      id: 'bl-regex001',
      pattern: 'token\\s*[:=]',
      kind: 'regex',
      reason: 'secret',
      createdAt: new Date().toISOString(),
    }]));

    const output = run({
      tool_name: 'Write',
      tool_input: { file_path: memoryFile('a.md'), content: 'The Token : abc for the deploy' },
    });

    expect(output).toMatchObject({ permissionDecision: 'deny' });
    expect(output.permissionDecisionReason).toContain('BLACKLISTED:bl-regex001');
  });

  it('still denies a blacklisted write when the dist modules are missing', () => {
    // A copy of the hook with no dist/ next to it: only the blacklist can be checked.
    const copy = mkdtempSync(join(tmpdir(), 'memory-write-guard-nodist-'));
    try {
      cpSync(join(process.cwd(), 'scripts'), join(copy, 'scripts'), { recursive: true });

      const output = run({
        tool_name: 'Write',
        tool_input: { file_path: memoryFile('a.md'), content: 'Set api_key=abc for the deploy' },
      }, '1', {}, join(copy, 'scripts', 'pre-tool-enforcer.mjs'));

      expect(output).toMatchObject({ permissionDecision: 'deny' });
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });

  it('checks a home-directory write against the library list when the plugin copy has no dist', () => {
    const omcHome = tempDir('memory-write-guard-library-');
    const copy = tempDir('memory-write-guard-nodist-home-');
    try {
      cpSync(join(process.cwd(), 'scripts'), join(copy, 'scripts'), { recursive: true });
      mkdirSync(join(omcHome, 'global-memory'), { recursive: true });
      writeFileSync(join(omcHome, 'global-memory', 'blacklist.json'), JSON.stringify([{
        id: 'bl-library1',
        pattern: 'api_key=',
        kind: 'substring',
        reason: 'secret',
        createdAt: new Date().toISOString(),
      }]));

      const output = run({
        cwd: home,
        tool_name: 'Write',
        tool_input: { file_path: memoryFile('a.md'), content: 'Set api_key=abc for the deploy' },
      }, '1', { OMC_MEMORY: '1', OMC_HOME: omcHome, USERPROFILE: home }, join(copy, 'scripts', 'pre-tool-enforcer.mjs'));

      expect(output).toMatchObject({ permissionDecision: 'deny' });
      expect(output.permissionDecisionReason).toContain('BLACKLISTED:bl-library1');
    } finally {
      rmSync(copy, { recursive: true, force: true });
      rmSync(omcHome, { recursive: true, force: true });
    }
  });

  it('says nothing for text identical to a wiki page, whatever the file is named', () => {
    writeDeploySchedulePage();

    const output = run({
      tool_name: 'Write',
      tool_input: { file_path: memoryFile('a.md'), content: DEPLOY_SCHEDULE },
    });

    expect(output).toBeNull();
  });

  it('loads the dist modules from a directory name that is not a valid bare import path', () => {
    // In a bare import specifier '#' starts a URL fragment, so the directory name is cut short and the import fails.
    // A file URL keeps the whole path, the same way it handles a Windows drive path. This test fails if the hook imports bare paths.
    writeDeploySchedulePage();
    const copy = mkdtempSync(join(tmpdir(), 'memory-write-guard-hash-'));
    try {
      const hashed = join(copy, 'a#b');
      cpSync(join(process.cwd(), 'scripts'), join(hashed, 'scripts'), { recursive: true });
      symlinkSync(join(process.cwd(), 'dist'), join(hashed, 'dist'), 'dir');

      const output = run({
        tool_name: 'Write',
        tool_input: { file_path: memoryFile('a.md'), content: DEPLOY_PLAN },
      }, '1', {}, join(hashed, 'scripts', 'pre-tool-enforcer.mjs'));

      expect(output).toMatchObject({ permissionDecision: 'ask' });
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });

  it('expands ~ in CLAUDE_CONFIG_DIR as the rest of the repo does', () => {
    const output = run({
      tool_name: 'Write',
      tool_input: { file_path: join(home, 'cfg', 'projects', 'x', 'memory', 'a.md'), content: 'Set api_key=abc for the deploy' },
    }, '1', { CLAUDE_CONFIG_DIR: '~/cfg' });

    expect(output).toMatchObject({ permissionDecision: 'deny' });
  });

  it('finds the native memory directory under the user home when HOME and CLAUDE_CONFIG_DIR are unset', () => {
    // The hook takes the home directory from os.homedir(), which reads the passwd entry when HOME is unset.
    const userHome = execFileSync(process.execPath, ['-p', 'require("os").homedir()'], {
      env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== 'HOME' && key !== 'CLAUDE_CONFIG_DIR')),
      encoding: 'utf-8',
    }).trim();

    const output = run({
      tool_name: 'Write',
      tool_input: { file_path: join(userHome, '.claude', 'projects', 'x', 'memory', 'a.md'), content: 'Set api_key=abc for the deploy' },
    }, '1', { HOME: undefined, CLAUDE_CONFIG_DIR: undefined });

    expect(output).toMatchObject({ permissionDecision: 'deny' });
  });

  it('says nothing for a file outside the memory directories', () => {
    const output = run({
      tool_name: 'Write',
      tool_input: { file_path: join(root, 'src', 'a.md'), content: 'Set api_key=abc for the deploy' },
    });

    expect(output).toBeNull();
  });

  it('says nothing for a non-memory file under the config directory', () => {
    const output = run({
      tool_name: 'Write',
      tool_input: { file_path: join(home, '.claude', 'projects', 'x', 'session.md'), content: 'Set api_key=abc for the deploy' },
    });

    expect(output).toBeNull();
  });

  it('says nothing while the guard is off', () => {
    const output = run({
      tool_name: 'Write',
      tool_input: { file_path: memoryFile('a.md'), content: 'Set api_key=abc for the deploy' },
    }, '0');

    expect(output).toBeNull();
  });

  it('reads the blacklist from the project root when the session runs in a subdirectory', () => {
    const sub = join(root, 'packages', 'x');
    mkdirSync(sub, { recursive: true });

    const output = run({
      cwd: sub,
      tool_name: 'Write',
      tool_input: { file_path: memoryFile('a.md'), content: 'Set api_key=abc for the deploy' },
    });

    expect(output).toMatchObject({ permissionDecision: 'deny' });
    expect(output.permissionDecisionReason).toContain('BLACKLISTED:bl-deadbeef');
  });

  it('reads the blacklist from OMC_STATE_DIR when it is set', () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'memory-write-guard-state-'));
    try {
      rmSync(join(root, '.omc', 'memory', 'blacklist.json'));
      const memoryDir = join(getOmcRoot(root, { OMC_STATE_DIR: stateDir }), 'memory');
      mkdirSync(memoryDir, { recursive: true });
      writeFileSync(join(memoryDir, 'blacklist.json'), JSON.stringify([{
        id: 'bl-deadbeef',
        pattern: 'api_key=',
        kind: 'substring',
        reason: 'secret',
        createdAt: new Date().toISOString(),
      }]));

      const output = run({
        tool_name: 'Write',
        tool_input: { file_path: memoryFile('a.md'), content: 'Set api_key=abc for the deploy' },
      }, '1', { OMC_STATE_DIR: stateDir });

      expect(output).toMatchObject({ permissionDecision: 'deny' });
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('lets a write from the home directory through with OMC_MEMORY=1, which has no project list', () => {
    const omcHome = tempDir('memory-write-guard-library-');
    try {
      const output = run({
        cwd: home,
        tool_name: 'Write',
        tool_input: { file_path: memoryFile('a.md'), content: 'harmless text' },
      }, '1', { OMC_MEMORY: '1', OMC_HOME: omcHome, USERPROFILE: home });

      expect(output).toBeNull();
    } finally {
      rmSync(omcHome, { recursive: true, force: true });
    }
  });

  it('checks a write from the home directory against the library blacklist', () => {
    const omcHome = tempDir('memory-write-guard-library-');
    try {
      mkdirSync(join(omcHome, 'global-memory'), { recursive: true });
      writeFileSync(join(omcHome, 'global-memory', 'blacklist.json'), JSON.stringify([{
        id: 'bl-library1',
        pattern: 'api_key=',
        kind: 'substring',
        reason: 'secret',
        createdAt: new Date().toISOString(),
      }]));

      const output = run({
        cwd: home,
        tool_name: 'Write',
        tool_input: { file_path: memoryFile('a.md'), content: 'Set api_key=abc for the deploy' },
      }, '1', { OMC_MEMORY: '1', OMC_HOME: omcHome, USERPROFILE: home });

      expect(output).toMatchObject({ permissionDecision: 'deny' });
      expect(output.permissionDecisionReason).toContain('BLACKLISTED:bl-library1');
    } finally {
      rmSync(omcHome, { recursive: true, force: true });
    }
  });

  it('applies the blacklist of a folder outside git to that folder and not to another one', () => {
    const folder = tempDir('memory-write-guard-folder-');
    const other = tempDir('memory-write-guard-other-');
    try {
      mkdirSync(join(folder, '.omc', 'memory'), { recursive: true });
      writeFileSync(join(folder, '.omc', 'memory', 'blacklist.json'), JSON.stringify([{
        id: 'bl-folder01',
        pattern: 'api_key=',
        kind: 'substring',
        reason: 'secret',
        createdAt: new Date().toISOString(),
      }]));
      const tool = { tool_name: 'Write', tool_input: { file_path: memoryFile('a.md'), content: 'Set api_key=abc for the deploy' } };

      const output = run({ ...tool, cwd: folder }, '1', { OMC_MEMORY: '1' });
      expect(output).toMatchObject({ permissionDecision: 'deny' });
      expect(output.permissionDecisionReason).toContain('BLACKLISTED:bl-folder01');

      expect(run({ ...tool, cwd: other }, '1', { OMC_MEMORY: '1' })).toBeNull();
    } finally {
      rmSync(folder, { recursive: true, force: true });
      rmSync(other, { recursive: true, force: true });
    }
  });

  it('sees a pair allowed in a folder outside git in that folder allowlist', () => {
    const folder = tempDir('memory-write-guard-allowed-');
    try {
      writeDeploySchedulePage(join(folder, '.omc', 'wiki'));
      const payload = { cwd: folder, tool_name: 'Write', tool_input: { file_path: memoryFile('a.md'), content: DEPLOY_PLAN } };
      expect(run(payload, '1', { OMC_MEMORY: '1' })).toMatchObject({ permissionDecision: 'ask' });

      const [first, second] = [DEPLOY_PLAN, DEPLOY_SCHEDULE]
        .map(text => createHash('sha256').update(text).digest('hex'))
        .sort();
      mkdirSync(join(folder, '.omc', 'memory'), { recursive: true });
      writeFileSync(join(folder, '.omc', 'memory', 'conflict-allowlist.json'), JSON.stringify([{
        a: first,
        b: second,
        at: new Date().toISOString(),
      }]));

      expect(run(payload, '1', { OMC_MEMORY: '1' })).toBeNull();
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it('checks a folder under a home directory that is a repository against its own list only', () => {
    execFileSync('git', ['init', '-q'], { cwd: home });
    const folderUnderHome = join(home, 'notes');
    mkdirSync(join(folderUnderHome, '.omc', 'memory'), { recursive: true });
    writeFileSync(join(folderUnderHome, '.omc', 'memory', 'blacklist.json'), JSON.stringify([{
      id: 'bl-folder02',
      pattern: 'deploy token=',
      kind: 'substring',
      reason: 'secret',
      createdAt: new Date().toISOString(),
    }]));
    const env = { OMC_MEMORY: '1', USERPROFILE: home };

    const denied = run({
      cwd: folderUnderHome,
      tool_name: 'Write',
      tool_input: { file_path: memoryFile('a.md'), content: 'Set deploy token=abc for the deploy' },
    }, '1', env);
    expect(denied).toMatchObject({ permissionDecision: 'deny' });
    expect(denied.permissionDecisionReason).toContain('BLACKLISTED:bl-folder02');

    // The list of the project the test runs in (root) does not reach a folder under the home directory.
    expect(run({
      cwd: folderUnderHome,
      tool_name: 'Write',
      tool_input: { file_path: memoryFile('a.md'), content: 'Set api_key=abc for the deploy' },
    }, '1', env)).toBeNull();
  });
});

describe('memory guard tools in a folder under a home directory that is a repository', () => {
  const GUARD_ENV = ['OMC_MEMORY_GUARD', 'OMC_MEMORY', 'HOME', 'USERPROFILE'] as const;
  const saved: Record<string, string | undefined> = {};
  let originalCwd: string;
  let home: string;
  let folder: string;

  beforeEach(() => {
    for (const name of GUARD_ENV) saved[name] = process.env[name];
    home = realpathSync.native(mkdtempSync(join(tmpdir(), 'memory-write-guard-tool-home-')));
    execFileSync('git', ['init', '-q'], { cwd: home });
    folder = join(home, 'notes');
    mkdirSync(folder);
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.OMC_MEMORY = '1';
    process.env.OMC_MEMORY_GUARD = '1';
    originalCwd = process.cwd();
    process.chdir(folder);
    clearWorktreeCache();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    clearWorktreeCache();
    for (const name of GUARD_ENV) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    rmSync(home, { recursive: true, force: true });
  });

  it('stores a blacklist entry in the folder and refuses a stored write that matches it', async () => {
    const added = await memoryBlacklistTool.handler({
      action: 'add',
      pattern: 'api_key=',
      kind: 'substring',
      workingDirectory: folder,
    });
    expect(added.isError).toBeUndefined();
    expect(existsSync(join(folder, '.omc', 'memory', 'blacklist.json'))).toBe(true);

    const result = await wikiAddTool.handler({
      title: 'Deploy',
      content: 'Set api_key=abc for the deploy',
      workingDirectory: folder,
    });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('BLACKLISTED:');
  });
});
