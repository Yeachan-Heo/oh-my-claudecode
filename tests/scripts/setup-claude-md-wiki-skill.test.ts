import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = join(import.meta.dirname, '..', '..', 'scripts', 'setup-claude-md.sh');
const USER_CONTENT = 'USER-OWN-WIKI-SKILL-CONTENT';

function extract(pattern: RegExp): string {
  const match = readFileSync(SCRIPT, 'utf8').match(pattern);
  if (!match) throw new Error(`function not found in setup-claude-md.sh: ${pattern.source}`);
  return match[0];
}

function allFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? allFiles(join(dir, entry.name)) : [join(dir, entry.name)],
  );
}

function runWikiSkillInstall(source: string, target: string) {
  const fn = extract(/^install_reference_skill\(\) \{\n[\s\S]*?\n\}\n/m);
  return spawnSync('bash', ['-c', `set -euo pipefail\n${fn}\ninstall_reference_skill "$SRC"\n`], {
    encoding: 'utf8',
    env: { ...process.env, SKILL_TARGET_PATH: target, SRC: source },
    timeout: 30_000,
  });
}

describe.skipIf(process.platform === 'win32')('setup-claude-md.sh wiki skill install', () => {
  let work: string;

  it('writes the OMC marker beside the wiki skill it installs', () => {
    const target = join(work, 'skills', 'wiki', 'SKILL.md');
    const fn = extract(/^install_reference_skill\(\) \{\n[\s\S]*?\n\}\n/m);
    const r = spawnSync('bash', ['-c', `set -euo pipefail\n${fn}\ninstall_reference_skill "$SRC"\n`], {
      encoding: 'utf8',
      env: { ...process.env, SKILL_TARGET_PATH: target, SRC: SCRIPT },
      timeout: 30_000,
    });
    expect(r.status, r.stderr).toBe(0);
    const digest = createHash('sha256').update(readFileSync(target, 'utf8')).digest('hex');
    expect(readFileSync(join(work, 'skills', 'wiki', '.omc-managed'), 'utf8')).toBe(`omc-managed\n${digest}  SKILL.md\n`);
  });

  beforeEach(() => {
    work = mkdtempSync(join(tmpdir(), 's5964-n2-setup-'));
  });

  afterEach(() => {
    rmSync(work, { recursive: true, force: true });
  });

  it('keeps the file the user already has at the wiki skill path', () => {
    const source = join(work, 'canonical-SKILL.md');
    writeFileSync(source, 'CANONICAL-WIKI-SKILL\n');
    const target = join(work, 'home', 'skills', 'wiki', 'SKILL.md');
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `${USER_CONTENT}\n`);

    const fn = extract(/^install_reference_skill\(\) \{\n[\s\S]*?\n\}\n/m);
    const r = spawnSync('bash', ['-c', `set -euo pipefail\n${fn}\ninstall_reference_skill "$SRC"\n`], {
      encoding: 'utf8',
      env: { ...process.env, SKILL_TARGET_PATH: target, SRC: source },
      timeout: 30_000,
    });

    expect(r.status, r.stderr).toBe(0);
    // The user bytes stay on disk: either still in the target or in a copy made before the overwrite.
    expect(allFiles(work).some((file) => readFileSync(file, 'utf8').includes(USER_CONTENT))).toBe(true);
  });

  it('keeps a wiki skill the user edited after install, warns, and leaves the marker unchanged', () => {
    const source = join(work, 'canonical-SKILL.md');
    writeFileSync(source, 'CANONICAL-WIKI-SKILL\n');
    const target = join(work, 'home', 'skills', 'wiki', 'SKILL.md');
    const marker = join(dirname(target), '.omc-managed');

    const install = runWikiSkillInstall(source, target);
    expect(install.status, install.stderr).toBe(0);
    writeFileSync(target, `${USER_CONTENT}\n`);
    const markerBefore = readFileSync(marker, 'utf8');

    const rerun = runWikiSkillInstall(source, target);

    expect(rerun.status, rerun.stderr).toBe(0);
    expect(rerun.stdout).toContain('Warning:');
    expect(readFileSync(target, 'utf8')).toBe(`${USER_CONTENT}\n`);
    expect(readFileSync(marker, 'utf8')).toBe(markerBefore);
  });

  it('updates an unedited wiki skill whose content matches the digest in its marker', () => {
    const source = join(work, 'canonical-SKILL.md');
    writeFileSync(source, 'CANONICAL-WIKI-SKILL v2\n');
    const target = join(work, 'home', 'skills', 'wiki', 'SKILL.md');
    const marker = join(dirname(target), '.omc-managed');
    const oldContent = 'CANONICAL-WIKI-SKILL v1\n';
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, oldContent);
    writeFileSync(marker, `omc-managed\n${createHash('sha256').update(oldContent).digest('hex')}  SKILL.md\n`);

    const r = runWikiSkillInstall(source, target);

    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toContain('Warning:');
    expect(readFileSync(target, 'utf8')).toBe('CANONICAL-WIKI-SKILL v2\n');
    const newDigest = createHash('sha256').update('CANONICAL-WIKI-SKILL v2\n').digest('hex');
    expect(readFileSync(marker, 'utf8')).toBe(`omc-managed\n${newDigest}  SKILL.md\n`);
  });

  it('treats a plugin enabled in project settings as active', () => {
    const configDir = join(work, 'config');
    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, 'settings.json'), '{}\n');
    const project = join(work, 'project');
    mkdirSync(join(project, '.claude'), { recursive: true });
    writeFileSync(
      join(project, '.claude', 'settings.json'),
      JSON.stringify({ enabledPlugins: { 'oh-my-claudecode@omc': true } }),
    );

    const fn = extract(/^plugin_is_active\(\) \{\n[\s\S]*?\nNODE\n\}\n/m);
    const r = spawnSync('bash', ['-c', `set -euo pipefail\n${fn}\nplugin_is_active\n`], {
      cwd: project,
      encoding: 'utf8',
      env: {
        ...process.env,
        CONFIG_DIR: configDir,
        PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ''}`,
      },
      timeout: 30_000,
    });

    expect(r.status, r.stderr).toBe(0);
  });
});
