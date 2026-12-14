import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { describe, expect, it } from 'vitest';

const NODE = process.execPath;
const REPO_ROOT = resolve(join(__dirname, '..', '..'));
const SCRIPT_PATH = join(REPO_ROOT, 'scripts', 'post-tool-rules-injector.mjs');
const ISOLATED_CONFIG_DIR = join(tmpdir(), 'omc-issue-3956-no-global-rules');

function runHook(input: Record<string, unknown>, extraEnv?: Record<string, string>) {
  const raw = execFileSync(NODE, [SCRIPT_PATH], {
    input: JSON.stringify(input),
    encoding: 'utf-8',
    env: {
      ...process.env,
      CLAUDE_PLUGIN_ROOT: REPO_ROOT,
      CLAUDE_CONFIG_DIR: ISOLATED_CONFIG_DIR,
      NODE_ENV: 'test',
      ...extraEnv,
    },
    timeout: 15000,
  }).trim();

  return JSON.parse(raw) as {
    continue: boolean;
    hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
  };
}

it('retries undelivered rules after termination during directory I/O', () => {
  const root = mkdtempSync(join(tmpdir(), 'rules-retry-'));
  try {
    const file = join(root, 'README.md');
    const preload = join(root, 'interrupt.cjs');
    mkdirSync(join(root, '.claude', 'rules'), { recursive: true });
    writeFileSync(join(root, '.git'), 'gitdir: placeholder');
    writeFileSync(join(root, '.claude', 'rules', 'style.md'), '---\nalwaysApply: true\n---\nRetry this rule.');
    writeFileSync(file, 'Directory content');
    // Simulate deadline termination at the read, without relying on wall-clock timing.
    writeFileSync(preload, `
      const fs = require('node:fs');
      const read = fs.readFileSync;
      fs.readFileSync = function(path, ...args) {
        if (path === ${JSON.stringify(file)}) process.exit(42);
        return read(path, ...args);
      };
      require('node:module').syncBuiltinESMExports();
    `);
    const input = { cwd: root, tool_name: 'Read', tool_input: { file_path: file }, session_id: 'retry' };
    const env = { HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: join(root, 'config') };
    expect(() => runHook(input, { ...env, NODE_OPTIONS: `--require="${preload}"` }))
      .toThrow(expect.objectContaining({ status: 42 }));
    expect(runHook(input, env).hookSpecificOutput?.additionalContext).toContain('Retry this rule.');
    expect(runHook(input, env).hookSpecificOutput).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('post-tool-rules-injector.mjs skip guards (DISABLE_OMC / OMC_SKIP_HOOKS)', () => {
  // A payload with a file_path drives the hook into its rules-processing path, so a
  // hook that ignores the kill switch would NOT emit the bare `{ continue: true }`
  // that a guarded short-circuit produces.
  const INPUT = {
    tool_name: 'Read',
    tool_input: { file_path: 'README.md' },
    session_id: 'abc',
  };

  function expectSkipped(extraEnv: Record<string, string>) {
    // Guarded hooks short-circuit before any processing with a bare continue.
    expect(runHook(INPUT, extraEnv)).toEqual({ continue: true });
  }

  function expectInjectedContext(extraEnv: Record<string, string>) {
    const root = mkdtempSync(join(tmpdir(), 'post-tool-rules-injector-'));
    const home = join(root, 'home');
    const filePath = join(root, 'README.md');
    mkdirSync(join(root, '.claude', 'rules'), { recursive: true });
    mkdirSync(home, { recursive: true });
    writeFileSync(join(root, '.git'), 'gitdir: placeholder');
    writeFileSync(join(root, '.claude', 'rules', 'style.md'), '---\nalwaysApply: true\n---\nUse this rule.');
    writeFileSync(filePath, '# fixture');

    try {
      expect(runHook(
        {
          cwd: root,
          tool_name: 'Read',
          tool_input: { file_path: filePath },
          session_id: 'issue-3956-rules',
        },
        {
          HOME: home,
          USERPROFILE: home,
          CLAUDE_CONFIG_DIR: join(root, 'config'),
          ...extraEnv,
        },
      )).toEqual({
        continue: true,
        hookSpecificOutput: {
          hookEventName: 'PostToolUse',
          additionalContext: expect.stringContaining('Use this rule.'),
        },
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }

  it('does not reserve notice space for unrelated or already injected rules', () => {
    const root = mkdtempSync(join(tmpdir(), 'rules-budget-'));
    try {
      const rules = join(root, '.claude', 'rules');
      mkdirSync(rules, { recursive: true });
      mkdirSync(join(root, '.git'));
      const file = join(root, 'example.ts');
      writeFileSync(file, '');
      const run = () => runHook({
        cwd: root, tool_name: 'Read', tool_input: { file_path: file }, session_id: 'rules-budget',
      }, {
        HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: join(root, 'config'),
        DISABLE_OMC: '', OMC_SKIP_HOOKS: '',
      }).hookSpecificOutput?.additionalContext;
      for (let i = 0; i < 100; i++) {
        writeFileSync(join(rules, `${'x'.repeat(80)}-${i}.md`), `---\nglobs: "**/*.py"\n---\nPython ${i}`);
      }
      writeFileSync(join(rules, 'style.md'), '---\nalwaysApply: true\n---\nUse this rule.');
      expect(run()).toContain('Use this rule.');
      expect(run()).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('no-ops when DISABLE_OMC=1', () => {
    expectSkipped({ DISABLE_OMC: '1', OMC_SKIP_HOOKS: '' });
  });

  it('no-ops when DISABLE_OMC=true', () => {
    expectSkipped({ DISABLE_OMC: 'true', OMC_SKIP_HOOKS: '' });
  });

  it('no-ops when OMC_SKIP_HOOKS contains the post-tool-use event token', () => {
    expectSkipped({ DISABLE_OMC: '', OMC_SKIP_HOOKS: 'post-tool-use' });
  });

  it('honors whitespace and commas in OMC_SKIP_HOOKS', () => {
    expectSkipped({ DISABLE_OMC: '', OMC_SKIP_HOOKS: ' keyword-detector , post-tool-use ' });
  });

  it('preserves context without unsupported response fields when processing is enabled', () => {
    expectInjectedContext({ DISABLE_OMC: '', OMC_SKIP_HOOKS: '' });
  });

  it('preserves context when OMC_SKIP_HOOKS has an unrelated token', () => {
    expectInjectedContext({ DISABLE_OMC: '', OMC_SKIP_HOOKS: 'keyword-detector' });
  });

  it('preserves context when DISABLE_OMC=false', () => {
    expectInjectedContext({ DISABLE_OMC: 'false', OMC_SKIP_HOOKS: '' });
  });
});
