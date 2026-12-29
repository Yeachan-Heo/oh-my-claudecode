import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRulesInjectorHook } from '../../hooks/rules-injector/index.js';

const SECRET = 'S5970-OUTSIDE-SECRET-COPILOT';
const roots: string[] = [];

function tmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

beforeEach(() => {
  vi.stubEnv('HOME', tmp('s5970-home-'));
  vi.stubEnv('CLAUDE_CONFIG_DIR', tmp('s5970-claude-'));
  vi.stubEnv('OMC_STATE_DIR', tmp('s5970-state-'));
});

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A git project (the .git marker makes it the rules project root) with a source file to read. */
function gitProjectWithSrc(): string {
  const project = tmp('s5970-project-');
  mkdirSync(join(project, '.git'));
  mkdirSync(join(project, '.github'));
  mkdirSync(join(project, 'src'));
  return project;
}

describe('rules injector: copilot-instructions.md reached through a symlink', () => {
  it('[D05357] copilot-instructions.md symlinked to a file outside the project does not inject the target content', () => {
    const outsideFile = join(tmp('s5970-outside-'), 'credentials.md');
    writeFileSync(outsideFile, `${SECRET}\n`);
    const project = gitProjectWithSrc();
    symlinkSync(outsideFile, join(project, '.github', 'copilot-instructions.md'));

    const hook = createRulesInjectorHook(project);
    const injected = hook.processToolExecution('Read', join(project, 'src', 'index.ts'), 'sess-d05357');

    expect(injected).not.toContain(SECRET);
  });

  it('[D05357] control: a regular copilot-instructions.md inside the project is injected', () => {
    const project = gitProjectWithSrc();
    writeFileSync(join(project, '.github', 'copilot-instructions.md'), 'S5970-INSIDE-COPILOT-OK\n');

    const hook = createRulesInjectorHook(project);
    const injected = hook.processToolExecution('Read', join(project, 'src', 'index.ts'), 'sess-d05357-control');

    expect(injected).toContain('S5970-INSIDE-COPILOT-OK');
  });
});
