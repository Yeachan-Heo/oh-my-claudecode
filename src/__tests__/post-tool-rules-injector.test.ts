import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createRulesInjectorHook } from '../hooks/rules-injector/index.js';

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

it.each(['rules', 'directory'])('retains healthy context when %s processing throws', failing => {
  const root = mkdtempSync(join(tmpdir(), 'injector-error-'));
  try {
    const marker = join(root, 'committed');
    writeFileSync(join(root, 'package.json'), '{"type":"module"}');
    for (const [name, factory, body] of [
      ['rules-injector', 'createRulesInjectorHook', `
        stage(() => writeFileSync(${JSON.stringify(marker)}, 'saved'));
        ${failing === 'rules' ? 'throw Error("rules");' : 'return "healthy rules";'}`],
      ['directory-readme-injector', 'createDirectoryReadmeInjectorHook',
        failing === 'directory' ? 'throw Error("directory");' : 'return "healthy directory";'],
    ]) {
      const dir = join(root, 'dist', 'hooks', name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'index.js'), `
        import { writeFileSync } from 'node:fs';
        export const ${factory} = () => ({
          processToolExecution(tool, file, session, limit, measure, stage) { ${body} }
        });`);
    }
    const out = runHook({ cwd: root, tool_name: 'Read', tool_input: { file_path: 'a.js' } },
      { CLAUDE_PLUGIN_ROOT: root, OMC_UNTRUSTED_ENVELOPE: '0' });
    expect(out.hookSpecificOutput?.additionalContext).toBe(failing === 'rules' ? 'healthy directory' : 'healthy rules');
    expect(existsSync(marker)).toBe(failing === 'directory');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('quotes the complete skipped rule path including invisible characters in the root and filename', () => {
  const root = mkdtempSync(join(tmpdir(), 'rules-\u200b-'));
  try {
    const dir = join(root, '.claude', 'rules');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(root, 'package.json'), '{}');
    const rule = join(dir, 'style\u200b.md');
    writeFileSync(rule, '---\nalwaysApply: true\n---\n' + 'x'.repeat(9100));
    const out = runHook({ cwd: root, tool_name: 'Read', tool_input: { file_path: 'a.js' }, session_id: 'escaped' },
      { HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: join(root, 'config'), OMC_CONTEXT_TEXT_SANITIZE: '1' });
    expect(out.hookSpecificOutput?.additionalContext).toContain(JSON.stringify(realpathSync(rule)).replaceAll('\u200b', '\\u200b'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('delivers the fitting mirror once when the first rule header is too long', () => {
  const root = mkdtempSync(join(tmpdir(), 'rules-mirror-'));
  try {
    writeFileSync(join(root, 'package.json'), '{}');
    for (const [source, name] of [['.cursor', 'x'.repeat(120)], ['.claude', 'style']]) {
      const dir = join(root, source, 'rules');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${name}.md`), '---\nalwaysApply: true\n---\n' + 'a'.repeat(8900));
    }
    const input = { cwd: root, tool_name: 'Read', tool_input: { file_path: 'a.js' }, session_id: 'mirror' };
    const env = { HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: join(root, 'config'), OMC_UNTRUSTED_ENVELOPE: '0' };
    const text = runHook(input, env).hookSpecificOutput?.additionalContext;
    expect(text).toContain('style.md');
    expect(text).toContain('a'.repeat(8900));
    expect(runHook(input, env).hookSpecificOutput).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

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

it('packs sanitized rules within the registered Worker deadline and advances the cache', () => {
  const root = mkdtempSync(join(tmpdir(), 'rules-worker-'));
  try {
    const rules = join(root, '.claude', 'rules');
    mkdirSync(rules, { recursive: true });
    writeFileSync(join(root, '.git'), 'gitdir: placeholder');
    const file = join(root, 'target.ts');
    writeFileSync(file, '');
    for (let i = 0; i < 1000; i++) {
      writeFileSync(join(rules, `rule-${i}.md`), `---\nalwaysApply: true\n---\nInstruction ${i}.`);
    }
    const read = () => {
      const output = execFileSync(NODE, [join(REPO_ROOT, 'scripts', 'run.cjs'), SCRIPT_PATH], {
        cwd: root,
        input: JSON.stringify({ cwd: root, session_id: 'many-rules', tool_name: 'Read', tool_input: { file_path: file } }),
        encoding: 'utf8',
        env: {
          ...process.env, HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: join(root, 'config'),
          CLAUDE_PLUGIN_ROOT: REPO_ROOT, OMC_CONTEXT_TEXT_SANITIZE: '1',
        },
      });
      const text = JSON.parse(output).hookSpecificOutput.additionalContext;
      expect(text.length).toBeLessThanOrEqual(9000);
      expect(text).toContain('not injected');
      return text.match(/Instruction \d+\./g) as string[];
    };
    const first = read();
    expect(first.length).toBeGreaterThan(0);
    const second = read();
    expect(second.length).toBeGreaterThan(0);
    expect(second.some(rule => first.includes(rule))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 15000);

it('injects no rules for a file under node_modules and still injects for a project file', () => {
  const root = mkdtempSync(join(tmpdir(), 'rules-node-modules-'));
  try {
    writeFileSync(join(root, 'package.json'), '{"name":"app"}');
    mkdirSync(join(root, '.github'), { recursive: true });
    writeFileSync(join(root, '.github', 'copilot-instructions.md'), 'PROJECT RULE');
    mkdirSync(join(root, 'node_modules', 'x', '.github'), { recursive: true });
    writeFileSync(join(root, 'node_modules', 'x', 'package.json'), '{"name":"x"}');
    writeFileSync(join(root, 'node_modules', 'x', 'index.js'), 'module.exports = {};');
    writeFileSync(join(root, 'node_modules', 'x', '.github', 'copilot-instructions.md'), 'DEPENDENCY RULE');
    const env = { HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: join(root, 'config') };
    const read = (file: string) => runHook(
      { cwd: root, session_id: 'node-modules-rules', tool_name: 'Read', tool_input: { file_path: file } },
      env,
    );
    expect(read(join(root, 'node_modules', 'x', 'index.js')).hookSpecificOutput).toBeUndefined();
    expect(read(join(root, 'index.js')).hookSpecificOutput?.additionalContext).toContain('PROJECT RULE');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it('skips nested, case-variant, and symlinked node_modules paths', () => {
  const root = mkdtempSync(join(tmpdir(), 'rules-node-modules-edges-'));
  try {
    writeFileSync(join(root, 'package.json'), '{"name":"app"}');
    const writeDependency = (dir: string, rule: string) => {
      mkdirSync(join(dir, '.github'), { recursive: true });
      writeFileSync(join(dir, 'package.json'), '{"name":"dep"}');
      writeFileSync(join(dir, 'index.js'), 'module.exports = {};');
      writeFileSync(join(dir, '.github', 'copilot-instructions.md'), rule);
    };
    const dependency = join(root, 'node_modules', 'x');
    writeDependency(dependency, 'DEPENDENCY RULE');
    const nested = join(dependency, 'node_modules', 'y');
    writeDependency(nested, 'NESTED DEPENDENCY RULE');
    const upper = join(root, 'Node_Modules', 'pkg');
    writeDependency(upper, 'UPPER DEPENDENCY RULE');
    const link = join(root, 'src', 'linked');
    mkdirSync(join(root, 'src'), { recursive: true });
    if (process.platform === 'win32') symlinkSync(dependency, link, 'junction');
    else symlinkSync(dependency, link);
    const env = { HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: join(root, 'config') };
    const read = (file: string) => runHook(
      { cwd: root, session_id: 'node-modules-edges', tool_name: 'Read', tool_input: { file_path: file } },
      env,
    );
    for (const file of [join(dependency, 'index.js'), join(nested, 'index.js'), join(upper, 'index.js'), join(link, 'index.js')]) {
      expect(read(file).hookSpecificOutput).toBeUndefined();
    }
    expect(createRulesInjectorHook(root).getRulesForFile(join(link, 'index.js'))).toEqual([]);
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
