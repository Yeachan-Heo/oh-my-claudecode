import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';

const SAVED_ENV_KEYS = ['CLAUDE_CONFIG_DIR', 'CLAUDE_PLUGIN_ROOT', 'OMC_PLUGIN_ROOT', 'OMC_DEV'] as const;
const ORIG_ENV: Record<(typeof SAVED_ENV_KEYS)[number], string | undefined> = {
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  CLAUDE_PLUGIN_ROOT: process.env.CLAUDE_PLUGIN_ROOT,
  OMC_PLUGIN_ROOT: process.env.OMC_PLUGIN_ROOT,
  OMC_DEV: process.env.OMC_DEV,
};
const COLLIDING_SKILL = 'trace';
const OTHER_SKILL = 'verify';

let configDir: string;

async function freshInstaller() {
  vi.resetModules();
  return await import('../index.js');
}

async function installBundledSkills() {
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  const { install } = await freshInstaller();
  const result = install({
    noPlugin: true,
    skipClaudeCheck: true,
    skipHud: true,
    verbose: true,
  });
  return {
    result,
    logs: logSpy.mock.calls.map(([message]) => String(message)).join('\n'),
  };
}

function skillTarget(name: string): string {
  return join(configDir, 'skills', name);
}

function expectCollisionWarning(logs: string, targetDir: string): void {
  expect(logs).toContain(targetDir);
  expect(logs).toContain('user-managed entry');
  expect(logs).toContain('bundled skill was not installed');
  expect(logs).toContain("Remove or rename it to enable OMC's version");
}

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), 'omc-bundled-skill-sync-'));
  for (const key of SAVED_ENV_KEYS) {
    delete process.env[key];
  }
  process.env.CLAUDE_CONFIG_DIR = configDir;
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const key of SAVED_ENV_KEYS) {
    const originalValue = ORIG_ENV[key];
    if (originalValue === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = originalValue;
    }
  }
  rmSync(configDir, { recursive: true, force: true });
});

describe('install() bundled skill destination collisions', () => {
  it('preserves a symlink-to-directory collision and installs other bundled skills', async () => {
    const targetDir = skillTarget(COLLIDING_SKILL);
    const externalDir = join(configDir, 'external-skill');
    mkdirSync(join(configDir, 'skills'), { recursive: true });
    mkdirSync(externalDir);
    writeFileSync(join(externalDir, 'user-content.txt'), 'user-owned content\n');
    symlinkSync(externalDir, targetDir, process.platform === 'win32' ? 'junction' : 'dir');

    const { result, logs } = await installBundledSkills();

    expect(result.success).toBe(true);
    expect(lstatSync(targetDir).isSymbolicLink()).toBe(true);
    expect(readlinkSync(targetDir)).toBe(externalDir);
    expect(readFileSync(join(externalDir, 'user-content.txt'), 'utf8')).toBe('user-owned content\n');
    expect(existsSync(join(externalDir, '.omc-managed'))).toBe(false);
    expect(existsSync(join(configDir, 'skills', OTHER_SKILL, 'SKILL.md'))).toBe(true);
    expect(result.installedSkills).not.toContain(`${COLLIDING_SKILL}/SKILL.md`);
    expect(result.installedSkills).toContain(`${OTHER_SKILL}/SKILL.md`);
    expectCollisionWarning(logs, targetDir);
  });

  it('preserves and skips a dangling symlink without aborting installation', async () => {
    const targetDir = skillTarget(COLLIDING_SKILL);
    const danglingTarget = join(configDir, 'missing-skill-target');
    mkdirSync(join(configDir, 'skills'), { recursive: true });
    symlinkSync(danglingTarget, targetDir, process.platform === 'win32' ? 'junction' : 'dir');

    const { result, logs } = await installBundledSkills();

    expect(result.success).toBe(true);
    expect(lstatSync(targetDir).isSymbolicLink()).toBe(true);
    expect(readlinkSync(targetDir)).toBe(danglingTarget);
    expect(result.installedSkills).not.toContain(`${COLLIDING_SKILL}/SKILL.md`);
    expectCollisionWarning(logs, targetDir);
  });

  it('preserves and skips a regular-file collision', async () => {
    const targetDir = skillTarget(COLLIDING_SKILL);
    const userContent = 'user-owned skill entry\n';
    mkdirSync(join(configDir, 'skills'), { recursive: true });
    writeFileSync(targetDir, userContent);

    const { result, logs } = await installBundledSkills();

    expect(result.success).toBe(true);
    expect(lstatSync(targetDir).isFile()).toBe(true);
    expect(readFileSync(targetDir, 'utf8')).toBe(userContent);
    expect(result.installedSkills).not.toContain(`${COLLIDING_SKILL}/SKILL.md`);
    expectCollisionWarning(logs, targetDir);
  });

  // The marker holds a header line, then one `<sha256>  <path>` line per file OMC placed.
  function markerEntries(markerPath: string): string[] {
    return readFileSync(markerPath, 'utf8').split('\n').slice(1).filter(Boolean).sort();
  }

  function bundledMarkerEntries(bundledDir: string): string[] {
    return (readdirSync(bundledDir, { recursive: true }) as string[])
      .filter((relativePath) => lstatSync(join(bundledDir, relativePath)).isFile())
      .map((relativePath) => {
        const digest = createHash('sha256').update(readFileSync(join(bundledDir, relativePath), 'utf8').replace(/\r\n/g, '\n')).digest('hex');
        return `${digest}  ${relativePath.replace(/\\/g, '/')}`;
      })
      .sort();
  }

  it('force-copies bundled content into an existing OMC-managed skill directory', async () => {
    const targetDir = skillTarget(COLLIDING_SKILL);
    mkdirSync(targetDir, { recursive: true });
    const staleContent = 'stale bundled content\n';
    writeFileSync(join(targetDir, '.omc-managed'), `omc-managed\n${createHash('sha256').update(staleContent).digest('hex')}  SKILL.md\n`);
    writeFileSync(join(targetDir, 'SKILL.md'), staleContent);
    writeFileSync(join(targetDir, 'stale-user-file.txt'), 'preserved by directory merge\n');

    const { result } = await installBundledSkills();
    const { getRuntimePackageRoot } = await freshInstaller();
    const bundledContent = readFileSync(
      join(getRuntimePackageRoot(), 'skills', COLLIDING_SKILL, 'SKILL.md'),
      'utf8',
    );

    expect(result.success).toBe(true);
    expect(result.installedSkills).toContain(`${COLLIDING_SKILL}/SKILL.md`);
    expect(readFileSync(join(targetDir, 'SKILL.md'), 'utf8')).toBe(bundledContent);
    expect(readFileSync(join(targetDir, 'stale-user-file.txt'), 'utf8')).toBe('preserved by directory merge\n');
    expect(markerEntries(join(targetDir, '.omc-managed'))).toEqual(bundledMarkerEntries(join(getRuntimePackageRoot(), 'skills', COLLIDING_SKILL)));
  });

  it('replaces a read-only OMC-owned file with stale content and restores the bundled mode', async () => {
    const { chmodSync, statSync } = await import('node:fs');
    const targetDir = skillTarget(COLLIDING_SKILL);
    mkdirSync(targetDir, { recursive: true });
    const staleContent = 'stale read-only bundled content\n';
    writeFileSync(join(targetDir, '.omc-managed'), `omc-managed\n${createHash('sha256').update(staleContent).digest('hex')}  SKILL.md\n`);
    writeFileSync(join(targetDir, 'SKILL.md'), staleContent);
    chmodSync(join(targetDir, 'SKILL.md'), 0o444);

    const { result } = await installBundledSkills();
    const { getRuntimePackageRoot } = await freshInstaller();
    const bundledPath = join(getRuntimePackageRoot(), 'skills', COLLIDING_SKILL, 'SKILL.md');

    expect(result.success).toBe(true);
    expect(readFileSync(join(targetDir, 'SKILL.md'), 'utf8')).toBe(readFileSync(bundledPath, 'utf8'));
    expect(statSync(join(targetDir, 'SKILL.md')).mode & 0o777).toBe(statSync(bundledPath).mode & 0o777);
  });

  it('skips a user-owned skill directory byte-for-byte and warns', async () => {
    const targetDir = skillTarget(COLLIDING_SKILL);
    const userContent = 'user-owned skill, not the bundled copy\n';
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(join(targetDir, 'SKILL.md'), userContent);

    const { result, logs } = await installBundledSkills();

    expect(result.success).toBe(true);
    expect(readFileSync(join(targetDir, 'SKILL.md'), 'utf8')).toBe(userContent);
    expect(existsSync(join(targetDir, '.omc-managed'))).toBe(false);
    expect(result.installedSkills).not.toContain(`${COLLIDING_SKILL}/SKILL.md`);
    expect(existsSync(join(configDir, '.omc-backups'))).toBe(false);
    expectCollisionWarning(logs, targetDir);
  });

  it('adds only the marker when the skill directory already matches the bundled copy', async () => {
    await installBundledSkills();
    const targetDir = skillTarget(COLLIDING_SKILL);
    rmSync(join(targetDir, '.omc-managed'));

    const { result, logs } = await installBundledSkills();

    expect(result.success).toBe(true);
    expect(readdirSync(join(configDir, 'skills')).some(name => name.includes('.bak-'))).toBe(false);
    expect(logs.split('\n').some(line => line.includes('Backed up'))).toBe(false);
    const { getRuntimePackageRoot } = await freshInstaller();
    expect(markerEntries(join(targetDir, '.omc-managed'))).toEqual(bundledMarkerEntries(join(getRuntimePackageRoot(), 'skills', COLLIDING_SKILL)));
  });

  it('provisions the shared script helpers so copied standalone skill scripts run', async () => {
    const { result } = await installBundledSkills();
    expect(result.success).toBe(true);
    for (const filename of ['glob.mjs', 'regular-file.mjs', 'state-lock.mjs', 'state-root.mjs', 'windows-search.mjs']) {
      expect(existsSync(join(configDir, 'scripts', 'lib', filename)), filename).toBe(true);
    }

    const work = mkdtempSync(join(tmpdir(), 'omc-standalone-skill-work-'));
    try {
      const scorecard = join(work, 'scorecard.json');
      writeFileSync(scorecard, JSON.stringify({ designExists: false }));
      const verdict = spawnSync(
        process.execPath,
        [join(skillTarget('design-audit'), 'scripts', 'verdict.mjs'), scorecard],
        { cwd: work, encoding: 'utf8', env: { ...process.env, CLAUDE_PLUGIN_ROOT: '' } },
      );
      expect(verdict.status, verdict.stderr).toBe(0);
      expect(JSON.parse(verdict.stdout)).toMatchObject({ verdict: 'NEW', total: null });

      const manifestDir = join(work, 'repo');
      mkdirSync(manifestDir);
      writeFileSync(join(manifestDir, 'entry.ts'), 'export const entry = 1;\n');
      const manifest = spawnSync(
        process.execPath,
        [join(skillTarget('learn-codebase'), 'scripts', 'list-sources.mjs'), '--manifest'],
        {
          cwd: manifestDir,
          encoding: 'utf8',
          env: { ...process.env, CLAUDE_PLUGIN_ROOT: '', OMC_STATE_DIR: join(work, 'state') },
        },
      );
      expect(manifest.status, manifest.stderr).toBe(0);
      expect(JSON.parse(manifest.stdout).header.files_text).toBe(1);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('replaces symlinked standalone script helpers without modifying their targets', async () => {
    const libDir = join(configDir, 'scripts', 'lib');
    const external = join(configDir, 'external-state-root.mjs');
    mkdirSync(libDir, { recursive: true });
    writeFileSync(external, 'user-owned helper target\n');
    symlinkSync(external, join(libDir, 'state-root.mjs'));

    const { result } = await installBundledSkills();
    const { getRuntimePackageRoot } = await freshInstaller();

    expect(result.success).toBe(true);
    expect(lstatSync(join(libDir, 'state-root.mjs')).isSymbolicLink()).toBe(false);
    expect(readFileSync(external, 'utf8')).toBe('user-owned helper target\n');
    expect(readFileSync(join(libDir, 'state-root.mjs'), 'utf8')).toBe(
      readFileSync(join(getRuntimePackageRoot(), 'scripts', 'lib', 'state-root.mjs'), 'utf8'),
    );
  });

  it('provisions every module that the copied skill scripts import', async () => {
    const { result } = await installBundledSkills();
    expect(result.success).toBe(true);

    const relativeImport = /(?:^\s*(?:(?:import|export)\b[^'"]*?\bfrom|import|\}\s*from)\s*|\bimport\(\s*)['"](\.{1,2}\/[^'"]+)['"]/gm;
    const skillsDir = join(configDir, 'skills');
    const pending = readdirSync(skillsDir, { recursive: true, encoding: 'utf8' })
      .filter((file) => /\.(?:mjs|cjs|js)$/.test(file))
      .map((file) => join(skillsDir, file));
    const seen = new Set(pending);
    const missing: string[] = [];
    for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
      for (const [, specifier] of readFileSync(file, 'utf8').matchAll(relativeImport)) {
        const target = join(dirname(file), specifier);
        if (!existsSync(target)) {
          missing.push(`${relative(configDir, file)} -> ${specifier}`);
        } else if (!seen.has(target)) {
          seen.add(target);
          pending.push(target);
        }
      }
    }
    expect(missing).toEqual([]);

    const draft = join(configDir, 'draft.md');
    writeFileSync(draft, '## Summary\n');
    const lint = spawnSync(process.execPath, [join(skillsDir, 'issue-create', 'scripts', 'diag.mjs'), '--lint-draft', draft], {
      encoding: 'utf8',
    });
    expect(lint.stderr).toBe('');
    expect(lint.stdout).toContain('missing: ');
  });

  it('records the installed package root beside the standalone script helpers', async () => {
    const { result } = await installBundledSkills();
    const { getRuntimePackageRoot } = await freshInstaller();

    expect(result.success).toBe(true);
    const record = join(configDir, 'scripts', 'lib', 'omc-package-root.json');
    expect(JSON.parse(readFileSync(record, 'utf8'))).toEqual({ packageRoot: getRuntimePackageRoot() });
  });

  it('replaces a symlinked package root record without modifying its target', async () => {
    const libDir = join(configDir, 'scripts', 'lib');
    const record = join(libDir, 'omc-package-root.json');
    const external = join(configDir, 'external-package-root.json');
    mkdirSync(libDir, { recursive: true });
    writeFileSync(external, 'user-owned record target\n');
    symlinkSync(external, record);

    const { result } = await installBundledSkills();
    const { getRuntimePackageRoot } = await freshInstaller();

    expect(result.success).toBe(true);
    expect(lstatSync(record).isSymbolicLink()).toBe(false);
    expect(readFileSync(external, 'utf8')).toBe('user-owned record target\n');
    expect(JSON.parse(readFileSync(record, 'utf8'))).toEqual({ packageRoot: getRuntimePackageRoot() });
  });
});
