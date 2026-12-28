import { describe, test, expect } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { addCache, backupDir, CACHE_VERSIONS, CLAUDE_MD_OPTOUT, CLAUDE_MD_VERSION, codeOf, commands, configDirBlocks, configDirCode, configDirLine, configDirScript, flatCode, PLUGIN_ID, realEntries, runBlock, runnable, SCRIPT, scriptSection, scriptText, skillAndGuide, STEP1, writeRegistry } from './helpers/omc-doctor-cache-fixture.js';

// CLAUDE_CONFIG_DIR may hold a literal home path (`~`, `~/x`, `~\x`), for example from a settings env block; the
// runtime expands it (scripts/lib/config-dir.mjs). Every command of the omc-doctor script and every shell block of the
// skill that computes the directory must expand it the same way, so none of them probes a `~` directory under the
// working directory.
// The shell blocks as written (they are run), selected by what they read outside their comment lines. Some of them are in the
// guide that the skill prints on request, so the blocks are taken from both.
const blocks = configDirBlocks(skillAndGuide);
const EXPAND = String.raw`const configured = (process.env.CLAUDE_CONFIG_DIR || '').trim(); const configDir = !configured ? path.join(home, '.claude') : configured === '~' ? home : /^~[/\\]/.test(configured) ? path.join(home, configured.slice(2)) : path.normalize(configured);`;
// The expansion is config-dir.sh, which the blocks source as their first line. A relative value is made absolute against the
// physical working directory (pwd -P), then folded as text the way the runtime folds it (path.normalize), whether or not the
// directory exists; a path of Windows is kept as written. The runs below evaluate the same file.
const PRELUDE = configDirCode;
const posix = process.platform !== 'win32';

type World = { root: string; home: string; cwd: string; alt: string };
const world = (): World => {
  const root = mkdtempSync(path.join(tmpdir(), 'omc-doctor-tilde-'));
  const home = path.join(root, 'home');
  const cwd = path.join(root, 'cwd');
  mkdirSync(cwd, { recursive: true });
  const alt = path.join(home, '.claude-alt');
  mkdirSync(path.join(alt, 'plugins'), { recursive: true });
  return { root, home, cwd, alt };
};

// A marketplace profile under `dir`: 5.8.0 pinned, 5.7.0 free to move, the marketplace clone at 5.9.0.
const profile = (dir: string) => {
  writeRegistry(dir, { [PLUGIN_ID]: [{ scope: 'user', version: '5.8.0', installPath: path.join(dir, 'plugins', 'cache', 'omc', 'oh-my-claudecode', '5.8.0') }] });
  addCache(dir, ['5.7.0', '5.8.0']);
  mkdirSync(path.join(dir, 'plugins', 'marketplaces', 'omc', '.claude-plugin'), { recursive: true });
  writeFileSync(path.join(dir, 'plugins', 'marketplaces', 'omc', '.claude-plugin', 'marketplace.json'), JSON.stringify({ name: 'omc', plugins: [{ name: 'oh-my-claudecode', version: '5.9.0' }] }));
  writeFileSync(path.join(dir, 'CLAUDE.md'), '<!-- OMC:START -->\n<!-- OMC:VERSION:5.8.0 -->\n');
  // Only this directory opts out: a probe that read another one (the default, the working directory) would print enabled.
  writeFileSync(path.join(dir, '.omc-config.json'), JSON.stringify({ claudeMdEnabled: false }));
  mkdirSync(path.join(dir, 'hooks'), { recursive: true });
  writeFileSync(path.join(dir, 'hooks', 'keyword-detector.sh'), '#!/bin/bash\n');
};

// Runs a command of the script with the configured value, HOME and USERPROFILE at the fixture home and the working
// directory in an empty directory, where a wrongly probed `~` directory would show.
const runNode = (w: World, command: string, configured: string, platform?: string) => {
  const preload = path.join(w.root, 'platform.cjs');
  if (platform) writeFileSync(preload, `Object.defineProperty(process, 'platform', { value: '${platform}' });\n`);
  const run = spawnSync(process.execPath, [...(platform ? ['--require', preload] : []), SCRIPT, command], {
    cwd: w.cwd, encoding: 'utf8', timeout: 20_000,
    env: { ...process.env, CLAUDE_CONFIG_DIR: configured, HOME: w.home, USERPROFILE: w.home, OMC_PLUGIN_ROOT: '', CLAUDE_PLUGIN_ROOT: '' },
  });
  expect(run.error).toBeUndefined();
  expect(run.status).toBe(0);
  return run.stdout;
};

const runShell = (w: World, script: string, configured: string) => {
  const run = spawnSync('/bin/bash', ['-c', runnable(script)], {
    cwd: w.cwd, encoding: 'utf8', timeout: 20_000,
    env: { ...process.env, CLAUDE_CONFIG_DIR: configured, HOME: w.home, OMC_PLUGIN_ROOT: '', CLAUDE_PLUGIN_ROOT: '' },
  });
  expect(run.error).toBeUndefined();
  return run.stdout;
};

describe('omc-doctor: every command computes the config directory with one expression', { timeout: 120_000 }, () => {
  test('the script carries the expansion text once and reads the variable nowhere else', () => {
    // The one write of the variable is the isolated child env (isolatedEnv), which sets it for the child and reads nothing.
    // It is taken out as literal text, after it is shown to be there exactly once. flatCode may change spacing and drop
    // comments, so the literal is matched on the flattened code.
    const ISOLATED_WRITE = "CLAUDE_CONFIG_DIR: path.join(home, 'config')";
    const flat = flatCode(codeOf(scriptText));
    expect(flat.split(ISOLATED_WRITE)).toHaveLength(2);
    const code = flat.replace(ISOLATED_WRITE, '');
    expect(flatCode(scriptSection('config dir'))).toContain(EXPAND);
    expect(code.split(EXPAND)).toHaveLength(2);
    expect(code.split('CLAUDE_CONFIG_DIR')).toHaveLength(2);
    // Every command reads the directory through that one constant: no command spells the default .claude path of its own.
    expect(code.match(/'\.claude'/g)).toHaveLength(1);
  });

  test('every shell block that reads the variable starts with the same expansion line and reads it nowhere else', () => {
    expect(blocks).toHaveLength(6);
    const standard = blocks.filter((block) => block.split('\n').includes(configDirLine));
    expect(standard).toHaveLength(5);
    for (const block of standard) {
      expect(block.split('\n')[0]).toBe(configDirLine);
      const code = block.split('\n').filter((l) => !l.startsWith('#')).join('\n');
      expect(code.replaceAll('CLAUDE_CONFIG_DIR="$C"', '')).not.toContain('CLAUDE_CONFIG_DIR');
    }
    const runtime = blocks.find((block) => !standard.includes(block));
    expect(runtime?.split('\n')[0]).toBe('node --version || echo "Node for Ralph: MISSING"');
    expect(runtime).toContain(configDirCode.trimEnd());
    // CLAUDE_CONFIG_DIR is read once; OMC_CLAUDE_CONFIG_DIR, the fallback of the same expression, contains the name and is not a second read.
    expect(configDirScript.split('\n').filter((l) => !l.startsWith('#')).join('\n').split(/(?<!OMC_)CLAUDE_CONFIG_DIR/)).toHaveLength(2);
  });
});

describe('omc-doctor: a config directory given as a home path reaches the real directory', { timeout: 120_000 }, () => {
  const cases: Array<[string, string, string | undefined]> = [
    ['~/.claude-alt', '.claude-alt', undefined],
    ['~\\.claude-alt', '.claude-alt', 'win32'],
    // The same form on the real platform name: the expansion must not depend on a process that reports win32.
    ['~\\.claude-alt', '.claude-alt', undefined],
    ['  ~/.claude-alt  ', '.claude-alt', undefined],
    ['~', '', undefined],
  ];

  for (const [configured, below, platform] of cases) {
    test(`${JSON.stringify(configured)}${platform ? ` (the process reports ${platform})` : ''}: Step 1, Steps 4 and 6 and both repair commands use the home directory`, () => {
      const w = world();
      try {
        const dir = path.join(w.home, below);
        mkdirSync(path.join(dir, 'plugins'), { recursive: true });
        profile(dir);
        const step1 = runNode(w, STEP1, configured, platform);
        expect(step1).toContain('Channel: marketplace');
        expect(step1).toContain('Installed: 5.8.0');
        expect(step1).toContain('Latest: 5.9.0');
        expect(step1).toContain('Updater: claude plugin');
        expect(runNode(w, CLAUDE_MD_OPTOUT, configured, platform)).toContain('CLAUDE.md management disabled by claudeMdEnabled: false');
        expect(runNode(w, CACHE_VERSIONS, configured, platform)).toContain('2 version(s): ');
        // Step 4 is a shell block of the skill (the locator line and the call), so it runs through bash where one exists.
        if (posix) {
          const run = runBlock(CLAUDE_MD_VERSION, dir, { cwd: w.cwd, timeout: 20_000, env: { CLAUDE_CONFIG_DIR: configured, HOME: w.home } });
          expect(run.stdout).toContain('Latest cached plugin version: 5.8.0');
        }
        for (const command of commands) {
          profile(dir);
          const out = runNode(w, command, configured, platform);
          expect(out).toContain('Moved 1 unprotected version(s)');
          expect(realEntries(path.join(dir, 'plugins', 'cache', 'omc', 'oh-my-claudecode'))).toEqual(['5.8.0']);
          expect(readdirSync(backupDir(dir))).toHaveLength(1);
          rmSync(path.join(dir, 'plugins', 'backups'), { recursive: true, force: true });
        }
        expect(readdirSync(w.cwd)).toEqual([]);
      } finally {
        rmSync(w.root, { recursive: true, force: true });
      }
    });
  }

  test('a path without a tilde, an empty value and a tilde inside the path keep their meaning', () => {
    const w = world();
    try {
      const literal = path.join(w.home, '~', 'inner');
      const plain = path.join(w.root, 'plain');
      const cases: Array<[string, string]> = [[plain, plain], [`${plain}${path.sep}`, plain], ['', path.join(w.home, '.claude')], ['   ', path.join(w.home, '.claude')], [literal, literal]];
      for (const [configured, dir] of cases) {
        mkdirSync(path.join(dir, 'plugins'), { recursive: true });
        profile(dir);
        expect(runNode(w, STEP1, configured)).toContain('Installed: 5.8.0');
        for (const command of commands) {
          profile(dir);
          expect(runNode(w, command, configured)).toContain('Moved 1 unprotected version(s)');
          expect(realEntries(path.join(dir, 'plugins', 'cache', 'omc', 'oh-my-claudecode'))).toEqual(['5.8.0']);
          rmSync(path.join(dir, 'plugins', 'backups'), { recursive: true, force: true });
        }
      }
      expect(readdirSync(w.cwd)).toEqual([]);
    } finally {
      rmSync(w.root, { recursive: true, force: true });
    }
  });

  test.skipIf(!posix)('the shell blocks expand the same forms before they read or write', () => {
    const w = world();
    try {
      profile(w.alt);
      mkdirSync(path.join(w.alt, 'agents'), { recursive: true });
      for (const configured of ['~/.claude-alt', '~\\.claude-alt', '  ~/.claude-alt  ']) {
        // Document order of the blocks: the skill, then the guide (the Ralph block is last).
        const [step3, step4, step7, claudeFix, fix, step5] = blocks;
        expect(runShell(w, step3, configured)).toContain('keyword-detector.sh');
        expect(runShell(w, step4, configured)).toContain('Has OMC config');
        expect(runShell(w, step5, configured)).toContain('Config dir writable');
        expect(runShell(w, step7, configured)).toContain('total');
        expect(runShell(w, `${claudeFix.split('\n')[0]}\nprintf %s "$C"`, configured)).toBe(w.alt);
        expect(runShell(w, `${fix}\nprintf %s "$C"`, configured)).toBe(w.alt);
      }
      expect(runShell(w, `${PRELUDE}\nprintf %s "$C"`, '~')).toBe(w.home);
      expect(runShell(w, `${PRELUDE}\nprintf %s "$C"`, '')).toBe(path.join(w.home, '.claude'));
      expect(runShell(w, `${PRELUDE}\nprintf %s "$C"`, '   ')).toBe(path.join(w.home, '.claude'));
      expect(runShell(w, `${PRELUDE}\nprintf %s "$C"`, '  /x/y  ')).toBe('/x/y');
      expect(runShell(w, `${PRELUDE}\nprintf %s "$C"`, '/x/~/y')).toBe('/x/~/y');
      expect(existsSync(path.join(w.cwd, '~'))).toBe(false);
      expect(readdirSync(w.cwd)).toEqual([]);
    } finally {
      rmSync(w.root, { recursive: true, force: true });
    }
  });
});
