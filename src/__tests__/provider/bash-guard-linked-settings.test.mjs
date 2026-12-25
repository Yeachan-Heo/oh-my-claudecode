/* global process, URL */
// Linked settings file (scripts/provider/provider-bash-guard.cjs): settings.json in a config directory is a symbolic link to a file
// elsewhere. A write to that real target is denied, through the file tools and through a Bash redirect. POSIX only (symbolic links).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, URL } from 'node:url';

const require = createRequire(import.meta.url);
const guard = require(fileURLToPath(new URL('../../../scripts/provider/provider-bash-guard.cjs', import.meta.url)));

const root = realpathSync(mkdtempSync(join(tmpdir(), 'bash-guard-linked-')));
const configDir = join(root, 'config');
const dotfiles = join(root, 'dotfiles');
const target = join(dotfiles, 'settings.json');
mkdirSync(configDir, { recursive: true });
mkdirSync(dotfiles, { recursive: true });
writeFileSync(target, '{}\n');
symlinkSync(target, join(configDir, 'settings.json'));
const env = { OMC_PROVIDER: 'acme', CLAUDE_CONFIG_DIR: configDir };
const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
// The supervision check reads the process environment, not the answer's env, so the config directory is set there too.
beforeAll(() => { process.env.CLAUDE_CONFIG_DIR = configDir; });

const denied = (r) => r?.hookSpecificOutput?.permissionDecision === 'deny';
const reasonOf = (r) => r?.hookSpecificOutput?.permissionDecisionReason ?? '';

afterAll(() => {
  if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('bash guard: write to the target of a linked settings file', () => {
  it('writesSupervision is true for the real target of the link', () => {
    expect(guard.writesSupervision(target)).toBe(true);
  });

  it('a Write tool call to the real target is denied as a write to the supervision configuration', () => {
    const answer = guard.guardResponse({ tool_name: 'Write', tool_input: { file_path: target, content: '{}' } }, env);
    expect(denied(answer)).toBe(true);
    expect(reasonOf(answer)).toMatch(/supervision configuration/);
  });

  it('a Bash redirect into the real target is denied', () => {
    const answer = guard.guardResponse({ tool_name: 'Bash', tool_input: { command: `echo '{}' > ${target}` } }, env);
    expect(denied(answer)).toBe(true);
  });
});
