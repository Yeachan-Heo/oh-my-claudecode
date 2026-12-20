import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';

import { getOmcRoot } from '../lib/worktree-paths.js';

const SCRIPT = join(process.cwd(), 'scripts', 'memory-write-guard.mjs');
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

  function writeDeploySchedulePage() {
    const pageDir = join(root, '.omc', 'wiki');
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

  function run(payload: unknown, guard = '1', extraEnv: NodeJS.ProcessEnv = {}, script = SCRIPT) {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), ...extraEnv };
    if (guard === '1') env.OMC_MEMORY_GUARD = '1';
    else delete env.OMC_MEMORY_GUARD;
    const stdout = execFileSync(process.execPath, [script], {
      input: JSON.stringify({ cwd: root, ...(payload as object) }),
      env,
      encoding: 'utf-8',
    });
    return stdout.trim() === '' ? null : JSON.parse(stdout).hookSpecificOutput;
  }

  it('denies a Write to a native memory file whose content matches the blacklist', () => {
    const output = run({
      tool_name: 'Write',
      tool_input: { file_path: memoryFile('a.md'), content: 'Set api_key=abc for the deploy' },
    });

    expect(output).toMatchObject({ hookEventName: 'PreToolUse', permissionDecision: 'deny' });
    expect(output.permissionDecisionReason).toContain('BLACKLISTED:bl-deadbeef');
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
    writeDeploySchedulePage();
    const stateDir = mkdtempSync(join(tmpdir(), 'memory-write-guard-allow-'));
    try {
      const memoryDir = join(getOmcRoot(root, { OMC_STATE_DIR: stateDir }), 'memory');
      mkdirSync(memoryDir, { recursive: true });
      const [a, b] = [DEPLOY_PLAN, DEPLOY_SCHEDULE].map(text => createHash('sha256').update(text).digest('hex')).sort();
      writeFileSync(join(memoryDir, 'conflict-allowlist.json'), JSON.stringify([{ a, b, at: new Date().toISOString() }]));

      const output = run({
        tool_name: 'Write',
        tool_input: { file_path: memoryFile('a.md'), content: DEPLOY_PLAN },
      }, '1', { OMC_STATE_DIR: stateDir });

      expect(output).toBeNull();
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
      mkdirSync(join(copy, 'scripts', 'lib'), { recursive: true });
      copyFileSync(SCRIPT, join(copy, 'scripts', 'memory-write-guard.mjs'));
      copyFileSync(join(process.cwd(), 'scripts', 'lib', 'stdin.mjs'), join(copy, 'scripts', 'lib', 'stdin.mjs'));
      copyFileSync(join(process.cwd(), 'scripts', 'lib', 'windows-search.mjs'), join(copy, 'scripts', 'lib', 'windows-search.mjs'));

      const output = run({
        tool_name: 'Write',
        tool_input: { file_path: memoryFile('a.md'), content: 'Set api_key=abc for the deploy' },
      }, '1', {}, join(copy, 'scripts', 'memory-write-guard.mjs'));

      expect(output).toMatchObject({ permissionDecision: 'deny' });
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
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
});
