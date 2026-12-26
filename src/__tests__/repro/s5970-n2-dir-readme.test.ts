import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDirectoryReadmeInjectorHook } from '../../hooks/directory-readme-injector/index.js';

const SECRET = 'S5970-OUTSIDE-SECRET-README';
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

function projectWithSrc(): string {
  const project = tmp('s5970-project-');
  mkdirSync(join(project, 'src'));
  return project;
}

describe('directory README injector: context files reached through symlinks', () => {
  it('[D05132] README.md symlinked to a file outside the project does not inject the target content', () => {
    const outsideFile = join(tmp('s5970-outside-'), 'secret.md');
    writeFileSync(outsideFile, `${SECRET}\n`);
    const project = projectWithSrc();
    symlinkSync(outsideFile, join(project, 'README.md'));

    const hook = createDirectoryReadmeInjectorHook(project);
    const injected = hook.processToolExecution('Read', join(project, 'src', 'index.ts'), 'sess-d05132-readme');

    expect(injected).not.toContain(SECRET);
  });

  it('[D05132] AGENTS.md symlinked to a file outside the project does not inject the target content', () => {
    const outsideFile = join(tmp('s5970-outside-'), 'secret-agents.md');
    writeFileSync(outsideFile, `${SECRET}\n`);
    const project = projectWithSrc();
    symlinkSync(outsideFile, join(project, 'AGENTS.md'));

    const hook = createDirectoryReadmeInjectorHook(project);
    const injected = hook.processToolExecution('Read', join(project, 'src', 'index.ts'), 'sess-d05132-agents');

    expect(injected).not.toContain(SECRET);
  });

  it('[D05132] control: a regular README.md inside the project is still injected', () => {
    const project = projectWithSrc();
    writeFileSync(join(project, 'README.md'), 'S5970-INSIDE-README-OK\n');

    const hook = createDirectoryReadmeInjectorHook(project);
    const injected = hook.processToolExecution('Read', join(project, 'src', 'index.ts'), 'sess-d05132-control');

    expect(injected).toContain('S5970-INSIDE-README-OK');
  });
});
