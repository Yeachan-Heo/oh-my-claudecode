import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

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

  function run(payload: unknown, guard = '1', extraEnv: NodeJS.ProcessEnv = {}) {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), ...extraEnv };
    if (guard === '1') env.OMC_MEMORY_GUARD = '1';
    else delete env.OMC_MEMORY_GUARD;
    const stdout = execFileSync(process.execPath, [SCRIPT], {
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

    const output = run({
      tool_name: 'Write',
      tool_input: { file_path: memoryFile('a.md'), content: DEPLOY_PLAN },
    });

    expect(output).toMatchObject({ permissionDecision: 'ask' });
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
