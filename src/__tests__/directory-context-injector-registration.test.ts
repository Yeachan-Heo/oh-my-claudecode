/**
 * Registration contract for the PostToolUse directory-context injector (issue #4006).
 *
 * The injector implementation shipped for two releases while being registered
 * nowhere, so no install ever ran it: `deepinit` wrote nested AGENTS.md files
 * that nothing read. These tests pin the wiring, not the walking logic (which
 * directory-context-injector.test.ts already covers).
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { TRACKED_TOOLS as DIRECTORY_TRACKED_TOOLS } from '../hooks/directory-readme-injector/constants.js';
import { TRACKED_TOOLS as RULES_TRACKED_TOOLS } from '../hooks/rules-injector/constants.js';

const REPO_ROOT = resolve(__dirname, '..', '..');
const SCRIPT_NAME = 'post-tool-directory-context-injector.mjs';
const DIRECTORY_MODULE_PATH = join(REPO_ROOT, 'scripts', SCRIPT_NAME);
const RULES_HANDLER_PATH = join(REPO_ROOT, 'scripts', 'post-tool-rules-injector.mjs');
const DIST_HOOK = join(REPO_ROOT, 'dist', 'hooks', 'directory-readme-injector', 'index.js');

interface HookCommand { type: string; command: string; args?: string[]; timeout?: number }

function hookText(hook: HookCommand): string {
  return [hook.command, ...(hook.args ?? [])].join(' ');
}
interface HookGroup { matcher: string; hooks: HookCommand[] }

function postToolUseCommands(): string[] {
  const config = JSON.parse(readFileSync(join(REPO_ROOT, 'hooks', 'hooks.json'), 'utf-8')) as {
    hooks: Record<string, HookGroup[]>;
  };
  return (config.hooks.PostToolUse ?? []).flatMap((group) => group.hooks.map((hook) => hookText(hook)));
}

function runInjector(payload: unknown, env: Record<string, string> = {}): Record<string, unknown> {
  const stdout = execFileSync(process.execPath, [RULES_HANDLER_PATH], {
    input: JSON.stringify(payload),
    encoding: 'utf-8',
    env: { ...process.env, CLAUDE_PLUGIN_ROOT: REPO_ROOT, ...env },
  });
  return JSON.parse(stdout.trim()) as Record<string, unknown>;
}

describe('PostToolUse directory-context injector registration (issue #4006)', () => {
  it('delivers nested AGENTS.md through the registered PostToolUse rules handler', () => {
    const commands = postToolUseCommands();
    expect(commands.some((command) => command.includes('post-tool-rules-injector.mjs'))).toBe(true);
    expect(commands.some((command) => command.includes(SCRIPT_NAME))).toBe(false);
  });

  it('scopes the file injectors to the tools they track so other tool calls skip the launch', () => {
    const config = JSON.parse(readFileSync(join(REPO_ROOT, 'hooks', 'hooks.json'), 'utf-8')) as {
      hooks: Record<string, HookGroup[]>;
    };
    const groups = (script: string) =>
      (config.hooks.PostToolUse ?? []).filter((group) => group.hooks.some((hook) => hookText(hook).includes(script)));
    const matcherTools = (script: string) =>
      groups(script).flatMap((group) => group.matcher.split('|')).sort();
    // Claude Code matches a `|` list case-sensitively against tool_name, while the hooks lowercase it.
    const claudeToolNames: Record<string, string> = { read: 'Read', write: 'Write', edit: 'Edit', multiedit: 'MultiEdit' };
    const expectedTools = (tracked: readonly string[]) => tracked.map((tool) => claudeToolNames[tool]).sort();

    // A wildcard matcher would launch the handler for tools whose processToolExecution() is a guaranteed no-op.
    expect(groups('post-tool-rules-injector.mjs').map((group) => group.matcher)).not.toContain('*');
    // The handler runs the directory context in-process, so its matcher must cover the directory tools too.
    expect(matcherTools('post-tool-rules-injector.mjs')).toEqual(expect.arrayContaining(expectedTools(DIRECTORY_TRACKED_TOOLS)));
    expect(matcherTools('post-tool-rules-injector.mjs')).toEqual(expectedTools(RULES_TRACKED_TOOLS));
  });

  it('loads the hook from the built dist path the build emits', () => {
    const source = readFileSync(DIRECTORY_MODULE_PATH, 'utf-8');
    expect(source).toContain("'dist', 'hooks', 'directory-readme-injector', 'index.js'");
    expect(source).toContain('createDirectoryReadmeInjectorHook');
  });

  it('continues without context when stdin is empty', () => {
    expect(runInjector('')).toEqual({ continue: true });
  });

  it('honors DISABLE_OMC and the post-tool-use skip token', () => {
    const payload = {
      tool_name: 'Read',
      tool_input: { file_path: join(REPO_ROOT, 'package.json') },
      session_id: 'kill-switch',
      cwd: REPO_ROOT,
    };
    expect(runInjector(payload, { DISABLE_OMC: '1' })).toEqual({ continue: true });
    expect(runInjector(payload, { OMC_SKIP_HOOKS: 'post-tool-use' })).toEqual({ continue: true });
  });

  it.skipIf(!existsSync(DIST_HOOK))('injects a nested AGENTS.md for a tracked tool call', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'omc-injector-e2e-'));
    try {
      mkdirSync(join(projectRoot, 'src', 'nested'), { recursive: true });
      writeFileSync(join(projectRoot, 'src', 'nested', 'AGENTS.md'), '# nested\n\nNESTED-AGENTS-TOKEN\n');
      writeFileSync(join(projectRoot, 'src', 'nested', 'code.ts'), 'export {};\n');

      const result = runInjector({
        tool_name: 'Read',
        tool_input: { file_path: join(projectRoot, 'src', 'nested', 'code.ts') },
        session_id: `e2e-${Date.now()}`,
        cwd: projectRoot,
      });

      expect(result.continue).toBe(true);
      const output = result.hookSpecificOutput as { hookEventName: string; additionalContext: string };
      expect(output.hookEventName).toBe('PostToolUse');
      expect(output.additionalContext).toContain('NESTED-AGENTS-TOKEN');
      expect(output.additionalContext).toContain('[Project AGENTS:');
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it.skipIf(!existsSync(DIST_HOOK))('leaves a context file that does not fit the output limit out, names its path, and does not mark it', () => {
    const projectRoot = mkdtempSync(join(tmpdir(), 'omc-injector-cap-'));
    try {
      mkdirSync(join(projectRoot, 'src', 'nested'), { recursive: true });
      const agentsPath = join(projectRoot, 'src', 'nested', 'AGENTS.md');
      writeFileSync(agentsPath, `# nested\n\n${'LONG-AGENTS-LINE\n'.repeat(1500)}`);
      writeFileSync(join(projectRoot, 'src', 'nested', 'code.ts'), 'export {};\n');

      const payload = {
        tool_name: 'Read',
        tool_input: { file_path: join(projectRoot, 'src', 'nested', 'code.ts') },
        session_id: `cap-${Date.now()}`,
        cwd: projectRoot,
      };
      const additionalContextOf = (): string => {
        const result = execFileSync(process.execPath, [RULES_HANDLER_PATH], {
          input: JSON.stringify(payload),
          encoding: 'utf-8',
          env: { ...process.env, CLAUDE_PLUGIN_ROOT: REPO_ROOT },
        });
        const output = JSON.parse(result.trim()) as { hookSpecificOutput?: { additionalContext: string } };
        return output.hookSpecificOutput?.additionalContext ?? '';
      };

      // The second call still names the file: a file that did not fit was not marked as injected.
      for (const context of [additionalContextOf(), additionalContextOf()]) {
        expect(context).not.toContain('LONG-AGENTS-LINE');
        expect(context).toContain(agentsPath);
        expect(context.length).toBeLessThanOrEqual(10_000);
      }
    } finally {
      rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});
