/**
 * TDD guard hardening: the path of a write tool (Write, Edit, ...) is literal, so brackets and braces in its directory names are part of the
 * name. A Bash word is matched as a glob, so a glob that could name a guard file stays refused.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tddStateTarget } from '../../scripts/lib/tdd-guard.mjs';

let root: string;
let ws: string;
let stateRoot: string;
let rulesDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'tdd-guard-literal-'));
  // The project directory ws holds the state root .omc, so a bracketed directory of ws lies above the guard files.
  ws = join(root, 'ws');
  stateRoot = join(ws, '.omc');
  rulesDir = join(stateRoot, 'tdd-guard');
  mkdirSync(join(stateRoot, 'state'), { recursive: true });
  mkdirSync(rulesDir, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** The guard target of one tool call in the project ws, or null when the hardening lets it through. */
function guardTarget(toolName: string, input: Record<string, string>) {
  return tddStateTarget(toolName, { tool_input: input }, ws, { rulesDir, stateRoot });
}

describe('TDD guard hardening: paths of write tools are literal', () => {
  it('a Write or an Edit under a bracketed or braced directory above .omc passes, while the guard files and Bash globs stay refused', () => {
    expect(guardTarget('Write', { file_path: join(ws, '[locale]', 'page.tsx') }), 'Write under [locale]').toBeNull();
    expect(guardTarget('Edit', { file_path: join(ws, '{{cookiecutter.project_slug}}', 'README.md') }), 'Edit under {{...}}').toBeNull();
    expect(guardTarget('Write', { file_path: join(stateRoot, 'state', 'tdd-guard.json') }), 'the session state file').not.toBeNull();
    expect(tddStateTarget('Bash', { tool_input: { command: 'rm -rf .omc/tdd-g*' } }, ws, { rulesDir, stateRoot }), 'Bash glob over the rules').not.toBeNull();
  });
});
