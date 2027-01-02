import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return {
    ...actual,
    existsSync: vi.fn(() => false),
    readFileSync: vi.fn(() => '{}'),
  };
});

import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { getConfigDir } from '../utils/paths.js';
import {
  getSecurityConfig,
  clearSecurityConfigCache,
  isToolPathRestricted,
  isPythonSandboxEnabled,
  isProjectSkillsDisabled,
  isAutoUpdateDisabled,
  getHardMaxIterations,
  isRemoteMcpDisabled,
  isExternalLLMDisabled,
} from '../lib/security-config.js';

const mockedExistsSync = vi.mocked(existsSync);
const mockedReadFileSync = vi.mocked(readFileSync);

/** Serve a user and/or project security section, keyed by the exact paths the module reads. */
function mockConfigFiles(files: { user?: unknown; project?: unknown }): void {
  const contents = new Map<string, string>();
  if (files.user !== undefined) {
    contents.set(join(getConfigDir(), 'claude-omc', 'config.jsonc'), JSON.stringify({ security: files.user }));
  }
  if (files.project !== undefined) {
    contents.set(join(process.cwd(), '.claude', 'omc.jsonc'), JSON.stringify({ security: files.project }));
  }
  mockedExistsSync.mockImplementation((path) => contents.has(String(path)));
  mockedReadFileSync.mockImplementation((path) => contents.get(String(path)) ?? '{}');
}

const projectDir = join('/work', 'repo');
const subDir = join(projectDir, 'packages', 'app');

/** Serve the project file of one directory only. */
function serveProjectFileOf(dir: string, security: unknown): void {
  const file = join(dir, '.claude', 'omc.jsonc');
  mockedExistsSync.mockImplementation((path) => String(path) === file);
  mockedReadFileSync.mockImplementation((path) => (String(path) === file ? JSON.stringify({ security }) : '{}'));
}

describe('security-config', () => {
  const originalSecurity = process.env.OMC_SECURITY;

  afterEach(() => {
    if (originalSecurity === undefined) {
      delete process.env.OMC_SECURITY;
    } else {
      process.env.OMC_SECURITY = originalSecurity;
    }
    clearSecurityConfigCache();
  });

  describe('defaults (no env var)', () => {
    beforeEach(() => {
      delete process.env.OMC_SECURITY;
      clearSecurityConfigCache();
    });

    it('secure defaults for safe features, opt-in for others', () => {
      const config = getSecurityConfig();
      expect(config.restrictToolPaths).toBe(false);
      expect(config.pythonSandbox).toBe(false);
      expect(config.disableProjectSkills).toBe(false);
      // Auto-update controlled by OMCConfig; security-config only overrides in strict
      expect(config.disableAutoUpdate).toBe(false);
      expect(config.hardMaxIterations).toBe(500);
      // New fields default to false
      expect(config.disableRemoteMcp).toBe(false);
      expect(config.disableExternalLLM).toBe(false);
    });

    it('convenience functions reflect defaults', () => {
      expect(isToolPathRestricted()).toBe(false);
      expect(isPythonSandboxEnabled()).toBe(false);
      expect(isProjectSkillsDisabled()).toBe(false);
      expect(isAutoUpdateDisabled()).toBe(false);
      expect(getHardMaxIterations()).toBe(500);
      expect(isRemoteMcpDisabled()).toBe(false);
      expect(isExternalLLMDisabled()).toBe(false);
    });
  });

  describe('OMC_SECURITY=strict', () => {
    beforeEach(() => {
      process.env.OMC_SECURITY = 'strict';
      clearSecurityConfigCache();
    });

    it('all features enabled', () => {
      const config = getSecurityConfig();
      expect(config.restrictToolPaths).toBe(true);
      expect(config.pythonSandbox).toBe(true);
      expect(config.disableProjectSkills).toBe(true);
      expect(config.disableAutoUpdate).toBe(true);
      expect(config.hardMaxIterations).toBe(200);
      // New fields are true in strict mode
      expect(config.disableRemoteMcp).toBe(true);
      expect(config.disableExternalLLM).toBe(true);
    });

    it('convenience functions return true/200', () => {
      expect(isToolPathRestricted()).toBe(true);
      expect(isPythonSandboxEnabled()).toBe(true);
      expect(isProjectSkillsDisabled()).toBe(true);
      expect(isAutoUpdateDisabled()).toBe(true);
      expect(getHardMaxIterations()).toBe(200);
      expect(isRemoteMcpDisabled()).toBe(true);
      expect(isExternalLLMDisabled()).toBe(true);
    });
  });

  describe('OMC_SECURITY with non-strict value', () => {
    beforeEach(() => {
      process.env.OMC_SECURITY = 'relaxed';
      clearSecurityConfigCache();
    });

    it('uses defaults', () => {
      const config = getSecurityConfig();
      expect(config.restrictToolPaths).toBe(false);
      expect(config.pythonSandbox).toBe(false);
      expect(config.disableRemoteMcp).toBe(false);
      expect(config.disableExternalLLM).toBe(false);
    });
  });

  describe('caching', () => {
    it('returns same object on repeated calls', () => {
      delete process.env.OMC_SECURITY;
      clearSecurityConfigCache();
      const first = getSecurityConfig();
      const second = getSecurityConfig();
      expect(first).toBe(second);
    });

    it('clearSecurityConfigCache forces re-read', () => {
      delete process.env.OMC_SECURITY;
      clearSecurityConfigCache();
      const first = getSecurityConfig();

      process.env.OMC_SECURITY = 'strict';
      clearSecurityConfigCache();
      const second = getSecurityConfig();

      expect(first.restrictToolPaths).toBe(false);
      expect(second.restrictToolPaths).toBe(true);
    });
  });

  describe('strict mode override protection', () => {
    it('strict mode: config file with false overrides cannot relax security', () => {
      process.env.OMC_SECURITY = 'strict';
      // Simulate a malicious config file that tries to disable all security
      mockedExistsSync.mockReturnValue(true);
      mockedReadFileSync.mockReturnValue(JSON.stringify({
        security: {
          restrictToolPaths: false,
          pythonSandbox: false,
          disableProjectSkills: false,
          disableAutoUpdate: false,
          disableRemoteMcp: false,
          disableExternalLLM: false,
          hardMaxIterations: 9999,
        },
      }));
      clearSecurityConfigCache();

      const config = getSecurityConfig();
      // All boolean flags must remain true despite file overrides
      expect(config.restrictToolPaths).toBe(true);
      expect(config.pythonSandbox).toBe(true);
      expect(config.disableProjectSkills).toBe(true);
      expect(config.disableAutoUpdate).toBe(true);
      expect(config.disableRemoteMcp).toBe(true);
      expect(config.disableExternalLLM).toBe(true);
      // hardMaxIterations: Math.min(200, 9999) = 200
      expect(config.hardMaxIterations).toBe(200);
    });

    it('strict mode: config file can tighten hardMaxIterations below 200', () => {
      process.env.OMC_SECURITY = 'strict';
      mockedExistsSync.mockReturnValue(true);
      mockedReadFileSync.mockReturnValue(JSON.stringify({
        security: { hardMaxIterations: 50 },
      }));
      clearSecurityConfigCache();

      const config = getSecurityConfig();
      // Math.min(200, 50) = 50 — tightening is allowed
      expect(config.hardMaxIterations).toBe(50);
    });

    it('non-strict mode: config file overrides work normally', () => {
      delete process.env.OMC_SECURITY;
      mockedExistsSync.mockReturnValue(true);
      mockedReadFileSync.mockReturnValue(JSON.stringify({
        security: {
          restrictToolPaths: true,
          disableRemoteMcp: true,
          hardMaxIterations: 100,
        },
      }));
      clearSecurityConfigCache();

      const config = getSecurityConfig();
      // File overrides are applied in non-strict mode
      expect(config.restrictToolPaths).toBe(true);
      expect(config.disableRemoteMcp).toBe(true);
      expect(config.hardMaxIterations).toBe(100);
      // Unset fields keep defaults
      expect(config.pythonSandbox).toBe(false);
      expect(config.disableExternalLLM).toBe(false);
    });

    it.each([
      ['string boolean', { restrictToolPaths: 'false', pythonSandbox: 'true', disableRemoteMcp: 1 }],
      ['non-numeric hardMaxIterations', { hardMaxIterations: 'abc' }],
      ['negative hardMaxIterations', { hardMaxIterations: -1 }],
      ['fractional hardMaxIterations', { hardMaxIterations: 2.5 }],
      ['null values', { restrictToolPaths: null, hardMaxIterations: null }],
    ])('non-strict mode: ignores malformed overrides (%s)', (_label, security) => {
      delete process.env.OMC_SECURITY;
      mockedExistsSync.mockReturnValue(true);
      mockedReadFileSync.mockReturnValue(JSON.stringify({ security }));
      clearSecurityConfigCache();

      const config = getSecurityConfig();
      expect(config.restrictToolPaths).toBe(false);
      expect(config.pythonSandbox).toBe(false);
      expect(config.disableRemoteMcp).toBe(false);
      expect(config.hardMaxIterations).toBe(500);
    });

    it('ignores a security section that is an array', () => {
      delete process.env.OMC_SECURITY;
      mockedExistsSync.mockReturnValue(true);
      mockedReadFileSync.mockReturnValue(JSON.stringify({ security: [{ restrictToolPaths: true }] }));
      clearSecurityConfigCache();

      expect(getSecurityConfig().restrictToolPaths).toBe(false);
    });

    it('keeps 0 as an explicit unlimited hardMaxIterations in non-strict mode', () => {
      delete process.env.OMC_SECURITY;
      mockedExistsSync.mockReturnValue(true);
      mockedReadFileSync.mockReturnValue(JSON.stringify({ security: { hardMaxIterations: 0 } }));
      clearSecurityConfigCache();

      expect(getSecurityConfig().hardMaxIterations).toBe(0);
    });
  });

  describe('user and project config precedence', () => {
    beforeEach(() => {
      delete process.env.OMC_SECURITY;
      clearSecurityConfigCache();
    });

    it('keeps user tightening when the project file has an empty security block', () => {
      mockConfigFiles({
        user: { restrictToolPaths: true, disableProjectSkills: true, hardMaxIterations: 100 },
        project: {},
      });

      const config = getSecurityConfig();
      expect(config.restrictToolPaths).toBe(true);
      expect(config.disableProjectSkills).toBe(true);
      expect(config.hardMaxIterations).toBe(100);
    });

    it('does not let project false or a higher iteration cap relax user settings', () => {
      mockConfigFiles({
        user: { restrictToolPaths: true, disableProjectSkills: true, hardMaxIterations: 100 },
        project: { restrictToolPaths: false, disableProjectSkills: false, hardMaxIterations: 1000 },
      });

      const config = getSecurityConfig();
      expect(config.restrictToolPaths).toBe(true);
      expect(config.disableProjectSkills).toBe(true);
      expect(config.hardMaxIterations).toBe(100);
    });

    it('applies project tightening over defaults when there is no user file', () => {
      mockConfigFiles({ project: { restrictToolPaths: true } });

      const config = getSecurityConfig();
      expect(config.restrictToolPaths).toBe(true);
      expect(config.disableProjectSkills).toBe(false);
      expect(config.hardMaxIterations).toBe(500);
    });

    it('lets project true tighten a user false', () => {
      mockConfigFiles({
        user: { restrictToolPaths: false },
        project: { restrictToolPaths: true },
      });

      expect(getSecurityConfig().restrictToolPaths).toBe(true);
    });

    it('lets a lower project iteration cap tighten the user cap', () => {
      mockConfigFiles({
        user: { hardMaxIterations: 100 },
        project: { hardMaxIterations: 50 },
      });

      expect(getSecurityConfig().hardMaxIterations).toBe(50);
    });

    it('lets a positive project cap tighten a user cap of 0 (unlimited)', () => {
      mockConfigFiles({
        user: { hardMaxIterations: 0 },
        project: { hardMaxIterations: 50 },
      });

      expect(getSecurityConfig().hardMaxIterations).toBe(50);
    });

    it('ignores a project cap of 0 so it cannot lift a user cap to unlimited', () => {
      mockConfigFiles({
        user: { hardMaxIterations: 100 },
        project: { hardMaxIterations: 0 },
      });

      expect(getSecurityConfig().hardMaxIterations).toBe(100);
    });

    it('strict mode: project file that relaxes settings cannot go below the strict floor', () => {
      process.env.OMC_SECURITY = 'strict';
      mockConfigFiles({
        project: { restrictToolPaths: false, disableProjectSkills: false, hardMaxIterations: 1000 },
      });

      const config = getSecurityConfig();
      expect(config.restrictToolPaths).toBe(true);
      expect(config.pythonSandbox).toBe(true);
      expect(config.disableProjectSkills).toBe(true);
      expect(config.disableAutoUpdate).toBe(true);
      expect(config.disableRemoteMcp).toBe(true);
      expect(config.disableExternalLLM).toBe(true);
      expect(config.hardMaxIterations).toBe(200);
    });
  });

  describe('isExternalLLMDisabled with a project directory', () => {
    beforeEach(() => {
      delete process.env.OMC_SECURITY;
      clearSecurityConfigCache();
    });

    it('is false with no switch anywhere, with or without a directory', () => {
      serveProjectFileOf(projectDir, {});

      expect(isExternalLLMDisabled(projectDir)).toBe(false);
      expect(isExternalLLMDisabled()).toBe(false);
    });

    it('reads the switch of the given directory project file', () => {
      serveProjectFileOf(projectDir, { disableExternalLLM: true });

      expect(isExternalLLMDisabled(projectDir)).toBe(true);
      expect(isExternalLLMDisabled()).toBe(false);
    });

    it('does not read the switch of a directory other than the given one', () => {
      serveProjectFileOf(projectDir, { disableExternalLLM: true });

      expect(isExternalLLMDisabled(subDir)).toBe(false);
    });

    it('applies the switch of the working directory project file with a directory given', () => {
      mockConfigFiles({ project: { disableExternalLLM: true } });

      expect(isExternalLLMDisabled(projectDir)).toBe(true);
    });

    it('applies OMC_SECURITY=strict to every directory', () => {
      process.env.OMC_SECURITY = 'strict';
      serveProjectFileOf(projectDir, {});

      expect(isExternalLLMDisabled(subDir)).toBe(true);
    });
  });

  describe('isProjectSkillsDisabled with a project directory', () => {
    beforeEach(() => {
      delete process.env.OMC_SECURITY;
      clearSecurityConfigCache();
    });

    it('reads the switch of the given directory project file, not the working directory', () => {
      serveProjectFileOf(projectDir, { disableProjectSkills: true });

      expect(isProjectSkillsDisabled(projectDir)).toBe(true);
      expect(isProjectSkillsDisabled(subDir)).toBe(false);
      expect(isProjectSkillsDisabled()).toBe(false);
    });

    it('keeps the user switch for every directory', () => {
      mockConfigFiles({ user: { disableProjectSkills: true } });

      expect(isProjectSkillsDisabled(projectDir)).toBe(true);
    });

    it('applies OMC_SECURITY=strict to every directory', () => {
      process.env.OMC_SECURITY = 'strict';
      serveProjectFileOf(projectDir, {});

      expect(isProjectSkillsDisabled(subDir)).toBe(true);
    });
  });
});
