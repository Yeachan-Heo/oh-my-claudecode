import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative } from 'node:path';
import { compactPluginSkillPayload } from '../../installer/index.js';
import { blockOf, CANDIDATES, bashBlocks, ROOT, runnable, scriptText, skillAndGuide } from '../../__tests__/helpers/omc-doctor-cache-fixture.js';

describe('omc-doctor skill (issue #2254)', () => {
  it('documents CLAUDE.md OMC version drift check against cached plugin version', () => {
    const skillPath = join(process.cwd(), 'skills', 'omc-doctor', 'SKILL.md');
    const content = readFileSync(skillPath, 'utf8');

    // The lines are printed by the claude-md-version command of scripts/omc-doctor.mjs; the skill names them in its rules.
    expect(scriptText).toContain("console.log('CLAUDE.md OMC version:'");
    expect(scriptText).toContain('OMC version source:');
    expect(scriptText).toContain('Latest cached plugin version:');
    expect(scriptText).toContain('VERSION DRIFT: CLAUDE.md and plugin versions differ');
    expect(scriptText).toContain('VERSION CHECK SKIPPED: missing CLAUDE marker or plugin cache');
    expect(scriptText).toContain('VERSION MATCH: CLAUDE and plugin cache are aligned');
    expect(scriptText).toContain('CLAUDE-*.md');
    expect(scriptText).toContain('scanned deterministic CLAUDE sources');
    expect(content).toContain('CLAUDE-*.md');
    expect(content).toContain('deterministic companion');
    expect(content).toContain('Latest cached plugin version');
    expect(skillAndGuide).not.toContain('!==');
    expect(content).toContain('If `CLAUDE.md OMC version` != `Latest cached plugin version`: WARN - version drift detected');
  });
});


describe('omc-doctor skill Ralph runtime prerequisites (issue #3996)', () => {
  it('documents a truthful Node/config-dir check instead of the retired Ruby check', () => {
    const skillPath = join(process.cwd(), 'skills', 'omc-doctor', 'SKILL.md');
    const content = readFileSync(skillPath, 'utf8');

    expect(content).toContain('Check Ralph Runtime Prerequisites');
    expect(skillAndGuide).toContain('node --version');
    expect(content).toContain('Ralph Runtime Prerequisites');
    // The Ruby check was a false positive (issue #3996): OMC has never used Ruby.
    expect(skillAndGuide).not.toMatch(/\bruby\b/i);
    expect(skillAndGuide).not.toContain('ruby-full');
    expect(skillAndGuide).not.toContain('brew install ruby');
  });
});

describe('omc-doctor skill package version diagnostic (issue #2981)', () => {
  it('checks the canonical published npm package for latest version', () => {
    const skillPath = join(process.cwd(), 'skills', 'omc-doctor', 'SKILL.md');
    const content = readFileSync(skillPath, 'utf8');

    expect(scriptText).toContain("const view = ['view', 'oh-my-claude-sisyphus', 'version'];");
    expect(scriptText).not.toContain("'view', 'oh-my-claudecode', 'version'");
    expect(scriptText).not.toContain('npm view oh-my-claudecode version');
    expect(skillAndGuide).not.toContain("'view', 'oh-my-claudecode', 'version'");
    expect(skillAndGuide).not.toContain('npm view oh-my-claudecode version');
  });
});

describe('omc-doctor skill claudeMdEnabled opt-out probe fails closed', () => {
  const skillPath = join(process.cwd(), 'skills', 'omc-doctor', 'SKILL.md');
  const content = readFileSync(skillPath, 'utf8');
  const step4 = content.slice(
    content.indexOf('### Step 4: Check CLAUDE.md'),
    content.indexOf('### Step 5: Check Ralph Runtime Prerequisites'),
  );
  const fixSection = content.slice(content.indexOf('### Fix: Missing/Outdated CLAUDE.md'));
  // The probe is the shell block of the skill that runs the claude-md-optout command of the script: the locator line and the call.
  const probe = runnable(blockOf('claude-md-optout'));

  function runProbe(pathDirs: string[], configDir: string) {
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (key.toUpperCase() !== 'PATH') env[key] = value;
    }
    env.PATH = pathDirs.join(delimiter);
    env.HOME = configDir;
    env.USERPROFILE = configDir;
    env.CLAUDE_CONFIG_DIR = configDir;
    env.CLAUDE_PLUGIN_ROOT = ROOT;
    env.OMC_PLUGIN_ROOT = '';
    return spawnSync('/bin/bash', ['-c', probe], { env, encoding: 'utf8' });
  }

  it('continues with the CLAUDE.md checks only on the exact enabled line', () => {
    expect(step4).toContain(
      'Continue with the CLAUDE.md checks below only when the probe printed exactly `CLAUDE.md management enabled`.',
    );
    expect(step4).not.toContain('Otherwise continue');
  });

  it('skips the checks and the CLAUDE.md fix when the probe prints neither line or fails', () => {
    expect(step4).toContain('If it prints neither line, or the command fails (for example `node` is not on `PATH`');
    expect(step4).toContain('WARN - could not check the `claudeMdEnabled` opt-out');
    expect(step4).toContain('never create or overwrite `CLAUDE.md` or `CLAUDE-omc.md`');
    expect(fixSection).toContain('Skip this fix unless Step 4 printed `CLAUDE.md management enabled`');
    expect(fixSection).toContain('could not check the opt-out');
  });

  // The probe is a bash block (the locator line is bash), so these two cases run where bash does, not on Windows runners.
  it.skipIf(process.platform === 'win32')('probe prints neither status line when node is not on PATH', () => {
    expect(probe).toBeDefined();
    const emptyBin = mkdtempSync(join(tmpdir(), 'omc-doctor-probe-nopath-'));
    const configDir = mkdtempSync(join(tmpdir(), 'omc-doctor-probe-config-'));
    try {
      const result = runProbe([emptyBin], configDir);
      expect(result.stdout).not.toContain('CLAUDE.md management enabled');
      expect(result.stdout).not.toContain('CLAUDE.md management disabled by claudeMdEnabled: false');
      // The locator found the script (the plugin root is this checkout); it is the call of node that failed.
      expect(result.stdout).not.toContain('plugin files not found');
      expect(result.stderr).toContain('node');
    } finally {
      rmSync(emptyBin, { recursive: true, force: true });
      rmSync(configDir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform === 'win32')('probe prints a status line when node is on PATH', () => {
    expect(probe).toBeDefined();
    const configDir = mkdtempSync(join(tmpdir(), 'omc-doctor-probe-config-'));
    try {
      const nodeDir = dirname(process.execPath);
      expect(runProbe([nodeDir], configDir).stdout.trim()).toBe('CLAUDE.md management enabled');
      writeFileSync(join(configDir, '.omc-config.json'), JSON.stringify({ claudeMdEnabled: false }));
      expect(runProbe([nodeDir], configDir).stdout.trim()).toBe('CLAUDE.md management disabled by claudeMdEnabled: false');
    } finally {
      rmSync(configDir, { recursive: true, force: true });
    }
  });
});

describe('omc-doctor helper files ship with the plugin, plain and compacted', () => {
  const skillDir = join(ROOT, 'skills', 'omc-doctor');
  const skillText = readFileSync(join(skillDir, 'SKILL.md'), 'utf8');
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { files: string[] };
  // The helper files the blocks source (`. "$H/<file>"`), by name, from the skill directory of the candidate root they found.
  const sourced = [...new Set([...skillText.matchAll(/\. "\$H\/([\w-]+\.sh)"/g)].map((match) => match[1]))].sort();

  it('the blocks source the two helpers, and both exist in the skill directory', () => {
    expect(sourced).toEqual(['config-dir.sh', 'locate.sh']);
    for (const file of sourced) expect(statSync(join(skillDir, file)).isFile()).toBe(true);
  });

  it('every block reaches its helper through the same candidate roots, in the same order', () => {
    const sourcing = bashBlocks(skillAndGuide).flatMap((block) => block.split('\n')).filter((line) => line.startsWith('for H in '));
    expect(sourcing.length).toBeGreaterThan(10);
    for (const line of sourcing) expect(line.startsWith(`for H in ${CANDIDATES}; do`)).toBe(true);
  });

  it('the package ships the skill directory, so the helpers reach every install', () => {
    // package.json ships the skills directory as a whole; no negated entry drops a file of this skill.
    expect(pkg.files).toContain('skills');
    expect(pkg.files.filter((entry) => entry.startsWith('!skills/omc-doctor'))).toEqual([]);
  });

  // The same block gives the same output however it reaches its helper: the host's substitution of the skill directory, the plugin
  // root in the environment, OMC_PLUGIN_ROOT, a copy of the skill outside any plugin, and the compacted layout, where the shim is read
  // with a Read call that substitutes nothing and the full body names the plugin root.
  it('each block gives the same output for every way of reaching its helper, plain and compacted', () => {
    const work = mkdtempSync(join(tmpdir(), 'omc-doctor-ways-'));
    try {
      const config = join(work, 'config with spaces');
      mkdirSync(join(config, 'plugins'), { recursive: true });
      // Resolve npm's platform-specific global layout under a private prefix, never the host's installed package.
      const npmEnv = { ...process.env, npm_config_prefix: join(work, 'npm prefix'), HOME: work, USERPROFILE: work };
      const npmRoot = spawnSync('npm root -g', { encoding: 'utf8', cwd: work, env: npmEnv, shell: true, timeout: 10_000 });
      expect(npmRoot.error).toBeUndefined();
      expect(npmRoot.status).toBe(0);
      expect(npmRoot.stdout.trim()).not.toBe('');
      const relativeRoot = relative(npmEnv.npm_config_prefix, npmRoot.stdout.trim());
      expect(isAbsolute(relativeRoot)).toBe(false);
      expect(relativeRoot.startsWith('..')).toBe(false);
      const globalPackage = join(npmRoot.stdout.trim(), 'oh-my-claude-sisyphus');
      cpSync(join(ROOT, 'scripts'), join(globalPackage, 'scripts'), { recursive: true });
      cpSync(skillDir, join(globalPackage, 'skills', 'omc-doctor'), { recursive: true });
      const compact = join(work, 'compact');
      cpSync(join(ROOT, 'scripts'), join(compact, 'scripts'), { recursive: true });
      cpSync(join(ROOT, 'skills'), join(compact, 'skills'), { recursive: true });
      expect(compactPluginSkillPayload(compact).errors).toEqual([]);
      const userCopy = join(work, 'user', 'skills', 'omc-doctor');
      cpSync(skillDir, userCopy, { recursive: true });
      // host: ${CLAUDE_SKILL_DIR} substituted with the directory; read: the block as the Read call gives it, nothing substituted.
      const ways: Array<{ label: string; skill: string | null; plugin: string | null; omc: string | null }> = [
        { label: 'host, plugin root set', skill: skillDir, plugin: ROOT, omc: null },
        { label: 'host, plugin root unset', skill: skillDir, plugin: null, omc: null },
        { label: 'host, plugin root bogus, OMC_PLUGIN_ROOT set', skill: skillDir, plugin: '/nonexistent-omc-root', omc: ROOT },
        { label: 'user copy of the skill, no plugin root', skill: userCopy, plugin: null, omc: null },
        { label: 'read of the compacted layout', skill: null, plugin: compact, omc: null },
        { label: 'read, plugin root unset, OMC_PLUGIN_ROOT set', skill: null, plugin: null, omc: ROOT },
        { label: 'read, plugin root bogus, OMC_PLUGIN_ROOT set', skill: null, plugin: '/nonexistent-omc-root', omc: ROOT },
        { label: 'read, no plugin roots', skill: null, plugin: null, omc: null },
      ];
      const runtimeBlocks = bashBlocks(skillAndGuide).filter((block) => block.includes('node --version') && block.includes('/config-dir.sh'));
      expect(runtimeBlocks).toHaveLength(1);
      const checks = [
        { command: 'claude-md-optout', block: blockOf('claude-md-optout') },
        { command: 'cache-versions', block: blockOf('cache-versions') },
        { command: 'runtime prerequisites', block: runtimeBlocks[0] },
      ];
      for (const { command, block } of checks) {
        const outputs = ways.map((way) => {
          const text = way.skill === null ? block : block.split('${CLAUDE_SKILL_DIR}').join(way.skill);
          const env: NodeJS.ProcessEnv = { ...npmEnv, CLAUDE_CONFIG_DIR: config, CLAUDE_PLUGIN_ROOT: way.plugin ?? '', OMC_PLUGIN_ROOT: way.omc ?? '' };
          delete env.CLAUDE_SKILL_DIR;
          if (way.plugin === null) delete env.CLAUDE_PLUGIN_ROOT;
          if (way.omc === null) delete env.OMC_PLUGIN_ROOT;
          const run = spawnSync('bash', ['-c', text], { encoding: 'utf8', cwd: work, env, timeout: 60_000 });
          expect(run.error).toBeUndefined();
          return { label: way.label, status: run.status, stdout: run.stdout, stderr: run.stderr };
        });
        const reference = outputs[0];
        expect(reference.status).toBe(0);
        expect(reference.stderr).toBe('');
        if (command === 'claude-md-optout') expect(reference.stdout.trim()).toBe('CLAUDE.md management enabled');
        if (command === 'runtime prerequisites') {
          expect(reference.stdout).toMatch(/^v\d+\.\d+\.\d+[^\n]*\nConfig dir writable\n$/);
        }
        for (const out of outputs) expect({ command, way: out.label, out }).toEqual({ command, way: out.label, out: { ...reference, label: out.label } });
      }
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }, 120_000);

  it.skipIf(process.platform === 'win32')('runtime prerequisites reports missing Node and checks the config dir when Node is not on PATH and no plugin roots are set', () => {
    const runtime = bashBlocks(skillAndGuide).find((block) => block.includes('node --version') && block.includes('/config-dir.sh'));
    expect(runtime).toBeDefined();
    const work = mkdtempSync(join(tmpdir(), 'omc-doctor-nonode-'));
    try {
      // A PATH with the POSIX shell utilities the block calls, and no node.
      const bin = join(work, 'bin');
      mkdirSync(bin);
      for (const name of ['mkdir', 'touch', 'rm', 'pwd']) {
        const target = (process.env.PATH ?? '').split(delimiter).map((dir) => join(dir, name)).find((file) => existsSync(file));
        expect(target).toBeDefined();
        symlinkSync(target!, join(bin, name));
      }
      const config = join(work, 'config with spaces');
      const env: NodeJS.ProcessEnv = { PATH: bin, HOME: work, USERPROFILE: work, CLAUDE_CONFIG_DIR: config };
      const run = spawnSync('/bin/bash', ['-c', runtime!], { encoding: 'utf8', cwd: work, env, timeout: 60_000 });
      expect(run.error).toBeUndefined();
      expect(run.status).toBe(0);
      expect(run.stdout).toBe('Node for Ralph: MISSING\nConfig dir writable\n');
      expect(run.stderr).toContain('node');
      expect(statSync(config).isDirectory()).toBe(true);
      expect(existsSync(join(config, '.omc-write-probe'))).toBe(false);
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  });
});
