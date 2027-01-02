import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { join, sep } from 'path';
import { teamStateRoot } from '../state-paths.js';
import {
  getContract,
  buildLaunchArgs,
  buildWorkerArgv,
  getWorkerEnv,
  parseCliOutput,
  isPromptModeAgent,
  getPromptModeArgs,
  isHeadlessSupportedOnPlatform,
  validateCliAvailable,
  isCliAvailable,
  shouldLoadShellRc,
  resolveCliBinaryPath,
  clearResolvedPathCache,
  validateCliBinaryPath,
  resolveClaudeWorkerModel,
  resolveDefaultWorkerModel,
  _testInternals,
  buildValidatedWorkerLaunchDescriptor,
  validateWorkerLaunchDescriptor,
  withLaunchSettings,
  LaunchSettingsError,
  recordableLaunchEnv,
  buildAcpWorkerLaunchDescriptor,
} from '../model-contract.js';
import { buildContainerRunArgv } from '../container-launch.js';
import { cliHomeEnv } from '../stage-router.js';
import { BUILTIN_EXTERNAL_MODEL_DEFAULTS } from '../../config/models.js';
import { findWindowsCommand } from '../../../scripts/lib/windows-shim.mjs';
import type { CliAgentType, WorkerLaunchConfig } from '../model-contract.js';
import type { BuiltinAgentType } from '../providers.js';
import type { WorkerLaunchDescriptor } from '../types.js';

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    spawnSync: vi.fn(actual.spawnSync),
  };
});

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    existsSync: vi.fn(actual.existsSync),
    realpathSync: vi.fn(actual.realpathSync),
  };
});

vi.mock('../../../scripts/lib/windows-shim.mjs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../scripts/lib/windows-shim.mjs')>();
  return {
    ...actual,
    findWindowsCommand: vi.fn(actual.findWindowsCommand),
  };
});

function setProcessPlatform(platform: NodeJS.Platform): () => void {
  const originalPlatform = process.platform;
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  return () => {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  };
}

/** A fake Windows disk: every path exists except one mangled by the console code page (U+FFFD). Returns the restore. */
function stubWindowsDisk(): () => void {
  const mockExistsSync = vi.mocked(existsSync);
  mockExistsSync.mockImplementation((path) => !String(path).includes('\uFFFD'));
  return () => mockExistsSync.mockRestore();
}

function withAnthropicApiKey(value: string | undefined, fn: () => void): void {
  const original = process.env.ANTHROPIC_API_KEY;
  if (value === undefined) {
    delete process.env.ANTHROPIC_API_KEY;
  } else {
    process.env.ANTHROPIC_API_KEY = value;
  }
  try {
    fn();
  } finally {
    if (original === undefined) {
      delete process.env.ANTHROPIC_API_KEY;
    } else {
      process.env.ANTHROPIC_API_KEY = original;
    }
  }
}

function countArg(args: string[], expected: string): number {
  return args.filter(arg => arg === expected).length;
}

describe('model-contract', () => {
  describe('backward-compat API shims', () => {
    it('shouldLoadShellRc returns false for non-interactive compatibility mode', () => {
      expect(shouldLoadShellRc()).toBe(false);
    });

    it('resolveCliBinaryPath resolves and caches paths', () => {
      const mockSpawnSync = vi.mocked(spawnSync);
      mockSpawnSync.mockReturnValue({ status: 0, stdout: '/usr/local/bin/claude\n', stderr: '', pid: 0, output: [], signal: null });

      clearResolvedPathCache();
      expect(resolveCliBinaryPath('claude')).toBe('/usr/local/bin/claude');
      expect(resolveCliBinaryPath('claude')).toBe('/usr/local/bin/claude');
      expect(mockSpawnSync).toHaveBeenCalledTimes(1);
      clearResolvedPathCache();
    });

    it('resolveCliBinaryPath selects the PATHEXT candidate over an npm extensionless shim on win32', () => {
      const mockSpawnSync = vi.mocked(spawnSync);
      const restorePlatform = setProcessPlatform('win32');
      const restoreDisk = stubWindowsDisk();
      vi.stubEnv('PATHEXT', '.COM;.EXE;.BAT;.CMD');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      mockSpawnSync.mockReturnValue({
        status: 0,
        stdout: 'C:\\Users\\dev\\AppData\\Roaming\\npm\\codex\r\nC:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd\r\n',
        stderr: '', pid: 0, output: [], signal: null,
      } as any);
      try {
        clearResolvedPathCache();
        expect(resolveCliBinaryPath('codex')).toBe('C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd');
      } finally {
        clearResolvedPathCache();
        warn.mockRestore();
        vi.unstubAllEnvs();
        restoreDisk();
        restorePlatform();
        mockSpawnSync.mockRestore();
      }
    });

    it('resolveCliBinaryPath rejects unsafe names and paths', () => {
      const mockSpawnSync = vi.mocked(spawnSync);
      expect(() => resolveCliBinaryPath('../evil')).toThrow('Invalid CLI binary name');

      mockSpawnSync.mockReturnValue({ status: 0, stdout: '/tmp/evil/claude\n', stderr: '', pid: 0, output: [], signal: null });
      clearResolvedPathCache();
      expect(() => resolveCliBinaryPath('claude')).toThrow('untrusted location');
      clearResolvedPathCache();
      mockSpawnSync.mockRestore();
    });

    it('resolveCliBinaryPath takes a name pattern from the caller, and the default still refuses g++', () => {
      const mockSpawnSync = vi.mocked(spawnSync);
      mockSpawnSync.mockReturnValue({ status: 0, stdout: '/usr/local/bin/g++\n', stderr: '', pid: 0, output: [], signal: null });

      clearResolvedPathCache();
      expect(() => resolveCliBinaryPath('g++')).toThrow('Invalid CLI binary name');
      expect(resolveCliBinaryPath('g++', { namePattern: /^[A-Za-z0-9._+-]+$/ })).toBe('/usr/local/bin/g++');
      clearResolvedPathCache();
    });

    it('resolveCliBinaryPath rejects a PATH entry that symlinks into /tmp', () => {
      const mockSpawnSync = vi.mocked(spawnSync);
      const mockRealpath = vi.mocked(realpathSync);
      // Trusted-looking PATH entry whose link target sits in /tmp; realpath is mocked so no files are created.
      mockSpawnSync.mockReturnValue({ status: 0, stdout: '/usr/local/bin/claude\n', stderr: '', pid: 0, output: [], signal: null });
      mockRealpath.mockReturnValueOnce('/tmp/omc-untrusted-target/claude' as any);
      try {
        clearResolvedPathCache();
        expect(() => resolveCliBinaryPath('claude')).toThrow('untrusted location');
      } finally {
        clearResolvedPathCache();
        mockSpawnSync.mockRestore();
        mockRealpath.mockRestore();
      }
    });

    it('validateCliBinaryPath returns compatibility result object', () => {
      const mockSpawnSync = vi.mocked(spawnSync);
      mockSpawnSync.mockReturnValue({ status: 0, stdout: '/usr/local/bin/claude\n', stderr: '', pid: 0, output: [], signal: null });

      clearResolvedPathCache();
      expect(validateCliBinaryPath('claude')).toEqual({
        valid: true,
        binary: 'claude',
        resolvedPath: '/usr/local/bin/claude',
      });

      mockSpawnSync.mockReturnValue({ status: 1, stdout: '', stderr: 'not found', pid: 0, output: [], signal: null });
      clearResolvedPathCache();
      const invalid = validateCliBinaryPath('missing-cli');
      expect(invalid.valid).toBe(false);
      expect(invalid.binary).toBe('missing-cli');
      expect(invalid.reason).toContain('not found in PATH');
      clearResolvedPathCache();
      mockSpawnSync.mockRestore();
    });

    it('exposes compatibility test internals for path policy', () => {
      expect(_testInternals.UNTRUSTED_PATH_PATTERNS.some(p => p.test('/tmp/evil'))).toBe(true);
      expect(_testInternals.UNTRUSTED_PATH_PATTERNS.some(p => p.test('/private/tmp/evil'))).toBe(true);
      expect(_testInternals.UNTRUSTED_PATH_PATTERNS.some(p => p.test('/private/var/tmp/evil'))).toBe(true);
      expect(_testInternals.UNTRUSTED_PATH_PATTERNS.some(p => p.test('/usr/local/bin/claude'))).toBe(false);
      const prefixes = _testInternals.getTrustedPrefixes();
      expect(prefixes).toContain('/usr/local/bin');
      expect(prefixes).toContain('/usr/bin');
    });

    it('isTrustedPrefix enforces directory boundaries (no sibling-prefix bypass)', () => {
      const origHome = process.env.HOME;
      process.env.HOME = '/home/tester';
      try {
        const { isTrustedPrefix } = _testInternals;
        // exact trusted dir + true descendants are trusted
        expect(isTrustedPrefix('/usr/bin')).toBe(true);
        expect(isTrustedPrefix('/usr/bin/codex')).toBe(true);
        expect(isTrustedPrefix('/usr/local/bin/claude')).toBe(true);
        expect(isTrustedPrefix('/opt/homebrew/bin/gemini')).toBe(true);
        expect(isTrustedPrefix('/home/tester/.local/bin/cli')).toBe(true);
        // siblings whose name merely begins with a trusted prefix are NOT trusted
        expect(isTrustedPrefix('/usr/bin-malicious/cli')).toBe(false);
        expect(isTrustedPrefix('/home/tester/.local/bin-evil/cli')).toBe(false);
        expect(isTrustedPrefix('/opt/homebrew-evil/x')).toBe(false);
        expect(isTrustedPrefix('/home/tester/Downloads/cli')).toBe(false);
        // custom trusted dirs (OMC_TRUSTED_CLI_DIRS) get the same boundary check
        const origCustom = process.env.OMC_TRUSTED_CLI_DIRS;
        process.env.OMC_TRUSTED_CLI_DIRS = '/opt/mybins';
        try {
          expect(isTrustedPrefix('/opt/mybins/grok')).toBe(true);
          expect(isTrustedPrefix('/opt/mybins-evil/grok')).toBe(false);
        } finally {
          if (origCustom === undefined) delete process.env.OMC_TRUSTED_CLI_DIRS;
          else process.env.OMC_TRUSTED_CLI_DIRS = origCustom;
        }
      } finally {
        if (origHome === undefined) delete process.env.HOME;
        else process.env.HOME = origHome;
      }
    });
  });
  describe('getContract', () => {
    it('returns contract for claude', () => {
      const c = getContract('claude');
      expect(c.agentType).toBe('claude');
      expect(c.binary).toBe('claude');
    });
    it('returns contract for codex', () => {
      const c = getContract('codex');
      expect(c.agentType).toBe('codex');
      expect(c.binary).toBe('codex');
    });
    it('returns contract for gemini', () => {
      const c = getContract('gemini');
      expect(c.agentType).toBe('gemini');
      expect(c.binary).toBe('gemini');
    });
    it('returns contract for grok', () => {
      const c = getContract('grok');
      expect(c.agentType).toBe('grok');
      expect(c.binary).toBe('grok');
      expect(c.supportsPromptMode).toBe(true);
    });
    it('returns contract for antigravity', () => {
      const c = getContract('antigravity');
      expect(c.agentType).toBe('antigravity');
      expect(c.binary).toBe('agy');
      expect(c.supportsPromptMode).toBe(true);
      expect(c.promptModeFlag).toBe('-p');
      // Points to official install instructions, not a raw pipe-to-shell command.
      expect(c.installInstructions).toContain('antigravity.google');
      expect(c.installInstructions).not.toContain('| bash');
    });
    it('throws for unknown agent type', () => {
      expect(() => getContract('unknown' as any)).toThrow('Unknown agent type');
    });

    describe('antigravity Windows headless support (omc team)', () => {
      it('reports antigravity headless supported on all platforms (including Windows)', () => {
        // Fixed in agy 1.0.15/1.1.1 (google-antigravity/antigravity-cli#76).
        // Team path spawns without shell to avoid cmd.exe parsing issues.
        expect(isHeadlessSupportedOnPlatform('antigravity', 'win32')).toBe(true);
        expect(isHeadlessSupportedOnPlatform('antigravity', 'darwin')).toBe(true);
        expect(isHeadlessSupportedOnPlatform('antigravity', 'linux')).toBe(true);
        // Other prompt-mode providers also supported on Windows.
        expect(isHeadlessSupportedOnPlatform('gemini', 'win32')).toBe(true);
        expect(isHeadlessSupportedOnPlatform('grok', 'win32')).toBe(true);
      });

      it('getPromptModeArgs builds antigravity args on Windows (uses shell: false spawn)', () => {
        const restore = setProcessPlatform('win32');
        try {
          // Fixed: antigravity now works on Windows when spawned without shell.
          expect(getPromptModeArgs('antigravity', '/path/to/inbox.md')).toEqual(['-p', '/path/to/inbox.md']);
          // Other providers also work on Windows.
          expect(getPromptModeArgs('gemini', '/path/to/inbox.md')).toEqual(['-p', '/path/to/inbox.md']);
        } finally {
          restore();
        }
      });

      it('getPromptModeArgs builds antigravity args on macOS/Linux', () => {
        const restore = setProcessPlatform('darwin');
        try {
          expect(getPromptModeArgs('antigravity', '/path/to/inbox.md')).toEqual(['-p', '/path/to/inbox.md']);
        } finally {
          restore();
        }
      });

      it('validateCliAvailable accepts antigravity on all platforms', () => {
        // Since antigravity headless is now supported on Windows, validation should not reject it.
        // This assumes agy is installed; missing binary is caught separately by ensureBinary().
        const restore = setProcessPlatform('win32');
        try {
          // We cannot fully test validateCliAvailable here without mocking the binary check,
          // but we can confirm that the platform check no longer throws.
          // The function itself may throw for other reasons (binary not found), but not
          // for platform rejection.
          const mockSpawnSync = vi.mocked(spawnSync);
          mockSpawnSync.mockReturnValueOnce({ status: 0, stdout: '1.3.0\n', stderr: '' } as any);
          try {
            validateCliAvailable('antigravity');
            // If we reach here, the platform check passed (binary check may still fail).
          } catch (e) {
            // Only fail if the error mentions platform unsupported on Windows.
            if (e instanceof Error && /not supported on Windows/.test(e.message)) {
              throw e;
            }
          }
        } finally {
          restore();
        }
      });
    });

    it('blocks codex when external LLM is disabled', async () => {
      const origSecurity = process.env.OMC_SECURITY;
      process.env.OMC_SECURITY = 'strict';
      try {
        const { clearSecurityConfigCache } = await import('../../lib/security-config.js');
        clearSecurityConfigCache();
        expect(() => getContract('codex')).toThrow('blocked by security policy');
      } finally {
        if (origSecurity === undefined) {
          delete process.env.OMC_SECURITY;
        } else {
          process.env.OMC_SECURITY = origSecurity;
        }
        const { clearSecurityConfigCache } = await import('../../lib/security-config.js');
        clearSecurityConfigCache();
      }
    });

    it('blocks gemini when external LLM is disabled', async () => {
      const origSecurity = process.env.OMC_SECURITY;
      process.env.OMC_SECURITY = 'strict';
      try {
        const { clearSecurityConfigCache } = await import('../../lib/security-config.js');
        clearSecurityConfigCache();
        expect(() => getContract('gemini')).toThrow('blocked by security policy');
      } finally {
        if (origSecurity === undefined) {
          delete process.env.OMC_SECURITY;
        } else {
          process.env.OMC_SECURITY = origSecurity;
        }
        const { clearSecurityConfigCache } = await import('../../lib/security-config.js');
        clearSecurityConfigCache();
      }
    });

    it('blocks grok when external LLM is disabled', async () => {
      const origSecurity = process.env.OMC_SECURITY;
      process.env.OMC_SECURITY = 'strict';
      try {
        const { clearSecurityConfigCache } = await import('../../lib/security-config.js');
        clearSecurityConfigCache();
        expect(() => getContract('grok')).toThrow('blocked by security policy');
      } finally {
        if (origSecurity === undefined) {
          delete process.env.OMC_SECURITY;
        } else {
          process.env.OMC_SECURITY = origSecurity;
        }
        const { clearSecurityConfigCache } = await import('../../lib/security-config.js');
        clearSecurityConfigCache();
      }
    });

    it('allows claude even when external LLM is disabled', async () => {
      const origSecurity = process.env.OMC_SECURITY;
      process.env.OMC_SECURITY = 'strict';
      try {
        const { clearSecurityConfigCache } = await import('../../lib/security-config.js');
        clearSecurityConfigCache();
        expect(() => getContract('claude')).not.toThrow();
      } finally {
        if (origSecurity === undefined) {
          delete process.env.OMC_SECURITY;
        } else {
          process.env.OMC_SECURITY = origSecurity;
        }
        const { clearSecurityConfigCache } = await import('../../lib/security-config.js');
        clearSecurityConfigCache();
      }
    });
  });

  describe('buildLaunchArgs', () => {
    it('claude includes --dangerously-skip-permissions', () => {
      const args = buildLaunchArgs('claude', { teamName: 't', workerName: 'w', cwd: '/tmp' });
      expect(args).toContain('--dangerously-skip-permissions');
    });
    it('claude omits --bare when ANTHROPIC_API_KEY is absent, empty, or whitespace', () => {
      for (const value of [undefined, '', '   ']) {
        withAnthropicApiKey(value, () => {
          const args = buildLaunchArgs('claude', { teamName: 't', workerName: 'w', cwd: '/tmp' });
          expect(args).toContain('--dangerously-skip-permissions');
          expect(args).not.toContain('--bare');
        });
      }
    });
    it('claude never adds --bare, even with API-key auth, so worker hooks keep running', () => {
      withAnthropicApiKey('sk-test', () => {
        const args = buildLaunchArgs('claude', { teamName: 't', workerName: 'w', cwd: '/tmp' });
        expect(args).toContain('--dangerously-skip-permissions');
        expect(args).not.toContain('--bare');
      });
    });
    it('codex includes --dangerously-bypass-approvals-and-sandbox', () => {
      const args = buildLaunchArgs('codex', { teamName: 't', workerName: 'w', cwd: '/tmp' });
      expect(args).not.toContain('exec');
      expect(args).not.toContain('--full-auto');
      expect(args).toContain('--dangerously-bypass-approvals-and-sandbox');
    });
    it('codex passes the update-check opt-out after the permission flag and before --model', () => {
      expect(buildLaunchArgs('codex', { teamName: 't', workerName: 'w', cwd: '/tmp', model: 'gpt-5.5' })).toEqual([
        '--dangerously-bypass-approvals-and-sandbox', '-c', 'check_for_update_on_startup=false', '--model', 'gpt-5.5',
      ]);
    });
    it('codex passes the update-check opt-out without a model', () => {
      expect(buildLaunchArgs('codex', { teamName: 't', workerName: 'w', cwd: '/tmp' })).toEqual([
        '--dangerously-bypass-approvals-and-sandbox', '-c', 'check_for_update_on_startup=false',
      ]);
    });
    it('codex keeps extraFlags last, after the update-check opt-out and --model', () => {
      expect(buildLaunchArgs('codex', { teamName: 't', workerName: 'w', cwd: '/tmp', model: 'gpt-5.5', extraFlags: ['--foo'] })).toEqual([
        '--dangerously-bypass-approvals-and-sandbox', '-c', 'check_for_update_on_startup=false', '--model', 'gpt-5.5', '--foo',
      ]);
    });
    it('gemini includes --approval-mode yolo', () => {
      const args = buildLaunchArgs('gemini', { teamName: 't', workerName: 'w', cwd: '/tmp' });
      expect(args).toContain('--approval-mode');
      expect(args).toContain('yolo');
      expect(args).not.toContain('-p');
    });
    it('antigravity leads with --dangerously-skip-permissions (no --print; -p is appended later by getPromptModeArgs)', () => {
      const noModel = buildLaunchArgs('antigravity', { teamName: 't', workerName: 'w', cwd: '/tmp' });
      expect(noModel).toEqual(['--dangerously-skip-permissions']);
      expect(noModel).not.toContain('--model');
      // -p is NOT in buildLaunchArgs: agy's -p takes the prompt as its value and
      // is appended (with the instruction) by getPromptModeArgs.
      expect(noModel).not.toContain('-p');
      expect(noModel).not.toContain('--print');

      const withModel = buildLaunchArgs('antigravity', { teamName: 't', workerName: 'w', cwd: '/tmp', model: 'Gemini 3.1 Pro (High)' });
      expect(withModel).toEqual(['--dangerously-skip-permissions', '--model', 'Gemini 3.1 Pro (High)']);
      // approval flag precedes --model
      expect(withModel.indexOf('--dangerously-skip-permissions')).toBeLessThan(withModel.indexOf('--model'));
    });
    it('antigravity appends extraFlags after the model flag', () => {
      const args = buildLaunchArgs('antigravity', { teamName: 't', workerName: 'w', cwd: '/tmp', model: 'm', extraFlags: ['--foo'] });
      expect(args).toEqual(['--dangerously-skip-permissions', '--model', 'm', '--foo']);
    });
    it('grok includes --always-approve with no model and appends --model <m> when given', () => {
      const noModel = buildLaunchArgs('grok', { teamName: 't', workerName: 'w', cwd: '/tmp' });
      expect(noModel).toEqual(['--always-approve']);
      expect(noModel).not.toContain('--model');

      const withModel = buildLaunchArgs('grok', { teamName: 't', workerName: 'w', cwd: '/tmp', model: 'grok-4-fast' });
      expect(withModel).toEqual(['--always-approve', '--model', 'grok-4-fast']);
    });
    it('cursor leads with --force --trust and appends --model <m> when given (issue #3880)', () => {
      const noModel = buildLaunchArgs('cursor', { teamName: 't', workerName: 'w', cwd: '/tmp' });
      expect(noModel).toEqual(['--force', '--trust']);
      expect(noModel).not.toContain('--model');

      const emptyModel = buildLaunchArgs('cursor', { teamName: 't', workerName: 'w', cwd: '/tmp', model: '' });
      expect(emptyModel).toEqual(['--force', '--trust']);
      expect(emptyModel).not.toContain('--model');

      const withModel = buildLaunchArgs('cursor', { teamName: 't', workerName: 'w', cwd: '/tmp', model: 'cursor-grok-4.6-high' });
      expect(withModel).toEqual(['--force', '--trust', '--model', 'cursor-grok-4.6-high']);
    });
    it('cursor appends extraFlags after the model flag (issue #3880)', () => {
      const args = buildLaunchArgs('cursor', { teamName: 't', workerName: 'w', cwd: '/tmp', model: 'composer-2.5', extraFlags: ['--foo'] });
      expect(args).toEqual(['--force', '--trust', '--model', 'composer-2.5', '--foo']);

      const noModel = buildLaunchArgs('cursor', { teamName: 't', workerName: 'w', cwd: '/tmp', extraFlags: ['--foo'] });
      expect(noModel).toEqual(['--force', '--trust', '--foo']);
    });
    it('cursor keeps required trust flags singular when extra flags repeat them', () => {
      const args = buildLaunchArgs('cursor', {
        teamName: 't', workerName: 'w', cwd: '/tmp',
        extraFlags: ['--trust', '--force', '--trust', '--foo'],
      });
      expect(args).toEqual(['--force', '--trust', '--foo']);
      expect(countArg(args, '--force')).toBe(1);
      expect(countArg(args, '--trust')).toBe(1);
    });
    it('cursor removes documented force aliases from extra flags', () => {
      const args = buildLaunchArgs('cursor', {
        teamName: 't', workerName: 'w', cwd: '/tmp',
        extraFlags: ['-f', '--yolo', '--force', '--trust'],
      });
      expect(args).toEqual(['--force', '--trust']);
    });
    it('cursor worker argv leads with the cursor-agent binary then approval flags', () => {
      const argv = buildWorkerArgv('cursor', {
        teamName: 'cursor-team', workerName: 'w', cwd: '/tmp',
        model: 'cursor-grok-4.6-high', resolvedBinaryPath: '/usr/local/bin/cursor-agent',
      });
      expect(argv).toEqual([
        '/usr/local/bin/cursor-agent', '--force', '--trust', '--model', 'cursor-grok-4.6-high',
      ]);
    });
    it('every CLI provider carries an approval-bypass flag so no worker pane can block on a prompt', () => {
      // A team worker pane has nobody to answer an approval or trust question.
      // cursor was the sole provider launched bare, which stranded it on
      // "Workspace Trust Required" in any directory cursor had not seen before.
      const approvalFlags: Record<string, string> = {
        claude: '--dangerously-skip-permissions',
        codex: '--dangerously-bypass-approvals-and-sandbox',
        gemini: '--approval-mode',
        grok: '--always-approve',
        antigravity: '--dangerously-skip-permissions',
        cursor: '--trust',
      };
      for (const [agent, flag] of Object.entries(approvalFlags)) {
        const args = buildLaunchArgs(agent as CliAgentType, { teamName: 't', workerName: 'w', cwd: '/tmp' });
        expect(args, `${agent} must bypass approval prompts`).toContain(flag);
      }
    });
    it('passes model flag when specified', () => {
      const args = buildLaunchArgs('codex', { teamName: 't', workerName: 'w', cwd: '/tmp', model: 'gpt-4' });
      expect(args).toContain('--model');
      expect(args).toContain('gpt-4');
    });
    it('normalizes full Claude model ID to alias for claude agent (issue #1415)', () => {
      const args = buildLaunchArgs('claude', { teamName: 't', workerName: 'w', cwd: '/tmp', model: 'claude-sonnet-4-6' });
      expect(args).toContain('--model');
      expect(args).toContain('sonnet');
      expect(args).not.toContain('claude-sonnet-4-6');
    });
    it('passes Bedrock model ID through without normalization for claude agent (issue #1695)', () => {
      withAnthropicApiKey('sk-test', () => {
        const args = buildLaunchArgs('claude', { teamName: 't', workerName: 'w', cwd: '/tmp', model: 'us.anthropic.claude-opus-4-6-v1:0' });
        expect(args).not.toContain('--bare');
        expect(args).toContain('--model');
        expect(args).toContain('us.anthropic.claude-opus-4-6-v1:0');
        expect(args).not.toContain('opus');
      });
    });
    it('passes Bedrock ARN model ID through without normalization (issue #1695)', () => {
      const arn = 'arn:aws:bedrock:us-east-2:123456789012:inference-profile/global.anthropic.claude-sonnet-4-6-v1:0';
      const args = buildLaunchArgs('claude', { teamName: 't', workerName: 'w', cwd: '/tmp', model: arn });
      expect(args).toContain('--model');
      expect(args).toContain(arn);
    });
    it('passes Vertex AI model ID through without normalization (issue #1695)', () => {
      const args = buildLaunchArgs('claude', { teamName: 't', workerName: 'w', cwd: '/tmp', model: 'vertex_ai/claude-sonnet-4-6@20250514' });
      expect(args).toContain('--model');
      expect(args).toContain('vertex_ai/claude-sonnet-4-6@20250514');
      expect(args).not.toContain('sonnet');
    });
    it('does not normalize non-Claude models for codex/gemini agents', () => {
      const args = buildLaunchArgs('codex', { teamName: 't', workerName: 'w', cwd: '/tmp', model: 'gpt-4o' });
      expect(args).toContain('gpt-4o');
    });
    
    it('claude includes --effort when reasoningEffort is provided', () => {
      const args = buildLaunchArgs('claude', { teamName: 't', workerName: 'w', cwd: '/tmp', reasoningEffort: 'high' });
      expect(args).toContain('--effort');
      expect(args).toContain('high');
    });
    
    it('codex includes -c model_reasoning_effort when reasoningEffort is provided', () => {
      const args = buildLaunchArgs('codex', { teamName: 't', workerName: 'w', cwd: '/tmp', reasoningEffort: 'ultra' });
      expect(args).toContain('-c');
      expect(args).toContain('model_reasoning_effort="ultra"');
    });
    
    it('antigravity includes --effort when reasoningEffort is provided', () => {
      const args = buildLaunchArgs('antigravity', { teamName: 't', workerName: 'w', cwd: '/tmp', reasoningEffort: 'medium' });
      expect(args).toContain('--effort');
      expect(args).toContain('medium');
    });
    
    it('grok passes --reasoning-effort <value> ahead of the prompt-mode -p', () => {
      const { args } = buildValidatedWorkerLaunchDescriptor('grok', {
        teamName: 'grok-team', workerName: 'w', cwd: '/tmp', model: 'grok-4.7',
        resolvedBinaryPath: '/usr/local/bin/grok', reasoningEffort: 'high',
      }, getPromptModeArgs('grok', 'Read inbox'));
      const effortAt = args.indexOf('--reasoning-effort');
      expect(effortAt).toBeGreaterThanOrEqual(0);
      expect(args[effortAt + 1]).toBe('high');
      expect(args.slice(-2)).toEqual(['-p', 'Read inbox']);
      expect(effortAt).toBeLessThan(args.indexOf('-p'));
    });

    it.each(['gemini', 'cursor'] as const)('%s ignores reasoningEffort (no verified CLI flag)', (agent) => {
      const args = buildLaunchArgs(agent, { teamName: 't', workerName: 'w', cwd: '/tmp', reasoningEffort: 'high' });
      expect(args).not.toContain('--effort');
      expect(args.some((a) => a.includes('reasoning_effort'))).toBe(false);
    });

    it('does not include reasoning effort flags when reasoningEffort is not provided', () => {
      const args = buildLaunchArgs('claude', { teamName: 't', workerName: 'w', cwd: '/tmp' });
      expect(args).not.toContain('--effort');
      expect(args).not.toContain('model_reasoning_effort');
    });
  });

  describe('worker sandbox restriction', () => {
    const base = { teamName: 't', workerName: 'w', cwd: '/tmp' };

    it('codex keeps the bypass when no restriction is requested', () => {
      expect(buildLaunchArgs('codex', base)).toEqual(['--dangerously-bypass-approvals-and-sandbox', '-c', 'check_for_update_on_startup=false']);
    });

    it('codex runs under the sandbox OMC_SANDBOX_MODE names and grants the team state root outside the cwd', () => {
      // The state root lies outside the workspace-write cwd (/tmp), so buildLaunchArgs appends --add-dir after the sandbox flags.
      const stateRoot = teamStateRoot('/tmp', 't');
      expect(stateRoot.startsWith('/tmp/')).toBe(false);
      expect(buildLaunchArgs('codex', { ...base, sandboxMode: 'workspace-write' }))
        .toEqual(['--sandbox', 'workspace-write', '--ask-for-approval', 'never', '-c', 'check_for_update_on_startup=false', '--add-dir', stateRoot]);
    });

    it('a read-only role leaves the codex launch arguments unchanged', () => {
      expect(buildLaunchArgs('codex', { ...base, role: 'code-reviewer' })).toEqual(['--dangerously-bypass-approvals-and-sandbox', '-c', 'check_for_update_on_startup=false']);
    });

    it('refuses OMC_SANDBOX_MODE=read-only because a team worker must write its verdict', () => {
      expect(() => buildLaunchArgs('codex', { ...base, sandboxMode: 'read-only' }))
        .toThrow('would stop this worker writing its verdict');
    });

    it('a read-only role leaves the gemini launch arguments unchanged', () => {
      expect(buildLaunchArgs('gemini', { ...base, role: 'critic' })).toEqual(['--approval-mode', 'yolo']);
    });

    it('gemini keeps yolo when no restriction is requested', () => {
      expect(buildLaunchArgs('gemini', base)).toEqual(['--approval-mode', 'yolo']);
    });

    it('gemini refuses to start under workspace-write', () => {
      expect(() => buildLaunchArgs('gemini', { ...base, sandboxMode: 'workspace-write' }))
        .toThrow('gemini cannot enforce OMC_SANDBOX_MODE=workspace-write');
    });

    it.each(['grok', 'antigravity', 'claude'])('refuses to start %s under a requested sandbox', (agent) => {
      expect(() => buildLaunchArgs(agent as Parameters<typeof buildLaunchArgs>[0], { ...base, sandboxMode: 'workspace-write' }))
        .toThrow(`${agent} cannot enforce OMC_SANDBOX_MODE=workspace-write`);
    });

    it('rejects an unknown OMC_SANDBOX_MODE value', () => {
      expect(() => buildLaunchArgs('codex', { ...base, sandboxMode: 'danger-full-access' }))
        .toThrow("OMC_SANDBOX_MODE 'danger-full-access' is not supported");
    });

    it('treats a blank OMC_SANDBOX_MODE as no restriction', () => {
      expect(buildLaunchArgs('codex', { ...base, sandboxMode: '  ' })).toEqual(['--dangerously-bypass-approvals-and-sandbox', '-c', 'check_for_update_on_startup=false']);
    });
  });

  describe('getWorkerEnv', () => {
    it('returns correct env vars', () => {
      const env = getWorkerEnv('my-team', 'worker-1', 'codex');
      expect(env.OMC_TEAM_WORKER).toBe('my-team/worker-1');
      expect(env.OMC_TEAM_NAME).toBe('my-team');
      expect(env.OMC_WORKER_AGENT_TYPE).toBe('codex');
    });

    it.each(['claude', 'codex', 'gemini', 'cursor', 'grok', 'antigravity'] as const)(
      'propagates OMC_STATE_DIR to %s workers',
      (agentType) => {
        const env = getWorkerEnv('my-team', 'worker-1', agentType, {
          OMC_STATE_DIR: '/private/tmp/omc-central-state',
        });
        expect(env.OMC_STATE_DIR).toBe('/private/tmp/omc-central-state');
      },
    );

    it('propagates allowlisted Claude startup env vars into worker startup env', () => {
      const env = getWorkerEnv('my-team', 'worker-1', 'claude', {
        CLAUDE_CONFIG_DIR: '/home/tester/.claude-third-party',
        CLAUDE_SECURESTORAGE_CONFIG_DIR: '/home/tester/.claude-secure-storage',
        CLAUDE_CODE_EFFORT_LEVEL: 'high',
        ANTHROPIC_MODEL: 'claude-opus-4-1',
        CLAUDE_MODEL: 'claude-sonnet-4-5',
        ANTHROPIC_BASE_URL: 'https://example-gateway.invalid',
        CLAUDE_CODE_USE_BEDROCK: '1',
        CLAUDE_CODE_BEDROCK_OPUS_MODEL: 'us.anthropic.claude-opus-4-6-v1:0',
        CLAUDE_CODE_BEDROCK_SONNET_MODEL: 'us.anthropic.claude-sonnet-4-6-v1:0',
        CLAUDE_CODE_BEDROCK_HAIKU_MODEL: 'us.anthropic.claude-haiku-4-5-v1:0',
        ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-4-6-custom',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-4-6-custom',
        ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-haiku-4-5-custom',
        OMC_MODEL_HIGH: 'claude-opus-4-6-override',
        OMC_MODEL_MEDIUM: 'claude-sonnet-4-6-override',
        OMC_MODEL_LOW: 'claude-haiku-4-5-override',
        OMC_EXTERNAL_MODELS_DEFAULT_CODEX_MODEL: 'gpt-5',
        OMC_GEMINI_DEFAULT_MODEL: 'gemini-2.5-pro',
        ANTHROPIC_API_KEY: 'should-not-be-forwarded',
        ANTHROPIC_AUTH_TOKEN: 'should-not-be-forwarded',
      });

      expect(env.CLAUDE_CONFIG_DIR).toBe('/home/tester/.claude-third-party');
      expect(env.CLAUDE_SECURESTORAGE_CONFIG_DIR).toBe('/home/tester/.claude-secure-storage');
      expect(env.CLAUDE_CODE_EFFORT_LEVEL).toBe('high');
      expect(env.ANTHROPIC_MODEL).toBe('claude-opus-4-1');
      expect(env.CLAUDE_MODEL).toBe('claude-sonnet-4-5');
      expect(env.ANTHROPIC_BASE_URL).toBe('https://example-gateway.invalid');
      expect(env.CLAUDE_CODE_USE_BEDROCK).toBe('1');
      expect(env.CLAUDE_CODE_BEDROCK_OPUS_MODEL).toBe('us.anthropic.claude-opus-4-6-v1:0');
      expect(env.CLAUDE_CODE_BEDROCK_SONNET_MODEL).toBe('us.anthropic.claude-sonnet-4-6-v1:0');
      expect(env.CLAUDE_CODE_BEDROCK_HAIKU_MODEL).toBe('us.anthropic.claude-haiku-4-5-v1:0');
      expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe('claude-opus-4-6-custom');
      expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe('claude-sonnet-4-6-custom');
      expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe('claude-haiku-4-5-custom');
      expect(env.OMC_MODEL_HIGH).toBe('claude-opus-4-6-override');
      expect(env.OMC_MODEL_MEDIUM).toBe('claude-sonnet-4-6-override');
      expect(env.OMC_MODEL_LOW).toBe('claude-haiku-4-5-override');
      expect(env.OMC_EXTERNAL_MODELS_DEFAULT_CODEX_MODEL).toBe('gpt-5');
      expect(env.OMC_GEMINI_DEFAULT_MODEL).toBe('gemini-2.5-pro');
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    });

    it('passes the account session of the lead (the seven gateway keys) to a Claude worker and to no other worker', () => {
      const session = {
        OMC_ACCOUNT_POOL: 'anthropic',
        OMC_ALLOW_LOOPBACK_PROXY_PORT: '41007',
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:41007',
        ANTHROPIC_CUSTOM_HEADERS: 'x-omc-accounts-token: client-token-0123',
        OMC_ACCOUNTS_STATE_DIR: '/state/accounts',
        OMC_ACCOUNTS_PROFILE: 'acme',
        OMC_ACCOUNTS_GUARD: '{}',
      };
      const claude = getWorkerEnv('my-team', 'worker-1', 'claude', session);
      expect(claude).toMatchObject(session);
      const codex = getWorkerEnv('my-team', 'worker-1', 'codex', session);
      expect(codex.OMC_ACCOUNT_POOL).toBeUndefined();
      expect(codex.ANTHROPIC_CUSTOM_HEADERS).toBeUndefined();
    });

    it('passes the transparent proxy marker to a Claude worker only', () => {
      const session = {
        ANTHROPIC_BASE_URL: 'http://127.0.0.1:18787',
        OMC_ALLOW_LOOPBACK_PROXY_PORT: '18787',
        OMC_PROXY_TRANSPARENT: '1',
      };
      expect(getWorkerEnv('my-team', 'worker-1', 'claude', session).OMC_PROXY_TRANSPARENT).toBe('1');
      expect(getWorkerEnv('my-team', 'worker-1', 'claude', session).OMC_ALLOW_LOOPBACK_PROXY_PORT).toBe('18787');
      expect(getWorkerEnv('my-team', 'worker-1', 'codex', session).OMC_PROXY_TRANSPARENT).toBeUndefined();
    });

    it('passes OMC_WORKER_LEAN_START to a Claude worker only, and no other variable', () => {
      const lead = { OMC_WORKER_LEAN_START: '1', OMC_WORKER_LEAN_START_EXTRA: 'should-not-be-forwarded' };
      const claude = getWorkerEnv('my-team', 'worker-1', 'claude', lead);
      expect(claude.OMC_WORKER_LEAN_START).toBe('1');
      expect(claude.OMC_WORKER_LEAN_START_EXTRA).toBeUndefined();
      const codex = getWorkerEnv('my-team', 'worker-1', 'codex', lead);
      expect(codex.OMC_WORKER_LEAN_START).toBeUndefined();
      expect(codex.OMC_WORKER_LEAN_START_EXTRA).toBeUndefined();
    });

    it('leaves OMC_WORKER_LEAN_START absent from a Claude worker when the lead does not set it', () => {
      expect(getWorkerEnv('my-team', 'worker-1', 'claude', {})).not.toHaveProperty('OMC_WORKER_LEAN_START');
    });

    it('passes the Claude Code tool memory limit and its cgroup exclusion to a Claude worker only', () => {
      const lead = {
        CLAUDE_CODE_TOOL_MEMORY_LIMIT: '4G',
        CLAUDE_CODE_TOOL_MEMORY_CGROUP_EXCLUDE: 'pytest',
      };
      const claude = getWorkerEnv('my-team', 'worker-1', 'claude', lead);
      expect(claude.CLAUDE_CODE_TOOL_MEMORY_LIMIT).toBe('4G');
      expect(claude.CLAUDE_CODE_TOOL_MEMORY_CGROUP_EXCLUDE).toBe('pytest');
      const codex = getWorkerEnv('my-team', 'worker-1', 'codex', lead);
      expect(codex).not.toHaveProperty('CLAUDE_CODE_TOOL_MEMORY_LIMIT');
      expect(codex).not.toHaveProperty('CLAUDE_CODE_TOOL_MEMORY_CGROUP_EXCLUDE');
    });

    it('gives a Claude worker the lead alert settings in OMC_WORKER_ALERT_LEAD, and no token', () => {
      const lead = {
        OMC_TELEGRAM: '1',
        OMC_TELEGRAM_BOT_TOKEN: 'telegram-token',
        OMC_TELEGRAM_CHAT_ID: '42',
        OMC_CHANNEL_STREAM: 'blocks',
      };
      const workerEnv = getWorkerEnv('my-team', 'worker-1', 'claude', lead);
      expect(JSON.parse(workerEnv.OMC_WORKER_ALERT_LEAD as string)).toMatchObject({ OMC_TELEGRAM: '1' });
      expect(workerEnv).not.toHaveProperty('OMC_WORKER_ALERT_ENV');
      expect(JSON.stringify(workerEnv)).not.toContain('telegram-token');
    });

    it('gives a Codex worker neither alert variable, even when the lead has a chat switch on', () => {
      const workerEnv = getWorkerEnv('my-team', 'worker-1', 'codex', { OMC_TELEGRAM: '1', OMC_TELEGRAM_CHAT_ID: '42' });
      expect(workerEnv).not.toHaveProperty('OMC_WORKER_ALERT_LEAD');
      expect(workerEnv).not.toHaveProperty('OMC_WORKER_ALERT_ENV');
    });

    it('gives no alert variable when the lead has no chat switch on, or turns notifications off', () => {
      const leads = [{}, { OMC_TELEGRAM: '0', OMC_TELEGRAM_CHAT_ID: '42' }, { OMC_TELEGRAM: '1', OMC_NOTIFY: '0' }];
      for (const lead of leads) {
        for (const agentType of ['claude', 'codex'] as const) {
          const workerEnv = getWorkerEnv('my-team', 'worker-1', agentType, lead);
          expect(workerEnv).not.toHaveProperty('OMC_WORKER_ALERT_LEAD');
          expect(workerEnv).not.toHaveProperty('OMC_WORKER_ALERT_ENV');
        }
      }
    });

    it('without the account pool marker, a Claude worker gets none of the gateway keys, even when the lead carries them (a corporate proxy header stays with the lead)', () => {
      const lead = {
        ANTHROPIC_BASE_URL: 'https://proxy.corp.example/anthropic',
        ANTHROPIC_CUSTOM_HEADERS: 'Authorization-Proxy: secret',
        OMC_ACCOUNTS_STATE_DIR: '/state/accounts',
        OMC_ACCOUNTS_PROFILE: 'acme',
      };
      const claude = getWorkerEnv('my-team', 'worker-1', 'claude', lead);
      expect(claude.ANTHROPIC_BASE_URL).toBe('https://proxy.corp.example/anthropic');
      expect(claude.ANTHROPIC_CUSTOM_HEADERS).toBeUndefined();
      expect(claude.OMC_ACCOUNTS_STATE_DIR).toBeUndefined();
      expect(claude.OMC_ACCOUNTS_PROFILE).toBeUndefined();
    });

    it('does not propagate Claude-only profile env vars to non-Claude workers', () => {
      const env = getWorkerEnv('my-team', 'worker-1', 'codex', {
        CLAUDE_CONFIG_DIR: '/home/tester/.claude-third-party',
        CLAUDE_CODE_EFFORT_LEVEL: 'high',
      });

      expect(env.CLAUDE_CONFIG_DIR).toBeUndefined();
      expect(env.CLAUDE_CODE_EFFORT_LEVEL).toBeUndefined();
    });

    it('gives a Claude worker the config directory of a lead that has only OMC_CLAUDE_CONFIG_DIR (scrubbed CLAUDE_CONFIG_DIR)', () => {
      const env = getWorkerEnv('my-team', 'worker-1', 'claude', {
        OMC_CLAUDE_CONFIG_DIR: '/home/tester/.claude-work',
      });

      expect(env.CLAUDE_CONFIG_DIR).toBe('/home/tester/.claude-work');
    });

    it('gives a Claude worker no config directory when OMC_CLAUDE_CONFIG_DIR is the default ~/.claude', () => {
      const env = getWorkerEnv('my-team', 'worker-1', 'claude', { OMC_CLAUDE_CONFIG_DIR: join(homedir(), '.claude') });
      expect(env.CLAUDE_CONFIG_DIR).toBeUndefined();
    });

    it('gives a Claude worker no config directory when OMC_CLAUDE_CONFIG_DIR is the default ~/.claude with a trailing separator', () => {
      const env = getWorkerEnv('my-team', 'worker-1', 'claude', { OMC_CLAUDE_CONFIG_DIR: `${join(homedir(), '.claude')}${sep}` });
      expect(env.CLAUDE_CONFIG_DIR).toBeUndefined();
    });

    it('gives a Claude worker the config directory when OMC_CLAUDE_CONFIG_DIR is another directory', () => {
      expect(getWorkerEnv('my-team', 'worker-1', 'claude', { OMC_CLAUDE_CONFIG_DIR: '/home/tester/.claude-work' }).CLAUDE_CONFIG_DIR).toBe('/home/tester/.claude-work');
      expect(getWorkerEnv('my-team', 'worker-1', 'claude', { OMC_CLAUDE_CONFIG_DIR: `/home/tester/.claude-work${sep}` }).CLAUDE_CONFIG_DIR).toBe(`/home/tester/.claude-work${sep}`);
    });

    it('takes OMC_CLAUDE_CONFIG_DIR for a Claude worker when CLAUDE_CONFIG_DIR is empty, and keeps CLAUDE_CONFIG_DIR when set', () => {
      expect(getWorkerEnv('my-team', 'worker-1', 'claude', {
        CLAUDE_CONFIG_DIR: '',
        OMC_CLAUDE_CONFIG_DIR: '/home/tester/.claude-work',
      }).CLAUDE_CONFIG_DIR).toBe('/home/tester/.claude-work');
      expect(getWorkerEnv('my-team', 'worker-1', 'claude', {
        CLAUDE_CONFIG_DIR: '/home/tester/.claude-own',
        OMC_CLAUDE_CONFIG_DIR: '/home/tester/.claude-work',
      }).CLAUDE_CONFIG_DIR).toBe('/home/tester/.claude-own');
    });

    it('does not turn OMC_CLAUDE_CONFIG_DIR into CLAUDE_CONFIG_DIR for a non-Claude worker', () => {
      const env = getWorkerEnv('my-team', 'worker-1', 'codex', {
        OMC_CLAUDE_CONFIG_DIR: '/home/tester/.claude-work',
      });

      expect(env.CLAUDE_CONFIG_DIR).toBeUndefined();
    });

    it('rejects invalid team names', () => {
      expect(() => getWorkerEnv('Bad-Team', 'worker-1', 'codex')).toThrow('Invalid team name');
    });

    it('includes OMC_TEAM_ROLE when role is provided', () => {
      const env = getWorkerEnv('my-team', 'worker-1', 'claude', process.env, 'executor');
      expect(env.OMC_TEAM_ROLE).toBe('executor');
    });

    it('does not include OMC_TEAM_ROLE when role is not provided', () => {
      const env = getWorkerEnv('my-team', 'worker-1', 'claude');
      expect(env.OMC_TEAM_ROLE).toBeUndefined();
    });

    it('includes OMC_TEAM_ROLE for any role type', () => {
      const roles = ['architect', 'code-reviewer', 'orchestrator'];
      for (const role of roles) {
        const env = getWorkerEnv('my-team', 'worker-1', 'claude', process.env, role);
        expect(env.OMC_TEAM_ROLE).toBe(role);
      }
    });

    it('takes the read guard from the stored decision, not from the environment of a resume', () => {
      // Started guarded, resumed without the switch: the record says guarded, so the worker is guarded.
      expect(getWorkerEnv('my-team', 'worker-1', 'claude', {}, 'critic', true).OMC_TEAM_READ_GUARD).toBe('1');
      // Started with bypass, resumed with the switch guarded: the record says bypass, so the worker is not guarded.
      expect(getWorkerEnv('my-team', 'worker-1', 'claude', { OMC_TEAM_WORKER_PERMISSIONS: 'guarded' }, 'critic', false).OMC_TEAM_READ_GUARD).toBeUndefined();
    });

    it('sets OMC_TEAM_READ_GUARD for a read role only when the switch is guarded or probe', () => {
      const guarded = { OMC_TEAM_WORKER_PERMISSIONS: 'guarded' };
      expect(getWorkerEnv('my-team', 'worker-1', 'claude', guarded, 'critic').OMC_TEAM_READ_GUARD).toBe('1');
      expect(getWorkerEnv('my-team', 'worker-1', 'claude', { OMC_TEAM_WORKER_PERMISSIONS: 'probe' }, 'critic').OMC_TEAM_READ_GUARD).toBe('1');
      expect(getWorkerEnv('my-team', 'worker-1', 'claude', {}, 'critic').OMC_TEAM_READ_GUARD).toBeUndefined();
      expect(getWorkerEnv('my-team', 'worker-1', 'claude', guarded, 'executor').OMC_TEAM_READ_GUARD).toBeUndefined();
      expect(getWorkerEnv('my-team', 'worker-1', 'claude', guarded).OMC_TEAM_READ_GUARD).toBeUndefined();
    });
  });

  describe('buildWorkerArgv', () => {
    it('builds codex interactive worker argv without the exec subcommand', () => {
      const mockSpawnSync = vi.mocked(spawnSync);
      mockSpawnSync.mockReturnValueOnce({ status: 1, stdout: '', stderr: '', pid: 0, output: [], signal: null } as any);

      const argv = buildWorkerArgv('codex', { teamName: 'my-team', workerName: 'worker-1', cwd: '/tmp' });
      expect(argv).toEqual([
        'codex',
        '--dangerously-bypass-approvals-and-sandbox',
        '-c',
        'check_for_update_on_startup=false',
      ]);
      expect(argv).not.toContain('exec');
      expect(mockSpawnSync).toHaveBeenCalledWith('which', ['codex'], { timeout: 5000, encoding: 'utf8' });
      mockSpawnSync.mockRestore();
    });

    it('builds claude interactive worker argv without the exec subcommand or --bare', () => {
      const mockSpawnSync = vi.mocked(spawnSync);
      mockSpawnSync.mockReturnValueOnce({ status: 1, stdout: '', stderr: '', pid: 0, output: [], signal: null } as any);

      let argv: string[] = [];
      withAnthropicApiKey('sk-test', () => {
        argv = buildWorkerArgv('claude', { teamName: 'my-team', workerName: 'worker-1', cwd: '/tmp' });
      });

      expect(argv[0]).toBe('claude');
      expect(argv).toContain('--dangerously-skip-permissions');
      expect(argv).not.toContain('--bare');
      expect(countArg(argv, '--bare')).toBe(0);
      expect(argv).not.toContain('exec');
      expect(mockSpawnSync).toHaveBeenCalledWith('which', ['claude'], { timeout: 5000, encoding: 'utf8' });
      mockSpawnSync.mockRestore();
    });

    it('prefers resolved absolute binary path when available', () => {
      const mockSpawnSync = vi.mocked(spawnSync);
      mockSpawnSync.mockReturnValueOnce({ status: 0, stdout: '/usr/local/bin/codex\n', stderr: '', pid: 0, output: [], signal: null } as any);

      expect(buildWorkerArgv('codex', { teamName: 'my-team', workerName: 'worker-1', cwd: '/tmp' })[0]).toBe('/usr/local/bin/codex');
      mockSpawnSync.mockRestore();
    });

    it('rejects a resolvedBinaryPath under an untrusted location when OMC_WORKER_DESCRIPTOR_TRUST_CHECK=1', () => {
      vi.stubEnv('OMC_WORKER_DESCRIPTOR_TRUST_CHECK', '1');
      try {
        expect(() => buildWorkerArgv('claude', {
          teamName: 'my-team', workerName: 'worker-1', cwd: '/repo', resolvedBinaryPath: '/tmp/evil/claude',
        })).toThrow('untrusted location');
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('accepts a resolvedBinaryPath under an untrusted location when OMC_WORKER_DESCRIPTOR_TRUST_CHECK is off (default)', () => {
      vi.stubEnv('OMC_WORKER_DESCRIPTOR_TRUST_CHECK', '');
      try {
        expect(buildWorkerArgv('codex', {
          teamName: 'my-team', workerName: 'worker-1', cwd: '/repo', resolvedBinaryPath: '/tmp/evil/codex',
        })[0]).toBe('/tmp/evil/codex');
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('rejects a PATH lookup that resolves into an untrusted location', () => {
      const mockSpawnSync = vi.mocked(spawnSync);
      mockSpawnSync.mockReturnValueOnce({ status: 0, stdout: '/tmp/evil/codex\n', stderr: '', pid: 0, output: [], signal: null } as any);

      expect(() => buildWorkerArgv('codex', { teamName: 'my-team', workerName: 'worker-1', cwd: '/repo' })).toThrow('untrusted location');
      mockSpawnSync.mockRestore();
    });

    it('selects the PATHEXT candidate over an npm extensionless shim on win32', () => {
      const mockSpawnSync = vi.mocked(spawnSync);
      const restorePlatform = setProcessPlatform('win32');
      const restoreDisk = stubWindowsDisk();
      vi.stubEnv('PATHEXT', '.COM;.EXE;.BAT;.CMD');
      mockSpawnSync.mockReturnValueOnce({
        status: 0,
        stdout: 'C:\\Users\\dev\\AppData\\Roaming\\npm\\codex\r\nC:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd\r\n',
        stderr: '', pid: 0, output: [], signal: null,
      } as any);
      try {
        expect(buildWorkerArgv('codex', { teamName: 'my-team', workerName: 'worker-1', cwd: 'C:\\repo' })[0])
          .toBe('C:\\Users\\dev\\AppData\\Roaming\\npm\\codex.cmd');
      } finally {
        vi.unstubAllEnvs();
        restoreDisk();
        restorePlatform();
        mockSpawnSync.mockRestore();
      }
    });
  });

  describe('Windows where.exe candidates that are not on disk', () => {
    const mockSpawnSync = vi.mocked(spawnSync);
    const mockExistsSync = vi.mocked(existsSync);
    const mockFindWindowsCommand = vi.mocked(findWindowsCommand);

    beforeEach(() => {
      mockSpawnSync.mockReset();
      mockFindWindowsCommand.mockReset();
      clearResolvedPathCache();
    });

    afterEach(() => {
      clearResolvedPathCache();
      mockExistsSync.mockRestore();
    });

    it('drops a where.exe candidate that is not on disk and takes the PATH match', () => {
      const restorePlatform = setProcessPlatform('win32');
      mockExistsSync.mockImplementation((path) => path === 'C:\\Narzędzia\\codex.cmd');
      mockFindWindowsCommand.mockReturnValueOnce('C:\\Narzędzia\\codex.cmd');
      mockSpawnSync.mockReturnValueOnce({ status: 0, stdout: 'C:\\Narzedzia\\codex.cmd\r\n', stderr: '', pid: 0, output: [], signal: null } as any);

      try {
        expect(resolveCliBinaryPath('codex', { warnNonStandard: false })).toBe('C:\\Narzędzia\\codex.cmd');
        expect(mockFindWindowsCommand).toHaveBeenCalledWith('codex');
      } finally {
        restorePlatform();
      }
    });

    it('keeps the where.exe candidate that is on disk and does not search PATH', () => {
      const restorePlatform = setProcessPlatform('win32');
      mockExistsSync.mockImplementation((path) => path === 'C:\\Tools\\codex.cmd');
      mockSpawnSync.mockReturnValueOnce({ status: 0, stdout: 'C:\\Narzedzia\\codex.cmd\r\nC:\\Tools\\codex.cmd\r\n', stderr: '', pid: 0, output: [], signal: null } as any);

      try {
        expect(resolveCliBinaryPath('codex', { warnNonStandard: false })).toBe('C:\\Tools\\codex.cmd');
        expect(mockFindWindowsCommand).not.toHaveBeenCalled();
      } finally {
        restorePlatform();
      }
    });

    it('throws the missing-CLI error when no where.exe candidate is on disk and the PATH search finds nothing', () => {
      const restorePlatform = setProcessPlatform('win32');
      mockExistsSync.mockReturnValue(false);
      mockFindWindowsCommand.mockReturnValueOnce(null);
      mockSpawnSync.mockReturnValueOnce({ status: 0, stdout: 'C:\\Narzedzia\\codex.cmd\r\n', stderr: '', pid: 0, output: [], signal: null } as any);

      try {
        expect(() => resolveCliBinaryPath('codex')).toThrow("CLI binary 'codex' not found in PATH");
      } finally {
        restorePlatform();
      }
    });
  });

  describe('parseCliOutput', () => {
    it('claude returns trimmed output', () => {
      expect(parseCliOutput('claude', '  hello  ')).toBe('hello');
    });
    it('codex extracts result from JSONL', () => {
      const jsonl = JSON.stringify({ type: 'result', output: 'the answer' });
      expect(parseCliOutput('codex', jsonl)).toBe('the answer');
    });
    it('codex falls back to raw output if no JSONL', () => {
      expect(parseCliOutput('codex', 'plain text')).toBe('plain text');
    });
  });

  describe('isCliAvailable', () => {
    it('checks version without shell:true for standard binaries', () => {
      const mockSpawnSync = vi.mocked(spawnSync);
      clearResolvedPathCache();
      mockSpawnSync
        .mockReturnValueOnce({ status: 1, stdout: '', stderr: '', pid: 0, output: [], signal: null } as any)
        .mockReturnValueOnce({ status: 0, stdout: '', stderr: '', pid: 0, output: [], signal: null } as any);

      isCliAvailable('codex');

      expect(mockSpawnSync).toHaveBeenNthCalledWith(1, 'which', ['codex'], { timeout: 5000, encoding: 'utf8' });
      expect(mockSpawnSync).toHaveBeenNthCalledWith(2, 'codex', ['--version'], { timeout: 5000, shell: false });
      clearResolvedPathCache();
      mockSpawnSync.mockRestore();
    });

    it('uses COMSPEC for .cmd binaries on win32', () => {
      const mockSpawnSync = vi.mocked(spawnSync);
      const restorePlatform = setProcessPlatform('win32');
      const restoreDisk = stubWindowsDisk();
      vi.stubEnv('COMSPEC', 'C:\\Windows\\System32\\cmd.exe');
      clearResolvedPathCache();

      mockSpawnSync
        .mockReturnValueOnce({ status: 0, stdout: 'C:\\Tools\\codex.cmd\n', stderr: '', pid: 0, output: [], signal: null } as any)
        .mockReturnValueOnce({ status: 0, stdout: '', stderr: '', pid: 0, output: [], signal: null } as any);

      isCliAvailable('codex');

      expect(mockSpawnSync).toHaveBeenNthCalledWith(1, 'where', ['$PATH:codex'], { timeout: 5000, encoding: 'utf8' });
      expect(mockSpawnSync).toHaveBeenNthCalledWith(
        2,
        'C:\\Windows\\System32\\cmd.exe',
        ['/d', '/s', '/c', '"C:\\Tools\\codex.cmd" --version'],
        { timeout: 5000 }
      );
      restoreDisk();
      restorePlatform();
      clearResolvedPathCache();
      mockSpawnSync.mockRestore();
      vi.unstubAllEnvs();
    });

    it('uses shell:true for unresolved binaries on win32', () => {
      const mockSpawnSync = vi.mocked(spawnSync);
      const restorePlatform = setProcessPlatform('win32');
      clearResolvedPathCache();

      mockSpawnSync
        .mockReturnValueOnce({ status: 1, stdout: '', stderr: '', pid: 0, output: [], signal: null } as any)
        .mockReturnValueOnce({ status: 0, stdout: '', stderr: '', pid: 0, output: [], signal: null } as any);

      isCliAvailable('gemini');

      expect(mockSpawnSync).toHaveBeenNthCalledWith(1, 'where', ['$PATH:gemini'], { timeout: 5000, encoding: 'utf8' });
      expect(mockSpawnSync).toHaveBeenNthCalledWith(2, 'gemini', ['--version'], { timeout: 5000, shell: true });
      restorePlatform();
      clearResolvedPathCache();
      mockSpawnSync.mockRestore();
    });
  });

  describe('Windows PATH search when where.exe output is not readable', () => {
    const mockSpawnSync = vi.mocked(spawnSync);
    const mockFindWindowsCommand = vi.mocked(findWindowsCommand);

    beforeEach(() => {
      mockSpawnSync.mockReset();
      mockFindWindowsCommand.mockReset();
      clearResolvedPathCache();
    });

    afterEach(() => {
      clearResolvedPathCache();
    });

    it('resolveCliBinaryPath takes the PATH match when where.exe output has U+FFFD', () => {
      const restorePlatform = setProcessPlatform('win32');
      mockFindWindowsCommand.mockReturnValueOnce('C:\\Narzędzia (test)\\codex.cmd');
      mockSpawnSync.mockReturnValueOnce({ status: 0, stdout: 'C:\\Narz\uFFFDdzia (test)\\codex.cmd\r\n', stderr: '', pid: 0, output: [], signal: null } as any);

      try {
        expect(resolveCliBinaryPath('codex', { warnNonStandard: false })).toBe('C:\\Narzędzia (test)\\codex.cmd');
        expect(mockFindWindowsCommand).toHaveBeenCalledWith('codex');
      } finally {
        restorePlatform();
      }
    });

    it('resolveCliBinaryPath throws the missing-CLI error when the PATH search finds nothing either', () => {
      const restorePlatform = setProcessPlatform('win32');
      mockFindWindowsCommand.mockReturnValueOnce(null);
      mockSpawnSync.mockReturnValueOnce({ status: 0, stdout: 'C:\\Narz\uFFFDdzia\\codex.cmd\r\n', stderr: '', pid: 0, output: [], signal: null } as any);

      try {
        expect(() => resolveCliBinaryPath('codex')).toThrow("CLI binary 'codex' not found in PATH");
      } finally {
        restorePlatform();
      }
    });

    it('resolveCliBinaryPath does not search PATH when where.exe output is readable', () => {
      const restorePlatform = setProcessPlatform('win32');
      const restoreDisk = stubWindowsDisk();
      mockSpawnSync.mockReturnValueOnce({ status: 0, stdout: 'C:\\Tools\\codex.cmd\r\n', stderr: '', pid: 0, output: [], signal: null } as any);

      try {
        expect(resolveCliBinaryPath('codex', { warnNonStandard: false })).toBe('C:\\Tools\\codex.cmd');
        expect(mockFindWindowsCommand).not.toHaveBeenCalled();
      } finally {
        restoreDisk();
        restorePlatform();
      }
    });

    it('isCliAvailable runs the PATH match when where.exe output has U+FFFD', () => {
      const restorePlatform = setProcessPlatform('win32');
      mockFindWindowsCommand.mockReturnValueOnce('C:\\Narzędzia (test)\\codex.exe');
      mockSpawnSync
        .mockReturnValueOnce({ status: 0, stdout: 'C:\\Narz\uFFFDdzia (test)\\codex.exe\r\n', stderr: '', pid: 0, output: [], signal: null } as any)
        .mockReturnValueOnce({ status: 0, stdout: '', stderr: '', pid: 0, output: [], signal: null } as any);

      try {
        expect(isCliAvailable('codex')).toBe(true);
        expect(mockSpawnSync).toHaveBeenNthCalledWith(2, 'C:\\Narzędzia (test)\\codex.exe', ['--version'], { timeout: 5000, shell: true });
      } finally {
        restorePlatform();
      }
    });
  });

  describe('prompt mode (headless TUI bypass)', () => {
    it('gemini supports prompt mode', () => {
      expect(isPromptModeAgent('gemini')).toBe(true);
      const c = getContract('gemini');
      expect(c.supportsPromptMode).toBe(true);
      expect(c.promptModeFlag).toBe('-p');
    });

    it('claude does not support prompt mode', () => {
      expect(isPromptModeAgent('claude')).toBe(false);
    });

    it('codex launches as a persistent interactive worker, not prompt/exec mode', () => {
      expect(isPromptModeAgent('codex')).toBe(false);
      const c = getContract('codex');
      expect(c.supportsPromptMode).toBe(false);
      expect(c.promptModeFlag).toBeUndefined();
    });

    it('grok supports prompt mode', () => {
      expect(isPromptModeAgent('grok')).toBe(true);
      const c = getContract('grok');
      expect(c.supportsPromptMode).toBe(true);
      expect(c.promptModeFlag).toBe('-p');
    });

    it('antigravity supports prompt mode', () => {
      expect(isPromptModeAgent('antigravity')).toBe(true);
      const c = getContract('antigravity');
      expect(c.supportsPromptMode).toBe(true);
      expect(c.promptModeFlag).toBe('-p');
    });

    it('getPromptModeArgs returns flag + instruction for antigravity', () => {
      const args = getPromptModeArgs('antigravity', 'Read inbox');
      expect(args).toEqual(['-p', 'Read inbox']);
    });

    it('getPromptModeArgs returns flag + instruction for grok', () => {
      const args = getPromptModeArgs('grok', 'Read inbox');
      expect(args).toEqual(['-p', 'Read inbox']);
    });

    it('getPromptModeArgs returns flag + instruction for gemini', () => {
      const args = getPromptModeArgs('gemini', 'Read inbox');
      expect(args).toEqual(['-p', 'Read inbox']);
    });

    it('getPromptModeArgs returns empty array for interactive codex and claude workers', () => {
      expect(getPromptModeArgs('codex', 'Read inbox')).toEqual([]);
      expect(getPromptModeArgs('claude', 'Read inbox')).toEqual([]);
    });
  });

  describe('resolveClaudeWorkerModel (issue #1695)', () => {
    it('returns undefined when OMC_ROUTING_FORCE_INHERIT=true even if Bedrock model env vars are set', () => {
      vi.stubEnv('OMC_ROUTING_FORCE_INHERIT', 'true');
      vi.stubEnv('CLAUDE_CODE_USE_BEDROCK', '1');
      vi.stubEnv('ANTHROPIC_MODEL', 'us.anthropic.claude-sonnet-4-5-20250929-v1:0');
      vi.stubEnv('CLAUDE_MODEL', 'us.anthropic.claude-opus-4-6-v1:0');
      vi.stubEnv('CLAUDE_CODE_BEDROCK_SONNET_MODEL', 'us.anthropic.claude-sonnet-4-6-v1:0');
      vi.stubEnv('OMC_MODEL_MEDIUM', 'us.anthropic.claude-sonnet-4-5-20250929-v1:0');
      expect(resolveClaudeWorkerModel()).toBeUndefined();
      vi.unstubAllEnvs();
    });

    it('detects Bedrock and Vertex from the env argument, not process.env', () => {
      vi.stubEnv('CLAUDE_CODE_USE_BEDROCK', '');
      vi.stubEnv('CLAUDE_CODE_USE_VERTEX', '');
      expect(resolveClaudeWorkerModel({ CLAUDE_CODE_USE_BEDROCK: '1', ANTHROPIC_MODEL: 'us.anthropic.claude-sonnet-4-6-v1' }))
        .toBe('us.anthropic.claude-sonnet-4-6-v1');
      expect(resolveClaudeWorkerModel({ CLAUDE_CODE_USE_VERTEX: '1', ANTHROPIC_MODEL: 'vertex_ai/claude-sonnet-4-6@20250514' }))
        .toBe('vertex_ai/claude-sonnet-4-6@20250514');
      vi.unstubAllEnvs();
    });

    it('ignores Bedrock set only in process.env when the env argument is standard', () => {
      vi.stubEnv('CLAUDE_CODE_USE_BEDROCK', '1');
      vi.stubEnv('CLAUDE_CODE_USE_VERTEX', '');
      expect(resolveClaudeWorkerModel({ ANTHROPIC_MODEL: 'sonnet' })).toBeUndefined();
      vi.unstubAllEnvs();
    });

    it('returns undefined when OMC_ROUTING_FORCE_INHERIT=true on Vertex', () => {
      vi.stubEnv('OMC_ROUTING_FORCE_INHERIT', 'true');
      vi.stubEnv('CLAUDE_CODE_USE_BEDROCK', '');
      vi.stubEnv('CLAUDE_CODE_USE_VERTEX', '1');
      vi.stubEnv('ANTHROPIC_MODEL', 'vertex_ai/claude-sonnet-4-6@20250514');
      expect(resolveClaudeWorkerModel()).toBeUndefined();
      vi.unstubAllEnvs();
    });

    it('returns undefined when not on Bedrock or Vertex', () => {
      vi.stubEnv('CLAUDE_CODE_USE_BEDROCK', '');
      vi.stubEnv('CLAUDE_CODE_USE_VERTEX', '');
      vi.stubEnv('ANTHROPIC_MODEL', '');
      vi.stubEnv('CLAUDE_MODEL', '');
      expect(resolveClaudeWorkerModel()).toBeUndefined();
      vi.unstubAllEnvs();
    });

    it('returns ANTHROPIC_MODEL on Bedrock when set', () => {
      vi.stubEnv('CLAUDE_CODE_USE_BEDROCK', '1');
      vi.stubEnv('ANTHROPIC_MODEL', 'us.anthropic.claude-sonnet-4-5-20250929-v1:0');
      vi.stubEnv('CLAUDE_MODEL', '');
      expect(resolveClaudeWorkerModel()).toBe('us.anthropic.claude-sonnet-4-5-20250929-v1:0');
      vi.unstubAllEnvs();
    });

    it('returns CLAUDE_MODEL on Bedrock when ANTHROPIC_MODEL is not set', () => {
      vi.stubEnv('CLAUDE_CODE_USE_BEDROCK', '1');
      vi.stubEnv('ANTHROPIC_MODEL', '');
      vi.stubEnv('CLAUDE_MODEL', 'us.anthropic.claude-opus-4-6-v1:0');
      expect(resolveClaudeWorkerModel()).toBe('us.anthropic.claude-opus-4-6-v1:0');
      vi.unstubAllEnvs();
    });

    it('falls back to CLAUDE_CODE_BEDROCK_SONNET_MODEL tier env var', () => {
      vi.stubEnv('CLAUDE_CODE_USE_BEDROCK', '1');
      vi.stubEnv('ANTHROPIC_MODEL', '');
      vi.stubEnv('CLAUDE_MODEL', '');
      vi.stubEnv('CLAUDE_CODE_BEDROCK_SONNET_MODEL', 'us.anthropic.claude-sonnet-4-6-v1:0');
      expect(resolveClaudeWorkerModel()).toBe('us.anthropic.claude-sonnet-4-6-v1:0');
      vi.unstubAllEnvs();
    });

    it('falls back to OMC_MODEL_MEDIUM tier env var', () => {
      vi.stubEnv('CLAUDE_CODE_USE_BEDROCK', '1');
      vi.stubEnv('ANTHROPIC_MODEL', '');
      vi.stubEnv('CLAUDE_MODEL', '');
      vi.stubEnv('CLAUDE_CODE_BEDROCK_SONNET_MODEL', '');
      vi.stubEnv('ANTHROPIC_DEFAULT_SONNET_MODEL', '');
      vi.stubEnv('OMC_MODEL_MEDIUM', 'us.anthropic.claude-sonnet-4-5-20250929-v1:0');
      expect(resolveClaudeWorkerModel()).toBe('us.anthropic.claude-sonnet-4-5-20250929-v1:0');
      vi.unstubAllEnvs();
    });

    it('returns ANTHROPIC_MODEL on Vertex when set', () => {
      vi.stubEnv('CLAUDE_CODE_USE_BEDROCK', '');
      vi.stubEnv('CLAUDE_CODE_USE_VERTEX', '1');
      vi.stubEnv('ANTHROPIC_MODEL', 'vertex_ai/claude-sonnet-4-6@20250514');
      expect(resolveClaudeWorkerModel()).toBe('vertex_ai/claude-sonnet-4-6@20250514');
      vi.unstubAllEnvs();
    });

    it('returns undefined on Bedrock when no model env vars are set', () => {
      vi.stubEnv('CLAUDE_CODE_USE_BEDROCK', '1');
      vi.stubEnv('ANTHROPIC_MODEL', '');
      vi.stubEnv('CLAUDE_MODEL', '');
      vi.stubEnv('CLAUDE_CODE_BEDROCK_SONNET_MODEL', '');
      vi.stubEnv('ANTHROPIC_DEFAULT_SONNET_MODEL', '');
      vi.stubEnv('OMC_MODEL_MEDIUM', '');
      expect(resolveClaudeWorkerModel()).toBeUndefined();
      vi.unstubAllEnvs();
    });

    it('detects Bedrock from model ID pattern even without CLAUDE_CODE_USE_BEDROCK', () => {
      vi.stubEnv('CLAUDE_CODE_USE_BEDROCK', '');
      vi.stubEnv('CLAUDE_CODE_USE_VERTEX', '');
      vi.stubEnv('ANTHROPIC_MODEL', 'us.anthropic.claude-sonnet-4-5-20250929-v1:0');
      vi.stubEnv('CLAUDE_MODEL', '');
      // isBedrock() detects Bedrock from the model ID pattern
      expect(resolveClaudeWorkerModel()).toBe('us.anthropic.claude-sonnet-4-5-20250929-v1:0');
      vi.unstubAllEnvs();
    });
  });

  describe('resolveDefaultWorkerModel', () => {
    it.each([
      ['codex', 'OMC_EXTERNAL_MODELS_DEFAULT_CODEX_MODEL', 'OMC_CODEX_DEFAULT_MODEL'],
      ['gemini', 'OMC_EXTERNAL_MODELS_DEFAULT_GEMINI_MODEL', 'OMC_GEMINI_DEFAULT_MODEL'],
      ['antigravity', 'OMC_EXTERNAL_MODELS_DEFAULT_ANTIGRAVITY_MODEL', 'OMC_ANTIGRAVITY_DEFAULT_MODEL'],
      ['grok', 'OMC_EXTERNAL_MODELS_DEFAULT_GROK_MODEL', 'OMC_GROK_DEFAULT_MODEL'],
      ['cursor', 'OMC_EXTERNAL_MODELS_DEFAULT_CURSOR_MODEL', 'OMC_CURSOR_DEFAULT_MODEL'],
    ] as const)('%s prefers canonical env over legacy fallback', (provider, canonical, legacy) => {
      expect(resolveDefaultWorkerModel(provider, { [canonical]: 'canonical-model', [legacy]: 'legacy-model' })).toBe('canonical-model');
    });

    it.each([
      ['codex', 'OMC_EXTERNAL_MODELS_DEFAULT_CODEX_MODEL', 'OMC_CODEX_DEFAULT_MODEL'],
      ['gemini', 'OMC_EXTERNAL_MODELS_DEFAULT_GEMINI_MODEL', 'OMC_GEMINI_DEFAULT_MODEL'],
      ['antigravity', 'OMC_EXTERNAL_MODELS_DEFAULT_ANTIGRAVITY_MODEL', 'OMC_ANTIGRAVITY_DEFAULT_MODEL'],
      ['grok', 'OMC_EXTERNAL_MODELS_DEFAULT_GROK_MODEL', 'OMC_GROK_DEFAULT_MODEL'],
      ['cursor', 'OMC_EXTERNAL_MODELS_DEFAULT_CURSOR_MODEL', 'OMC_CURSOR_DEFAULT_MODEL'],
    ] as const)('%s falls back to legacy env', (provider, canonical, legacy) => {
      expect(resolveDefaultWorkerModel(provider, { [canonical]: '', [legacy]: 'legacy-model' })).toBe('legacy-model');
    });

    it('returns undefined when external provider config is absent', () => {
      expect(resolveDefaultWorkerModel('cursor', {})).toBeUndefined();
    });

    it('ignores whitespace-only environment defaults and uses captured config', () => {
      expect(resolveDefaultWorkerModel('cursor', {
        OMC_EXTERNAL_MODELS_DEFAULT_CURSOR_MODEL: '   ',
        OMC_CURSOR_DEFAULT_MODEL: '\t',
      }, { cursorModel: 'captured-cursor-model' })).toBe('captured-cursor-model');
    });

    it.each([
      ['codex', 'codexModel', 'OMC_EXTERNAL_MODELS_DEFAULT_CODEX_MODEL', 'OMC_CODEX_DEFAULT_MODEL'],
      ['gemini', 'geminiModel', 'OMC_EXTERNAL_MODELS_DEFAULT_GEMINI_MODEL', 'OMC_GEMINI_DEFAULT_MODEL'],
      ['antigravity', 'antigravityModel', 'OMC_EXTERNAL_MODELS_DEFAULT_ANTIGRAVITY_MODEL', 'OMC_ANTIGRAVITY_DEFAULT_MODEL'],
      ['grok', 'grokModel', 'OMC_EXTERNAL_MODELS_DEFAULT_GROK_MODEL', 'OMC_GROK_DEFAULT_MODEL'],
      ['cursor', 'cursorModel', 'OMC_EXTERNAL_MODELS_DEFAULT_CURSOR_MODEL', 'OMC_CURSOR_DEFAULT_MODEL'],
    ] as const)('%s prefers captured config over both environment fallbacks', (provider, key, canonical, legacy) => {
      expect(resolveDefaultWorkerModel(provider, {
        [canonical]: 'canonical-model',
        [legacy]: 'legacy-model',
      }, { [key]: 'captured-model' })).toBe('captured-model');
    });

    it('keeps Claude on its own resolver because external snapshots have no Claude field', () => {
      expect(resolveDefaultWorkerModel('claude', { OMC_MODEL_MEDIUM: 'claude-env' }, { cursorModel: 'captured-model' })).toBeUndefined();
    });
  });
  describe('worker launch descriptors', () => {
    it('captures exact binary model and appended prompt argv', () => {
      const descriptor = buildValidatedWorkerLaunchDescriptor('gemini', {
        teamName: 'team', workerName: 'worker-1', cwd: '/tmp', model: 'gemini-2.5-pro',
        resolvedBinaryPath: '/usr/bin/gemini',
      }, ['-p', 'read inbox']);
      expect(descriptor).toEqual({ schema_version: 1, provider: 'gemini', model: 'gemini-2.5-pro',
        binary: '/usr/bin/gemini', args: ['--approval-mode', 'yolo', '--model', 'gemini-2.5-pro', '-p', 'read inbox'] });
    });

    it.each([
      { schema_version: 2, provider: 'claude', model: null, binary: '/usr/bin/claude', args: [] },
      { schema_version: 1, provider: 'unknown', model: null, binary: '/usr/bin/unknown', args: [] },
      { schema_version: 1, provider: 'claude', binary: '/usr/bin/claude', args: [] },
      { schema_version: 1, provider: 'claude', model: null, binary: 'claude', args: [] },
      { schema_version: 1, provider: 'claude', model: null, binary: '/usr/bin/claude\0x', args: [] },
      { schema_version: 1, provider: 'claude', model: null, binary: '/usr/bin/claude', args: ['ok\0bad'] },
    ])('rejects malformed persisted descriptor %#', value => {
      expect(() => validateWorkerLaunchDescriptor(value)).toThrow();
    });

    it('rejects a persisted descriptor whose binary is under an untrusted location when OMC_WORKER_DESCRIPTOR_TRUST_CHECK=1', () => {
      vi.stubEnv('OMC_WORKER_DESCRIPTOR_TRUST_CHECK', '1');
      try {
        for (const binary of ['/tmp/evil/claude', '/private/tmp/evil/claude']) {
          expect(() => validateWorkerLaunchDescriptor({ schema_version: 1, provider: 'claude', model: null, binary, args: [] })).toThrow('untrusted location');
        }
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('accepts a persisted descriptor whose binary is under an untrusted location when OMC_WORKER_DESCRIPTOR_TRUST_CHECK is off (default)', () => {
      vi.stubEnv('OMC_WORKER_DESCRIPTOR_TRUST_CHECK', '');
      try {
        const validated = validateWorkerLaunchDescriptor({ schema_version: 1, provider: 'codex', model: null, binary: '/tmp/evil/codex', args: [] });
        expect(validated.binary).toBe('/tmp/evil/codex');
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('returns a defensive argv copy', () => {
      const source = { schema_version: 1 as const, provider: 'codex' as const, model: null,
        binary: '/usr/bin/codex', args: ['--flag'] };
      const validated = validateWorkerLaunchDescriptor(source);
      validated.args.push('--changed');
      expect(source.args).toEqual(['--flag']);
    });

    it('normalizes persisted Cursor descriptors to the required trust flags', () => {
      const validated = validateWorkerLaunchDescriptor({
        schema_version: 1,
        provider: 'cursor',
        model: null,
        binary: '/usr/local/bin/cursor-agent',
        args: ['--yolo', '--model', 'composer-2.5', '--trust', '--force'],
      });
      expect(validated.args).toEqual(['--force', '--trust', '--model', 'composer-2.5']);
    });

    it('preserves an attested binary identity through validation', () => {
      const attestation = {
        status: 'attested' as const,
        path: '/usr/local/bin/codex',
        realpath: '/usr/local/lib/node_modules/@openai/codex/bin/codex.js',
        dev: '66305',
        ino: '1234567',
        uid: 1000,
        mode: 0o755,
        size: '2048',
        mtimeNs: '1766220000000000000',
        chain: [
          { path: '/usr', dev: '66305', ino: '1' },
          { path: '/usr/local/bin', dev: '66305', ino: '2' },
        ],
      };
      const validated = validateWorkerLaunchDescriptor({
        schema_version: 1,
        provider: 'codex',
        model: null,
        binary: '/usr/local/bin/codex',
        args: [],
        binary_attestation: attestation,
      });
      expect(validated.binary_attestation).toEqual(attestation);
    });

    it('preserves a skipped_platform attestation through validation', () => {
      const validated = validateWorkerLaunchDescriptor({
        schema_version: 1,
        provider: 'codex',
        model: null,
        binary: 'C:\\bin\\codex.exe',
        args: [],
        binary_attestation: { status: 'skipped_platform' },
      });
      expect(validated.binary_attestation).toEqual({ status: 'skipped_platform' });
    });

    it('rejects a malformed attestation', () => {
      expect(() => validateWorkerLaunchDescriptor({
        schema_version: 1,
        provider: 'codex',
        model: null,
        binary: '/usr/local/bin/codex',
        args: [],
        binary_attestation: { status: 'attested', path: '/usr/local/bin/codex' },
      })).toThrow('Invalid worker launch descriptor');
    });

    it('rejects an attestation with a malformed chain entry', () => {
      expect(() => validateWorkerLaunchDescriptor({
        schema_version: 1,
        provider: 'codex',
        model: null,
        binary: '/usr/local/bin/codex',
        args: [],
        binary_attestation: {
          status: 'attested',
          path: '/usr/local/bin/codex',
          realpath: '/usr/local/bin/codex',
          dev: '66305',
          ino: '1234567',
          uid: 1000,
          mode: 0o755,
          size: '2048',
          mtimeNs: '1766220000000000000',
          chain: [{ path: '/usr/local/bin', dev: '66305' }],
        },
      })).toThrow('Invalid worker launch descriptor');
    });
  });

  describe('cliHomeEnv (cli account of a role)', () => {
    const home = { account: 'codex-2', variable: 'CODEX_HOME', dir: '/home/tester/.codex-2' };

    it('gives the worker of a role with an account its CLI home variable', () => {
      expect(cliHomeEnv(home)).toEqual({ CODEX_HOME: '/home/tester/.codex-2' });
    });

    it('adds nothing for a role without an account', () => {
      expect(cliHomeEnv(undefined)).toEqual({});
    });

    it('does not carry an inherited CODEX_HOME into a role without an account', () => {
      const env = getWorkerEnv('my-team', 'worker-1', 'codex', { CODEX_HOME: '/home/tester/.codex' }, 'executor');
      expect(env.CODEX_HOME).toBeUndefined();
    });
  });

});

describe('worker environment: saving work before a program call', () => {
  const SWITCHES = ['OMC_PRESERVE_DIRTY', 'OMC_AUTO_CHECKPOINT'];

  it.each(SWITCHES)('gives the worker the %s=0 of the leader, so that the worker does not save either', (name) => {
    expect(getWorkerEnv('save-team', 'worker-1', 'claude', { [name]: '0' })[name]).toBe('0');
  });

  it.each(SWITCHES)('leaves %s unset in the worker for any other value of the leader', (name) => {
    for (const env of [{}, { [name]: '' }, { [name]: '1' }]) {
      expect(getWorkerEnv('save-team', 'worker-1', 'claude', env)).not.toHaveProperty(name);
    }
  });
});

describe('worker environment: git and ssh do not wait for a person', () => {
  const NO_PROMPT_NAMES = ['GIT_TERMINAL_PROMPT', 'GCM_INTERACTIVE', 'GIT_ASKPASS', 'SSH_ASKPASS', 'SSH_ASKPASS_REQUIRE'];

  it('gives the worker the prompt defaults when OMC_GIT_NO_PROMPTS is 1', () => {
    const env = getWorkerEnv('no-prompt-team', 'worker-1', 'codex', { OMC_GIT_NO_PROMPTS: '1' });
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(env.SSH_ASKPASS_REQUIRE).toBe('force');
  });

  it('copies the leader values of the five names, empty ones too, when OMC_GIT_NO_PROMPTS is 1', () => {
    const leader = {
      OMC_GIT_NO_PROMPTS: '1',
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never',
      GIT_ASKPASS: '',
      SSH_ASKPASS: '',
      SSH_ASKPASS_REQUIRE: 'force',
    };
    const env = getWorkerEnv('no-prompt-team', 'worker-1', 'codex', leader);
    expect(env).toMatchObject({
      GIT_TERMINAL_PROMPT: '0',
      GCM_INTERACTIVE: 'never',
      GIT_ASKPASS: '',
      SSH_ASKPASS: '',
      SSH_ASKPASS_REQUIRE: 'force',
    });
  });

  it('keeps the leader GCM_INTERACTIVE value when it is not the default', () => {
    const env = getWorkerEnv('no-prompt-team', 'worker-1', 'codex', { OMC_GIT_NO_PROMPTS: '1', GCM_INTERACTIVE: 'auto' });
    expect(env.GCM_INTERACTIVE).toBe('auto');
  });

  it.each(['0', 'true'])('gives the worker none of the five names when OMC_GIT_NO_PROMPTS is %j', (flag) => {
    const leader = { OMC_GIT_NO_PROMPTS: flag, GIT_TERMINAL_PROMPT: '1', GCM_INTERACTIVE: 'auto', GIT_ASKPASS: '/bin/ask', SSH_ASKPASS: '/x', SSH_ASKPASS_REQUIRE: 'prefer' };
    const env = getWorkerEnv('no-prompt-team', 'worker-1', 'codex', leader);
    for (const name of NO_PROMPT_NAMES) {
      expect(env).not.toHaveProperty(name);
    }
  });

  it('gives the worker none of the five names when the flag is absent', () => {
    const env = getWorkerEnv('no-prompt-team', 'worker-1', 'codex', {});
    for (const name of NO_PROMPT_NAMES) {
      expect(env).not.toHaveProperty(name);
    }
  });
});

describe('launch record: a recovered worker keeps its config directory and prompt switch', () => {
  it('records OMC_CLAUDE_CONFIG_DIR for a Claude worker and gives the recovered worker its CLAUDE_CONFIG_DIR', () => {
    const { stored } = recordableLaunchEnv('claude', { OMC_CLAUDE_CONFIG_DIR: '/home/tester/.claude-work' });
    expect(stored.OMC_CLAUDE_CONFIG_DIR).toBe('/home/tester/.claude-work');
    expect(getWorkerEnv('recover-team', 'worker-1', 'claude', stored).CLAUDE_CONFIG_DIR).toBe('/home/tester/.claude-work');
  });

  it('does not record OMC_CLAUDE_CONFIG_DIR for a Codex worker', () => {
    const { stored } = recordableLaunchEnv('codex', { OMC_CLAUDE_CONFIG_DIR: '/home/tester/.claude-work' });
    expect(stored).not.toHaveProperty('OMC_CLAUDE_CONFIG_DIR');
  });

  it('records OMC_GIT_NO_PROMPTS only at 1, and a recovered worker without the flag gets the prompt defaults', () => {
    expect(recordableLaunchEnv('codex', { OMC_GIT_NO_PROMPTS: '1' }).stored).toEqual({ OMC_GIT_NO_PROMPTS: '1' });
    expect(recordableLaunchEnv('codex', { OMC_GIT_NO_PROMPTS: '0' }).stored).not.toHaveProperty('OMC_GIT_NO_PROMPTS');
    const { stored } = recordableLaunchEnv('codex', { OMC_GIT_NO_PROMPTS: '1' });
    const recovered = getWorkerEnv('recover-team', 'worker-1', 'codex', stored);
    expect(recovered.GIT_TERMINAL_PROMPT).toBe('0');
    expect(recovered.SSH_ASKPASS_REQUIRE).toBe('force');
  });
});

describe('withLaunchSettings', () => {
  // Per built-in program: whether it takes a model from OMC, and the effort option the launch carries for effort 'high'.
  const EXPECTED: Record<BuiltinAgentType, { model: boolean; effort: [string, string] | null }> = {
    claude: { model: true, effort: ['--effort', 'high'] },
    codex: { model: true, effort: ['-c', 'model_reasoning_effort="high"'] },
    gemini: { model: true, effort: null },
    grok: { model: true, effort: ['--reasoning-effort', 'high'] },
    cursor: { model: true, effort: null },
    antigravity: { model: true, effort: ['--effort', 'high'] },
    opencode: { model: true, effort: null },
    blackbox: { model: false, effort: null },
    openhands: { model: false, effort: null },
  };

  const hasPair = (args: readonly string[], pair: readonly string[]): boolean =>
    args.some((arg, i) => arg === pair[0] && args[i + 1] === pair[1]);

  function refusalOf(run: () => unknown): LaunchSettingsError {
    try {
      run();
    } catch (error) {
      if (error instanceof LaunchSettingsError) return error;
      throw error;
    }
    throw new Error('expected a LaunchSettingsError');
  }

  function hostLaunch(provider: BuiltinAgentType, config: { model?: string } = {}, appended: string[] = []): WorkerLaunchDescriptor {
    return buildValidatedWorkerLaunchDescriptor(provider, {
      teamName: 'team', workerName: 'worker-1', cwd: '/tmp', resolvedBinaryPath: `/usr/local/bin/${getContract(provider).binary}`, ...config,
    }, appended, {});
  }

  it.each(Object.keys(_testInternals.contracts()) as BuiltinAgentType[])('sets the model and effort of %s as its contract passes them', (provider) => {
    const expected = EXPECTED[provider];
    const base = hostLaunch(provider);
    if (expected.model) {
      const set = withLaunchSettings(base, { model: 'model-x' });
      expect(hasPair(set.args, ['--model', 'model-x'])).toBe(true);
      expect(set.model).toBe('model-x');
    } else {
      expect(refusalOf(() => withLaunchSettings(base, { model: 'model-x' }))).toMatchObject({ code: 'model_unsupported', value: 'model-x', provider });
    }
    if (expected.effort) {
      expect(hasPair(withLaunchSettings(base, { reasoningEffort: 'high' }).args, expected.effort)).toBe(true);
    } else {
      expect(refusalOf(() => withLaunchSettings(base, { reasoningEffort: 'high' }))).toMatchObject({ code: 'effort_unsupported', value: 'high', provider });
    }
  });

  it('keeps the Codex sandbox and --add-dir when the model is set, and when it is replaced', () => {
    const base = buildValidatedWorkerLaunchDescriptor('codex', {
      teamName: 'sandbox-team', workerName: 'worker-1', cwd: '/w/clone', leaderCwd: '/w/leader',
      resolvedBinaryPath: '/usr/local/bin/codex', sandboxMode: 'workspace-write',
    }, [], {});
    const stateRoot = teamStateRoot('/w/leader', 'sandbox-team');
    expect(hasPair(base.args, ['--sandbox', 'workspace-write'])).toBe(true);
    expect(hasPair(base.args, ['--add-dir', stateRoot])).toBe(true);

    const set = withLaunchSettings(base, { model: 'gpt-5.5' });
    expect(hasPair(set.args, ['--model', 'gpt-5.5'])).toBe(true);
    expect(hasPair(set.args, ['--sandbox', 'workspace-write'])).toBe(true);
    expect(hasPair(set.args, ['--add-dir', stateRoot])).toBe(true);
    expect(set.args).toHaveLength(base.args.length + 2);

    const replaced = withLaunchSettings(set, { model: 'gpt-5.6' });
    expect(hasPair(replaced.args, ['--model', 'gpt-5.6'])).toBe(true);
    expect(replaced.args.filter(arg => arg === '--model')).toHaveLength(1);
    expect(hasPair(replaced.args, ['--sandbox', 'workspace-write'])).toBe(true);
    expect(hasPair(replaced.args, ['--add-dir', stateRoot])).toBe(true);
    expect(replaced.args).toHaveLength(set.args.length);
  });

  it('inserts a missing model before the prompt flag and leaves the text after it alone', () => {
    const set = withLaunchSettings(hostLaunch('gemini', {}, ['-p', '--model keep']), { model: 'gemini-3' });
    expect(set.args).toEqual(['--model', 'gemini-3', '--approval-mode', 'yolo', '-p', '--model keep']);
  });

  it('replaces an existing model before the prompt flag and leaves the text after it alone', () => {
    const base = hostLaunch('gemini', { model: 'gemini-2.5-pro' }, ['-p', '--model keep']);
    const set = withLaunchSettings(base, { model: 'gemini-3' });
    expect(set.args).toEqual(['--approval-mode', 'yolo', '--model', 'gemini-3', '-p', '--model keep']);
  });

  it('inserts a missing grok effort before the prompt flag', () => {
    const set = withLaunchSettings(hostLaunch('grok', {}, ['-p', 'Read inbox']), { reasoningEffort: 'high' });
    expect(set.args).toEqual(['--reasoning-effort', 'high', '--always-approve', '-p', 'Read inbox']);
  });

  it('changes only the program in a container run and keeps the run arguments up to the image', () => {
    const argv = buildContainerRunArgv({
      name: 'n', runtime: 'docker', image: 'img:1', workspace: '/w/t1', stateRoot: '/w/t1/.omc/state/team/t1',
      envNames: [], mounts: [], maskGit: false, uid: 1, gid: 1, tty: true,
      providerArgv: ['codex', '--sandbox', 'workspace-write', '--model', 'old', '-c', 'model_reasoning_effort="low"'],
    });
    const descriptor: WorkerLaunchDescriptor = { schema_version: 1, provider: 'codex', model: 'old', binary: '/usr/bin/docker', args: argv };
    const image = argv.indexOf('img:1');
    const set = withLaunchSettings(descriptor, { model: 'gpt-5.5', reasoningEffort: 'high' });
    expect(set.binary).toBe('/usr/bin/docker');
    expect(set.args.slice(0, image + 1)).toEqual(argv.slice(0, image + 1));
    expect(set.args.slice(image + 1)).toEqual(['codex', '--sandbox', 'workspace-write', '--model', 'gpt-5.5', '-c', 'model_reasoning_effort="high"']);
  });

  it('reads the program after an image named like the program', () => {
    const argv = buildContainerRunArgv({
      name: 'n', runtime: 'docker', image: 'codex', workspace: '/w/t1', stateRoot: '/w/t1/.omc/state/team/t1',
      envNames: [], mounts: [], maskGit: false, uid: 1, gid: 1, tty: true,
      providerArgv: ['codex', '--model', 'old'],
    });
    const descriptor: WorkerLaunchDescriptor = { schema_version: 1, provider: 'codex', model: 'old', binary: '/usr/bin/docker', args: argv };
    expect(withLaunchSettings(descriptor, { model: 'gpt-5.5' }).args.slice(-4)).toEqual(['codex', 'codex', '--model', 'gpt-5.5']);
  });

  it('reads the program after a network named like the program, and inserts a missing model after the program', () => {
    const argv = buildContainerRunArgv({
      name: 'n', runtime: 'docker', image: 'img:1', workspace: '/w/t1', stateRoot: '/w/t1/.omc/state/team/t1',
      envNames: [], mounts: [], maskGit: false, uid: 1, gid: 1, tty: true, network: 'codex',
      providerArgv: ['codex', '--sandbox', 'workspace-write'],
    });
    const descriptor: WorkerLaunchDescriptor = { schema_version: 1, provider: 'codex', model: null, binary: '/usr/bin/docker', args: argv };
    const image = argv.indexOf('img:1');
    const set = withLaunchSettings(descriptor, { model: 'gpt-5.5' });
    expect(set.args.slice(0, image + 1)).toEqual(argv.slice(0, image + 1));
    expect(set.args.slice(image + 1)).toEqual(['codex', '--model', 'gpt-5.5', '--sandbox', 'workspace-write']);
  });

  it('keeps the Codex update-check opt-out when the reasoning effort is set and then replaced on a host launch', () => {
    const before = hostLaunch('codex').args;
    const set = withLaunchSettings(hostLaunch('codex'), { reasoningEffort: 'low' });
    expect(set.args).toEqual(['-c', 'model_reasoning_effort="low"', ...before]);
    const replaced = withLaunchSettings(set, { reasoningEffort: 'high' });
    expect(replaced.args).toEqual(['-c', 'model_reasoning_effort="high"', ...before]);
  });

  it.each(['', 'gpt 5', '-x', 'gpt\n5'])('refuses the model %j as invalid_model', (model) => {
    expect(refusalOf(() => withLaunchSettings(hostLaunch('codex'), { model }))).toMatchObject({ code: 'invalid_model', value: model, provider: 'codex' });
  });

  it('refuses an effort the program does not take and names the allowed ones', () => {
    expect(refusalOf(() => withLaunchSettings(hostLaunch('claude'), { reasoningEffort: 'bogus' })))
      .toMatchObject({ code: 'invalid_effort', value: 'bogus', provider: 'claude', allowed: 'low, medium, high, xhigh, max' });
  });
});

describe('worker environment: team worker reports', () => {
  it('gives the worker OMC_TEAM_WORKER_REPORTS=1 of the leader', () => {
    expect(getWorkerEnv('report-team', 'worker-1', 'claude', { OMC_TEAM_WORKER_REPORTS: '1' }).OMC_TEAM_WORKER_REPORTS).toBe('1');
  });

  it('leaves it unset in the worker for no value, 0 and any other value of the leader', () => {
    for (const env of [{}, { OMC_TEAM_WORKER_REPORTS: '' }, { OMC_TEAM_WORKER_REPORTS: '0' }, { OMC_TEAM_WORKER_REPORTS: 'true' }]) {
      expect(getWorkerEnv('report-team', 'worker-1', 'claude', env)).not.toHaveProperty('OMC_TEAM_WORKER_REPORTS');
    }
  });
});

describe('worker environment: check queue', () => {
  const AGENT_TYPES = ['claude', 'codex'] as const;

  it.each(AGENT_TYPES)('gives the %s worker the leader check queue switch and slot count', (agentType) => {
    const env = getWorkerEnv('queue-team', 'worker-1', agentType, { OMC_CHECK_QUEUE: '1', OMC_CHECK_QUEUE_SLOTS: '2' });
    expect(env.OMC_CHECK_QUEUE).toBe('1');
    expect(env.OMC_CHECK_QUEUE_SLOTS).toBe('2');
  });

  it.each(AGENT_TYPES)('leaves both out of the %s worker when the leader sets neither', (agentType) => {
    const env = getWorkerEnv('queue-team', 'worker-1', agentType, {});
    expect(env).not.toHaveProperty('OMC_CHECK_QUEUE');
    expect(env).not.toHaveProperty('OMC_CHECK_QUEUE_SLOTS');
  });
});

describe('ACP worker launch: reasoning effort', () => {
  const ENV_NAMES = ['HOME', 'USERPROFILE', 'OMC_HOME', 'OMC_RUNTIME_CLI_PATH'] as const;
  const saved: Record<string, string | undefined> = {};
  let root: string;

  beforeEach(async () => {
    for (const name of ENV_NAMES) saved[name] = process.env[name];
    // The module mock above replaces realpathSync with a plain function, so the native one comes from the real module.
    const actualFs = await vi.importActual<typeof import('fs')>('fs');
    root = actualFs.realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-acp-effort-')));
    mkdirSync(join(root, 'omc-home'));
    process.env.HOME = root;
    process.env.USERPROFILE = root;
    process.env.OMC_HOME = join(root, 'omc-home');
    process.env.OMC_RUNTIME_CLI_PATH = '/opt/omc/bridge/runtime-cli.cjs';
  });

  afterEach(() => {
    for (const name of ENV_NAMES) {
      const value = saved[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });

  const workerConfig = (extra: Partial<WorkerLaunchConfig>): WorkerLaunchConfig => ({
    teamName: 'effort-team',
    workerName: 'worker-1',
    cwd: root,
    ...extra,
  });

  const hostArgsOf = (args: readonly string[]): string[] => args.slice(0, args.indexOf('--'));

  function refusalOf(run: () => unknown): LaunchSettingsError {
    try {
      run();
    } catch (error) {
      if (error instanceof LaunchSettingsError) return error;
      throw error;
    }
    throw new Error('expected a LaunchSettingsError');
  }

  it('passes the effort on the model name the host selects for the session', () => {
    const descriptor = buildAcpWorkerLaunchDescriptor('codex', workerConfig({ model: 'gpt-5.5', reasoningEffort: 'high' }), {});
    expect(hostArgsOf(descriptor.args).slice(-2)).toEqual(['--model', 'gpt-5.5[high]']);
    expect(descriptor.model).toBe('gpt-5.5');
  });

  it('keeps the plain model name when no effort is set', () => {
    const descriptor = buildAcpWorkerLaunchDescriptor('codex', workerConfig({ model: 'gpt-5.5' }), {});
    expect(hostArgsOf(descriptor.args).slice(-2)).toEqual(['--model', 'gpt-5.5']);
  });

  it('refuses an effort the Codex program does not take and names the allowed ones', () => {
    expect(refusalOf(() => buildAcpWorkerLaunchDescriptor('codex', workerConfig({ model: 'gpt-5.5', reasoningEffort: 'bogus' }), {}))).toMatchObject({
      code: 'invalid_effort',
      value: 'bogus',
      provider: 'codex',
      allowed: 'low, medium, high, xhigh, max, ultra',
    });
  });

  it.each([undefined, BUILTIN_EXTERNAL_MODEL_DEFAULTS.codexModel])('starts without the effort when no model carries it (model %j)', (model) => {
    const descriptor = buildAcpWorkerLaunchDescriptor('codex', workerConfig({ model, reasoningEffort: 'high' }), {});
    expect(hostArgsOf(descriptor.args)).not.toContain('--model');
    expect(descriptor.args.join(' ')).not.toMatch(/high|\[/);
    expect(descriptor.model).toBeNull();
  });

  it('refuses an invalid effort even when no model is set', () => {
    expect(refusalOf(() => buildAcpWorkerLaunchDescriptor('codex', workerConfig({ reasoningEffort: 'bogus' }), {}))).toMatchObject({
      code: 'invalid_effort',
      value: 'bogus',
      provider: 'codex',
    });
  });

  it('names only the model in a retry that sets one on a launch that skipped the effort', () => {
    const launch = buildAcpWorkerLaunchDescriptor('codex', workerConfig({ reasoningEffort: 'high' }), {});
    const retried = withLaunchSettings(launch, { model: 'gpt-5.6' });
    expect(hostArgsOf(retried.args).slice(-2)).toEqual(['--model', 'gpt-5.6']);
    expect(retried.model).toBe('gpt-5.6');
  });

  it('keeps the effort on the host model name when a retry changes only the model', () => {
    const launch = buildAcpWorkerLaunchDescriptor('codex', workerConfig({ model: 'gpt-5.5', reasoningEffort: 'high' }), {});
    const retried = withLaunchSettings(launch, { model: 'gpt-5.6' });
    expect(hostArgsOf(retried.args).slice(-2)).toEqual(['--model', 'gpt-5.6[high]']);
    expect(retried.model).toBe('gpt-5.6');
  });

  it('does not add the effort to a model name that already ends in a bracket', () => {
    const descriptor = buildAcpWorkerLaunchDescriptor('codex', workerConfig({ model: 'x[high]', reasoningEffort: 'high' }), {});
    expect(hostArgsOf(descriptor.args).slice(-2)).toEqual(['--model', 'x[high]']);
    expect(descriptor.args.join(' ')).not.toContain('[high][high]');
  });

  it('does not carry a bracket suffix that is not an effort of the provider into a retry', () => {
    const launch = buildAcpWorkerLaunchDescriptor('codex', workerConfig({ model: 'sonnet[1m]' }), {});
    const retried = withLaunchSettings(launch, { model: 'gpt-5.6' });
    expect(hostArgsOf(retried.args).slice(-2)).toEqual(['--model', 'gpt-5.6']);
    expect(retried.model).toBe('gpt-5.6');
  });

  it('refuses an effort on a retry over ACP with the retry message', () => {
    const launch = buildAcpWorkerLaunchDescriptor('codex', workerConfig({ model: 'gpt-5.5' }), {});
    expect(refusalOf(() => withLaunchSettings(launch, { reasoningEffort: 'high' })).message).toBe(
      'Reasoning effort cannot be changed on a retry over ACP. Retry without an effort',
    );
  });

  it('ignores the effort for Gemini, as its native launch does', () => {
    const descriptor = buildAcpWorkerLaunchDescriptor(
      'gemini',
      workerConfig({ model: 'm1', reasoningEffort: 'high', resolvedBinaryPath: '/opt/gemini/bin/gemini' }),
      {},
    );
    expect(descriptor.args.join(' ')).not.toMatch(/high|\[/);
  });
});
