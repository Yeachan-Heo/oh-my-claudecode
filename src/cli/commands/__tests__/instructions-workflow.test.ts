import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { instructionsInstallWorkflowCommand } from '../instructions.js';
import { captureLogger, createSandbox, type Sandbox } from '../../../lib/instructions/__tests__/helpers.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(__dirname, '..', '..', '..', '..');
const TEMPLATE = join(REPO_ROOT, 'templates', 'github', 'omc-instructions-closed.yml');

describe('closed-PR workflow template', () => {
  const text = readFileSync(TEMPLATE, 'utf8');
  const lines = text.split('\n');

  it('never uses pull_request_target', () => {
    expect(text).not.toContain('pull_request_target');
  });

  it('runs only when a pull request is closed', () => {
    expect(text).toMatch(/^\s+types: \[closed\]$/m);
    expect(text).not.toMatch(/synchronize|opened|reopened/);
  });

  it('grants pull-requests: write and nothing else', () => {
    const permissions = lines.filter((line) => /^\s+[a-z-]+: (read|write|none)$/.test(line));
    expect(permissions.map((line) => line.trim())).toEqual(['pull-requests: write']);
    expect(text).not.toMatch(/write-all|read-all/);
  });

  it('pins every uses: line to a 40-character commit SHA', () => {
    for (const line of lines.filter((candidate) => /^\s*(- )?uses:/.test(candidate))) {
      expect(line, line).toMatch(/@[0-9a-f]{40}(\s|$)/);
    }
  });

  it('passes event values through env, never inside a script', () => {
    for (const line of lines.filter((candidate) => candidate.includes('${{ github.event'))) {
      expect(line, line).toMatch(/^\s+[A-Z_]+: \$\{\{ github\.event\./);
    }
  });

  it('records a decline only for a person who closed the PR', () => {
    expect(text).toContain("github.event.sender.type == 'User'");
    expect(text).toContain('<!-- omc-instructions:declined');
  });
});

describe('omc instructions install-workflow', () => {
  let sandbox: Sandbox;

  beforeEach(() => {
    sandbox = createSandbox();
  });

  afterEach(() => {
    sandbox.cleanup();
  });

  it('writes the template to .github/workflows and refuses to overwrite a different file', () => {
    const target = join(sandbox.root, '.github', 'workflows', 'omc-instructions-closed.yml');
    const logger = captureLogger();

    expect(instructionsInstallWorkflowCommand({ cwd: sandbox.root }, logger)).toBe(0);
    expect(readFileSync(target, 'utf8')).toBe(readFileSync(TEMPLATE, 'utf8'));
    expect(instructionsInstallWorkflowCommand({ cwd: sandbox.root }, logger)).toBe(0);

    writeFileSync(target, 'name: someone else\n');
    expect(instructionsInstallWorkflowCommand({ cwd: sandbox.root }, logger)).toBe(2);
    expect(readFileSync(target, 'utf8')).toBe('name: someone else\n');
    expect(existsSync(target)).toBe(true);
    expect(logger.errors.join('\n')).toMatch(/already exists/);
  });
});
