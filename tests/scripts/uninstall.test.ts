import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// util-linux script gives the real confirmation prompt a controlling terminal.
describe.skipIf(process.platform !== 'linux')('scripts/uninstall.sh', () => {
  let home: string;
  let config: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'omc-uninstall-'));
    config = join(home, 'custom config');
    mkdirSync(join(config, 'agents'), { recursive: true });
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  function uninstall(path = process.env.PATH, cwd = process.cwd()) {
    execFileSync('script', ['-qec', 'bash scripts/uninstall.sh', '/dev/null'], {
      cwd, env: { PATH: path, HOME: home, CLAUDE_CONFIG_DIR: config },
      input: 'y\n', timeout: 10000,
    });
  }

  it('makes the omc-setup uninstall step give the user an absolute path to the script', () => {
    const skill = readFileSync('skills/omc-setup/SKILL.md', 'utf8');
    const start = skill.indexOf('## Uninstall');
    const end = skill.indexOf('## Pre-Setup Check');
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const uninstallSection = skill.slice(start, end);
    expect(uninstallSection).toContain('absolute path');
    expect(uninstallSection).toContain('${CLAUDE_PLUGIN_ROOT}');
    expect(uninstallSection).not.toContain('OMC_SETUP_PLUGIN_ROOT');
  });

  it('preserves bundled copies through a linked agents directory', () => {
    const shared = join(home, 'shared');
    mkdirSync(shared);
    const agent = join(shared, 'debugger.md');
    copyFileSync('agents/debugger.md', agent);
    rmSync(join(config, 'agents'), { recursive: true });
    symlinkSync(shared, join(config, 'agents'));
    uninstall();
    expect(existsSync(agent)).toBe(true);
  });

  it('preserves an installed hard link to the bundled agent', () => {
    mkdirSync(join(home, 'agents'));
    mkdirSync(join(home, 'scripts/lib'), { recursive: true });
    for (const file of ['scripts/uninstall.sh', 'scripts/find-node.sh', 'scripts/lib/config-dir.sh']) {
      copyFileSync(file, join(home, file));
    }
    const source = join(home, 'agents/debugger.md');
    const installed = join(config, 'agents/debugger.md');
    copyFileSync('agents/debugger.md', source);
    linkSync(source, installed);
    uninstall(process.env.PATH, home);
    expect(existsSync(installed)).toBe(true);
  });

  it('removes the package root record that the standalone installer writes beside the skill helpers', () => {
    mkdirSync(join(config, 'scripts', 'lib'), { recursive: true });
    const record = join(config, 'scripts', 'lib', 'omc-package-root.json');
    writeFileSync(record, `${JSON.stringify({ packageRoot: join(home, 'npm-package') })}\n`);
    uninstall();
    expect(existsSync(record)).toBe(false);
  });

  it('cancels before removing files if the Node bootstrap returns no path', () => {
    const settings = join(config, '.omc-config.json');
    writeFileSync(settings, JSON.stringify({ nodeBinary: '/bin/true' }));
    expect(() => uninstall()).toThrow();
    expect(existsSync(settings)).toBe(true);
  });

  it('uses the stored Node binary without node on PATH', () => {
    const bin = join(home, 'bin');
    mkdirSync(bin);
    for (const tool of ['script', 'bash', 'sh', 'dirname', 'grep', 'head', 'sed', 'rm', 'rmdir', 'cmp']) {
      symlinkSync(`/usr/bin/${tool}`, join(bin, tool));
    }
    const settings = join(config, '.omc-config.json');
    writeFileSync(settings, JSON.stringify({ nodeBinary: process.execPath }));
    uninstall(bin);
    expect(existsSync(settings)).toBe(false);
  });

  it('keeps shared HUD helpers when the HUD reference scan fails', () => {
    // Root ignores file modes, so a grep shim stands in for an unreadable HUD directory.
    const shim = join(home, 'shim');
    mkdirSync(shim);
    writeFileSync(join(shim, 'grep'), '#!/bin/sh\nfor a in "$@"; do case "$a" in */hud) exit 2;; esac; done\nexec /usr/bin/grep "$@"\n');
    chmodSync(join(shim, 'grep'), 0o755);
    const hud = join(config, 'hud');
    mkdirSync(join(hud, 'lib'), { recursive: true });
    copyFileSync('scripts/find-node.sh', join(hud, 'find-node.sh'));
    copyFileSync('scripts/lib/config-dir.sh', join(hud, 'lib/config-dir.sh'));
    uninstall(`${shim}:${process.env.PATH}`);
    expect(existsSync(join(hud, 'find-node.sh'))).toBe(true);
    expect(existsSync(join(hud, 'lib/config-dir.sh'))).toBe(true);
  });

  it('removes bundled agent copies but preserves custom agents with bundled names', () => {
    const custom = join(config, 'agents/code-reviewer.md');
    const bundled = join(config, 'agents/debugger.md');
    writeFileSync(custom, 'my reviewer');
    copyFileSync('agents/debugger.md', bundled);
    uninstall();
    expect(existsSync(bundled)).toBe(false);
    expect(readFileSync(custom, 'utf8')).toBe('my reviewer');
  });

  it('removes only bundled copies in marked skills and preserves unmarked skills', () => {
    const skills = join(config, 'skills');
    for (const name of ['verify', 'trace', 'tdd', 'ultrawork']) {
      const dir = join(skills, name);
      mkdirSync(dir, { recursive: true });
      copyFileSync(`skills/${name === 'ultrawork' ? 'verify' : name}/SKILL.md`, join(dir, 'SKILL.md'));
      if (name === 'verify' || name === 'trace') writeFileSync(join(dir, '.omc-managed'), 'omc-managed\n');
    }
    const notes = join(skills, 'trace', 'notes.txt');
    writeFileSync(notes, 'mine');
    uninstall();
    expect(existsSync(join(skills, 'verify'))).toBe(false);
    expect(existsSync(join(skills, 'trace', 'SKILL.md'))).toBe(false);
    expect(existsSync(join(skills, 'trace', '.omc-managed'))).toBe(false);
    expect(readFileSync(notes, 'utf8')).toBe('mine');
    expect(existsSync(join(skills, 'tdd', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(skills, 'ultrawork', 'SKILL.md'))).toBe(true);
  });

  it('keeps the runtime of a customized marked skill', () => {
    const skill = join(config, 'skills/statechart');
    mkdirSync(join(skill, 'scripts'), { recursive: true });
    writeFileSync(join(skill, '.omc-managed'), 'omc-managed\n');
    writeFileSync(join(skill, 'SKILL.md'), 'Run scripts/statechart.ts');
    const runtime = join(skill, 'scripts/statechart.ts');
    copyFileSync('skills/statechart/scripts/statechart.ts', runtime);
    uninstall();
    expect(readFileSync(join(skill, 'SKILL.md'), 'utf8')).toBe('Run scripts/statechart.ts');
    expect(existsSync(runtime)).toBe(true);
  });

  it('removes nested bundled files without following skill file or directory links', () => {
    const skill = join(config, 'skills/statechart');
    const scripts = join(skill, 'scripts');
    mkdirSync(scripts, { recursive: true });
    writeFileSync(join(skill, '.omc-managed'), 'omc-managed\n');
    copyFileSync('skills/statechart/scripts/worker.ts', join(scripts, 'worker.ts'));
    copyFileSync('skills/statechart/scripts/ir.ts', join(home, 'ir.ts'));
    copyFileSync('skills/statechart/references/render.md', join(home, 'render.md'));
    symlinkSync(join(home, 'ir.ts'), join(scripts, 'ir.ts'));
    symlinkSync(home, join(skill, 'references'));
    uninstall();
    expect(existsSync(join(scripts, 'worker.ts'))).toBe(false);
    expect(readlinkSync(join(scripts, 'ir.ts'))).toBe(join(home, 'ir.ts'));
    expect(readlinkSync(join(skill, 'references'))).toBe(home);
    expect(existsSync(join(home, 'ir.ts'))).toBe(true);
    expect(existsSync(join(home, 'render.md'))).toBe(true);
  });

  it('removes bundled hook, helper and HUD copies but preserves user files with the same names', () => {
    const hooks = join(config, 'hooks');
    mkdirSync(join(hooks, 'lib'), { recursive: true });
    mkdirSync(join(config, 'hud', 'lib'), { recursive: true });
    const userHook = join(hooks, 'session-start.mjs');
    const bundledHook = join(hooks, 'pre-tool-use.mjs');
    const userLib = join(hooks, 'lib', 'mine.mjs');
    const bundledLib = join(hooks, 'lib', 'atomic-write.mjs');
    const userHud = join(config, 'hud', 'notes.txt');
    const bundledHud = join(config, 'hud', 'omc-hud.mjs');
    writeFileSync(userHook, 'my session start');
    copyFileSync('templates/hooks/pre-tool-use.mjs', bundledHook);
    writeFileSync(userLib, 'mine');
    copyFileSync('scripts/lib/atomic-write.mjs', bundledLib);
    writeFileSync(userHud, 'notes');
    copyFileSync('scripts/lib/hud-wrapper-template.txt', bundledHud);
    uninstall();
    expect(existsSync(bundledHook)).toBe(false);
    expect(readFileSync(userHook, 'utf8')).toBe('my session start');
    expect(existsSync(bundledLib)).toBe(false);
    expect(readFileSync(userLib, 'utf8')).toBe('mine');
    expect(existsSync(bundledHud)).toBe(false);
    expect(readFileSync(userHud, 'utf8')).toBe('notes');
  });

  it.each(['hud', 'hud/lib'])('preserves files through linked %s', (dir) => {
    const shared = join(home, 'shared');
    mkdirSync(join(shared, 'lib'), { recursive: true });
    const script = join(shared, 'omc-hud.mjs');
    const helper = join(shared, 'lib/config-dir.sh');
    writeFileSync(script, 'hud');
    writeFileSync(helper, 'helper');
    if (dir === 'hud/lib') mkdirSync(join(config, 'hud'));
    symlinkSync(dir === 'hud' ? shared : join(shared, 'lib'), join(config, dir));
    uninstall();
    expect(readFileSync(script, 'utf8')).toBe('hud');
    expect(readFileSync(helper, 'utf8')).toBe('helper');
  });

  it.each(['hooks', 'hooks/lib'])('does not remove helpers through linked %s', (dir) => {
    const shared = join(home, 'shared');
    mkdirSync(join(shared, 'lib'), { recursive: true });
    const helper = join(shared, 'lib/windows-search.mjs');
    copyFileSync('scripts/lib/windows-search.mjs', helper);
    if (dir === 'hooks/lib') mkdirSync(join(config, 'hooks'));
    symlinkSync(dir === 'hooks' ? shared : join(shared, 'lib'), join(config, dir));
    uninstall();
    expect(existsSync(helper)).toBe(true);
  });

  it('does not remove commands through a linked commands directory', () => {
    const shared = join(home, 'shared');
    mkdirSync(shared);
    const command = join(shared, 'deepsearch.md');
    writeFileSync(command, 'shared command');
    symlinkSync(shared, join(config, 'commands'));
    uninstall();
    expect(readFileSync(command, 'utf8')).toBe('shared command');
  });

  it('removes only OMC-authored commands and keeps a user command of the same name', () => {
    mkdirSync(join(config, 'commands'));
    const userPlanner = join(config, 'commands', 'planner.md');
    const omcUltrawork = join(config, 'commands', 'ultrawork.md');
    writeFileSync(userPlanner, '# my own planner\n');
    // The bytes of the ultrawork.md that an older release committed (its digest is in retired_command_digests).
    writeFileSync(omcUltrawork, '---\ndescription: Activate maximum performance mode with parallel agent orchestration for high-throughput task completion\n---\n');
    uninstall();
    expect(readFileSync(userPlanner, 'utf8')).toBe('# my own planner\n');
    expect(existsSync(omcUltrawork)).toBe(false);
  });

  it('removes an OMC coordinator or omc command and keeps a user file of the same name', () => {
    mkdirSync(join(config, 'commands'), { recursive: true });
    const userCoordinator = join(config, 'commands', 'coordinator.md');
    const omcOmc = join(config, 'commands', 'omc.md');
    writeFileSync(userCoordinator, '# my own coordinator\n');
    writeFileSync(omcOmc, '---\ndescription: x\n---\nRun oh-my-claudecode:omc\n');
    uninstall();
    expect(readFileSync(userCoordinator, 'utf8')).toBe('# my own coordinator\n');
    expect(existsSync(omcOmc)).toBe(false);
  });

  // Generated by standaloneStateLockBridge in src/installer/index.ts; its paths vary per install.
  const STATE_LOCK_BRIDGE = [
    "import { join } from 'node:path';",
    "import { pathToFileURL } from 'node:url';",
    '// OMC state-lock bridge',
    "const PACKAGE_ROOT = '/usr/lib/node_modules/oh-my-claude-sisyphus';",
    "const HELPER_PATH = join(PACKAGE_ROOT, 'scripts', 'lib', 'state-lock.mjs');",
    'const canonical = await import(pathToFileURL(HELPER_PATH).href);',
    'export const isEmergencyOwnerLive = canonical.isEmergencyOwnerLive;',
    '',
  ].join('\n');

  it('preserves a user state-lock helper when no OMC hook entrypoint remains', () => {
    mkdirSync(join(config, 'hooks/lib'), { recursive: true });
    const helper = join(config, 'hooks/lib/state-lock.mjs');
    writeFileSync(helper, 'export const mine = 1;');
    uninstall();
    expect(readFileSync(helper, 'utf8')).toBe('export const mine = 1;');
  });

  it.each(['generated bridge', 'bundled copy'])('removes a %s of state-lock.mjs', (kind) => {
    mkdirSync(join(config, 'hooks/lib'), { recursive: true });
    const helper = join(config, 'hooks/lib/state-lock.mjs');
    if (kind === 'bundled copy') copyFileSync('scripts/lib/state-lock.mjs', helper);
    else writeFileSync(helper, STATE_LOCK_BRIDGE);
    uninstall();
    expect(existsSync(helper)).toBe(false);
  });

  it('removes the generated openclaw-wake bridge', () => {
    mkdirSync(join(config, 'hooks/lib'), { recursive: true });
    const bridge = join(config, 'hooks/lib/openclaw-wake.mjs');
    writeFileSync(bridge, '// OMC openclaw-wake bridge (generated by omc setup; points at the package copy of scripts/lib/openclaw-wake.mjs)\nexport const wakeOpenClawForHook = () => {};\n');
    uninstall();
    expect(existsSync(bridge)).toBe(false);
  });

  it('preserves a user file named openclaw-wake.mjs', () => {
    mkdirSync(join(config, 'hooks/lib'), { recursive: true });
    const kept = join(config, 'hooks/lib/openclaw-wake.mjs');
    writeFileSync(kept, 'export const mine = 1;');
    uninstall();
    expect(readFileSync(kept, 'utf8')).toBe('export const mine = 1;');
  });

  it('preserves a user copy of a scripts/lib file the installer never installs', () => {
    mkdirSync(join(config, 'hooks/lib'), { recursive: true });
    const kept = join(config, 'hooks/lib/jev-pool.mjs');
    copyFileSync('scripts/lib/jev-pool.mjs', kept);
    uninstall();
    expect(readFileSync(kept)).toEqual(readFileSync('scripts/lib/jev-pool.mjs'));
  });

  it('keeps the hook helper list in uninstall.sh in sync with STANDALONE_HOOK_LIB_FILES', () => {
    const installer = readFileSync('src/installer/index.ts', 'utf8');
    const declared = installer.match(/const STANDALONE_HOOK_LIB_FILES = \[([\s\S]*?)\] as const;/)?.[1];
    const script = readFileSync('scripts/uninstall.sh', 'utf8');
    const loop = script.match(/for name in ([^;\n]+); do\n\s*remove_if_bundled "\$CLAUDE_CONFIG_DIR\/hooks\/lib\/\$name"/)?.[1];
    expect(declared).toBeDefined();
    expect(loop).toBeDefined();
    const names = loop!.trim().split(/\s+/);
    const expected = [...declared!.matchAll(/'([^']+)'/g)].map((m) => m[1]);
    expect(new Set(names).size).toBe(names.length);
    expect([...names].sort()).toEqual([...expected].sort());
  });

  it('keeps HUD helpers that differ from the bundled copies, removes bundled ones', () => {
    const hud = join(config, 'hud');
    mkdirSync(join(hud, 'lib'), { recursive: true });
    const find = join(hud, 'find-node.sh');
    const configDir = join(hud, 'lib/config-dir.mjs');
    const bundled = join(hud, 'lib/config-dir.sh');
    writeFileSync(find, 'custom find');
    writeFileSync(configDir, 'custom config dir');
    copyFileSync('scripts/lib/config-dir.sh', bundled);
    uninstall();
    expect(readFileSync(find, 'utf8')).toBe('custom find');
    expect(readFileSync(configDir, 'utf8')).toBe('custom config dir');
    expect(existsSync(bundled)).toBe(false);
  });

  it('keeps a bundled HUD helper that a surviving renderer imports', () => {
    const hud = join(config, 'hud');
    mkdirSync(join(hud, 'lib'), { recursive: true });
    const helper = join(hud, 'lib/config-dir.mjs');
    writeFileSync(join(hud, 'custom-status.mjs'), "import './lib/config-dir.mjs';");
    copyFileSync('scripts/lib/config-dir.mjs', helper);
    uninstall();
    expect(existsSync(helper)).toBe(true);
  });

  describe('settings cleanup', () => {
    it('removes the OMC import and a CLAUDE-omc.md that holds only the OMC block', () => {
      const claudeMd = join(config, 'CLAUDE.md');
      const companion = join(config, 'CLAUDE-omc.md');
      writeFileSync(claudeMd, 'my notes\n<!-- OMC:IMPORT:START -->\n@CLAUDE-omc.md\n<!-- OMC:IMPORT:END -->\n');
      writeFileSync(companion, '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\n');

      uninstall();

      expect(readFileSync(claudeMd, 'utf8')).toBe('my notes\n');
      expect(existsSync(companion)).toBe(false);
    });

    it('keeps CLAUDE-omc.md and its import when the companion holds text of its own', () => {
      const claudeMd = join(config, 'CLAUDE.md');
      const companion = join(config, 'CLAUDE-omc.md');
      const original = 'my notes\n<!-- OMC:IMPORT:START -->\n@CLAUDE-omc.md\n<!-- OMC:IMPORT:END -->\n';
      writeFileSync(claudeMd, original);
      writeFileSync(companion, '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\nmy companion text\n');

      uninstall();

      expect(readFileSync(claudeMd, 'utf8')).toBe(original);
      expect(readFileSync(companion, 'utf8')).toBe('my companion text\n');
    });

    it('removes OMC hooks from a settings.json that starts with a byte order mark', () => {
      const file = join(config, 'settings.json');
      writeFileSync(file, `\uFEFF${JSON.stringify({
        model: 'kept',
        hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: `node "${config}/hooks/session-end.mjs"` }] }] },
      })}`);

      uninstall();

      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ model: 'kept' });
    });

    it('edits the file a settings.json symlink points to and keeps the link', () => {
      const target = join(home, 'dotfiles', 'settings.json');
      mkdirSync(join(home, 'dotfiles'));
      writeFileSync(target, JSON.stringify({
        model: 'kept',
        hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: `node "${config}/hooks/session-end.mjs"` }] }] },
      }));
      symlinkSync(target, join(config, 'settings.json'));

      uninstall();

      expect(readlinkSync(join(config, 'settings.json'))).toBe(target);
      expect(JSON.parse(readFileSync(target, 'utf8'))).toEqual({ model: 'kept' });
    });

    it('keeps a null entry in a hook event list and removes only the OMC hook', () => {
      const file = join(config, 'settings.json');
      writeFileSync(file, JSON.stringify({
        hooks: {
          UserPromptSubmit: [
            null,
            { hooks: [{ type: 'command', command: `node "${config}/hooks/session-end.mjs"` }] },
            { hooks: [{ type: 'command', command: 'echo mine' }] },
          ],
        },
      }));

      uninstall();

      expect(JSON.parse(readFileSync(file, 'utf8')).hooks.UserPromptSubmit).toEqual([
        null,
        { hooks: [{ type: 'command', command: 'echo mine' }] },
      ]);
    });

    it('removes the OMC block from a CLAUDE.md with a byte order mark and keeps the mark', () => {
      const file = join(config, 'CLAUDE.md');
      writeFileSync(file, '\uFEFF<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\nmy notes\n');

      uninstall();

      expect(readFileSync(file, 'utf8')).toBe('\uFEFFmy notes\n');
    });

    it('never overwrites an existing CLAUDE.md.bak and names the new backup by date', () => {
      const file = join(config, 'CLAUDE.md');
      writeFileSync(file, '<!-- OMC:START -->\n# OMC\n<!-- OMC:END -->\nmy notes\n');
      writeFileSync(`${file}.bak`, 'older backup\n');

      uninstall();

      expect(readFileSync(`${file}.bak`, 'utf8')).toBe('older backup\n');
      const dated = readdirSync(config).filter((name) => /^CLAUDE\.md\.bak-/.test(name));
      expect(dated).toHaveLength(1);
      expect(readFileSync(join(config, dated[0]), 'utf8')).toContain('# OMC');
    });

    it('never overwrites an existing settings.json.bak and keeps the pre-edit copy under a dated name', () => {
      const file = join(config, 'settings.json');
      writeFileSync(file, JSON.stringify({
        hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: `node "${config}/hooks/session-end.mjs"` }] }] },
      }));
      writeFileSync(`${file}.bak`, 'older backup\n');

      uninstall();

      expect(readFileSync(`${file}.bak`, 'utf8')).toBe('older backup\n');
      const dated = readdirSync(config).filter((name) => /^settings\.json\.bak-/.test(name));
      expect(dated).toHaveLength(1);
      expect(JSON.parse(readFileSync(join(config, dated[0]), 'utf8')).hooks.SessionEnd).toHaveLength(1);
    });
    it('keeps custom hooks that only reference an installed script as data', () => {
      const file = join(config, 'settings.json');
      const hook = `"${config}/hooks/session-end.mjs"`;
      const custom = { type: 'command', command: `node custom-hook.mjs --reference ${hook}` };
      const installed = { type: 'command', command: `sh "${config}/hooks/find-node.sh" ${hook}` };
      writeFileSync(file, JSON.stringify({ hooks: { SessionEnd: [{ hooks: [custom, installed] }] } }));
      uninstall();
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ hooks: { SessionEnd: [{ hooks: [custom] }] } });
    });

    it('removes the skill-state expansion hook, its gate helpers and its registration, keeping other UserPromptExpansion entries', () => {
      const hooks = join(config, 'hooks');
      mkdirSync(join(hooks, 'lib'), { recursive: true });
      const hook = join(hooks, 'skill-state-expansion.mjs');
      copyFileSync('templates/hooks/skill-state-expansion.mjs', hook);
      const gates = join(hooks, 'lib', 'skill-state-gates.mjs');
      const states = join(hooks, 'lib', 'skill-states.mjs');
      copyFileSync('scripts/lib/skill-state-gates.mjs', gates);
      copyFileSync('scripts/lib/skill-states.mjs', states);
      const own = { type: 'command', command: `node "${config}/hooks/skill-state-expansion.mjs"` };
      const custom = { type: 'command', command: 'node "/opt/custom/expansion-audit.mjs"' };
      const file = join(config, 'settings.json');
      writeFileSync(file, JSON.stringify({ hooks: { UserPromptExpansion: [{ hooks: [own] }, { hooks: [custom] }] } }));
      uninstall();
      expect(existsSync(hook)).toBe(false);
      expect(existsSync(gates)).toBe(false);
      expect(existsSync(states)).toBe(false);
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ hooks: { UserPromptExpansion: [{ hooks: [custom] }] } });
    });

    it('keeps the cache launcher for a retained custom renderer', () => {
      const hud = join(config, 'hud');
      mkdirSync(hud);
      const cache = join(hud, 'omc-hud-cache.sh');
      copyFileSync('scripts/lib/hud-cache-wrapper.sh', cache);
      writeFileSync(join(hud, 'omc-hud.mjs'), 'console.log("mine")');
      const file = join(config, 'settings.json');
      const statusLine = { type: 'command', command: `sh "${cache}" "${hud}/omc-hud.mjs"` };
      writeFileSync(file, JSON.stringify({ statusLine }));
      uninstall();
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ statusLine });
      expect(existsSync(cache)).toBe(true);
    });

    it('prunes default installer commands and redirected legacy hooks, not longer filenames', () => {
      config = join(home, '.claude');
      mkdirSync(config);
      const file = join(config, 'settings.json');
      const root = '${CLAUDE_CONFIG_DIR:-$HOME/.claude}';
      const custom = { type: 'command', command: `bash ${root}/hooks/keyword-detector.sh.local>/dev/null` };
      writeFileSync(file, JSON.stringify({
        statusLine: { type: 'command', command: `sh ${root}/hud/omc-hud-cache.sh ${root}/hud/omc-hud.mjs` },
        hooks: { UserPromptSubmit: [{ hooks: [
          { type: 'command', command: `node "${root}/hooks/keyword-detector.mjs"` },
          { type: 'command', command: `bash ${root}/hooks/keyword-detector.sh>/dev/null` },
          custom,
        ] }] },
      }));
      uninstall();
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ hooks: { UserPromptSubmit: [{ hooks: [custom] }] } });
    });

    it('keeps a user HUD entrypoint and the status line that runs it, removes the installer cache launcher', () => {
      config = join(home, '.claude');
      mkdirSync(join(config, 'hud'), { recursive: true });
      const userHud = join(config, 'hud/omc-hud.mjs');
      const cache = join(config, 'hud/omc-hud-cache.sh');
      writeFileSync(userHud, 'console.log("mine")');
      copyFileSync('scripts/lib/hud-cache-wrapper.sh', cache);
      const file = join(config, 'settings.json');
      const statusLine = { type: 'command', command: `node "${userHud}"` };
      writeFileSync(file, JSON.stringify({ statusLine }));
      uninstall();
      expect(readFileSync(userHud, 'utf8')).toBe('console.log("mine")');
      expect(existsSync(cache)).toBe(false);
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ statusLine });
    });

    it('keeps the status line of a user renderer behind a linked hud directory', () => {
      config = join(home, '.claude');
      mkdirSync(config);
      const shared = join(home, 'shared');
      mkdirSync(shared);
      writeFileSync(join(shared, 'omc-hud.mjs'), 'console.log("mine")');
      symlinkSync(shared, join(config, 'hud'));
      const file = join(config, 'settings.json');
      const statusLine = { type: 'command', command: `node "${join(config, 'hud', 'omc-hud.mjs')}"` };
      writeFileSync(file, JSON.stringify({ statusLine }));
      uninstall();
      expect(readFileSync(join(shared, 'omc-hud.mjs'), 'utf8')).toBe('console.log("mine")');
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ statusLine });
    });

    it('prunes direct CLAUDE_CONFIG_DIR hook references when the variable selects this root', () => {
      const file = join(config, 'settings.json');
      const custom = { type: 'command', command: 'bash "$CLAUDE_CONFIG_DIR/hooks/keyword-detector.sh.local"' };
      writeFileSync(file, JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: [
        { type: 'command', command: 'bash "$CLAUDE_CONFIG_DIR/hooks/keyword-detector.sh"' },
        { type: 'command', command: 'bash "${CLAUDE_CONFIG_DIR}/hooks/keyword-detector.sh"' },
        custom,
      ] }] } }));
      uninstall();
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ hooks: { UserPromptSubmit: [{ hooks: [custom] }] } });
    });

    it('keeps direct CLAUDE_CONFIG_DIR hook references when the variable is unset', () => {
      config = join(home, '.claude');
      mkdirSync(config);
      const file = join(config, 'settings.json');
      const settings = { hooks: { UserPromptSubmit: [{ hooks: [
        { type: 'command', command: 'bash "$CLAUDE_CONFIG_DIR/hooks/keyword-detector.sh"' },
      ] }] } };
      writeFileSync(file, JSON.stringify(settings));
      execFileSync('script', ['-qec', 'bash scripts/uninstall.sh', '/dev/null'], {
        cwd: process.cwd(), env: { PATH: process.env.PATH, HOME: home },
        input: 'y\n', timeout: 10000,
      });
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(settings);
    });

    it('keeps a custom status line runnable through the installed bootstrap', () => {
      const hud = join(config, 'hud');
      mkdirSync(join(hud, 'lib'), { recursive: true });
      copyFileSync('scripts/find-node.sh', join(hud, 'find-node.sh'));
      copyFileSync('scripts/lib/config-dir.sh', join(hud, 'lib/config-dir.sh'));
      writeFileSync(join(hud, 'custom-status.mjs'), 'console.log("custom")');
      const file = join(config, 'settings.json');
      const command = `sh "${hud}/find-node.sh" "${hud}/custom-status.mjs"`;
      writeFileSync(file, JSON.stringify({ statusLine: { type: 'command', command } }));
      uninstall();
      expect(JSON.parse(readFileSync(file, 'utf8')).statusLine.command).toBe(command);
      expect(existsSync(join(hud, 'lib/config-dir.sh'))).toBe(true);
      expect(execFileSync('sh', ['-c', command], {
        encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: config },
      })).toBe('custom\n');
    });

    const omc = { type: 'command', command: 'node "~/.claude/hooks/session-end.mjs"' };
    const custom = { type: 'command', command: 'node hooks/session-end.mjs.custom' };
    const prompt = { type: 'prompt', prompt: 'Check output' };
    const statusLine = { type: 'command', command: 'node custom.js' };

    it('keeps the stored node path while a retained status launcher needs it', () => {
      const hud = join(config, 'hud');
      mkdirSync(join(hud, 'lib'), { recursive: true });
      copyFileSync('scripts/find-node.sh', join(hud, 'find-node.sh'));
      copyFileSync('scripts/lib/config-dir.sh', join(hud, 'lib/config-dir.sh'));
      writeFileSync(join(hud, 'custom-status.mjs'), 'console.log("custom")');
      writeFileSync(join(config, '.omc-config.json'), JSON.stringify({ nodeBinary: process.execPath }));
      const command = `sh "${hud}/find-node.sh" "${hud}/custom-status.mjs"`;
      const file = join(config, 'settings.json');
      writeFileSync(file, JSON.stringify({ statusLine: { type: 'command', command } }));
      uninstall();
      expect(existsSync(join(config, '.omc-config.json'))).toBe(true);
    });

    it('removes the stored node path when no status or hook launcher remains', () => {
      writeFileSync(join(config, '.omc-config.json'), JSON.stringify({ nodeBinary: process.execPath }));
      uninstall();
      expect(existsSync(join(config, '.omc-config.json'))).toBe(false);
    });

    it('matches legacy HOME hook paths when HOME has a trailing slash', () => {
      const profile = join(home, 'profile');
      mkdirSync(join(profile, '.claude/hooks'), { recursive: true });
      const script = join(profile, '.claude/hooks/keyword-detector.sh');
      writeFileSync(script, 'legacy');
      const file = join(profile, '.claude/settings.json');
      const hooks = [{ type: 'command', command: 'bash "$HOME/.claude/hooks/keyword-detector.sh"' }];
      writeFileSync(file, JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks }] } }));
      execFileSync('script', ['-qec', 'bash scripts/uninstall.sh', '/dev/null'], {
        cwd: process.cwd(), env: { PATH: process.env.PATH, HOME: `${profile}/` },
        input: 'y\n', timeout: 10000,
      });
      expect(existsSync(script)).toBe(false);
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({});
    });

    it.each(['./profiles//work', 'custom"config'])('matches installer commands for %s', (dir) => {
      config = `${home}/${dir}`;
      mkdirSync(join(config, 'hooks'), { recursive: true });
      const hook = join(config, 'hooks/session-end.mjs');
      copyFileSync('templates/hooks/session-end.mjs', hook);
      const root = join(home, dir).replace(/"/g, '\\"');
      const file = join(config, 'settings.json');
      writeFileSync(file, JSON.stringify({
        statusLine: `node "${root}/hud/omc-hud.mjs"`,
        hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: `node "${root}/hooks/session-end.mjs"` }] }] },
      }));
      uninstall();
      expect(existsSync(hook)).toBe(false);
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({});
    });

    it.each(['modified', 'dangling'])('keeps a %s hook and its registration', (kind) => {
      mkdirSync(join(config, 'hooks/lib'), { recursive: true });
      const hook = join(config, 'hooks/session-end.mjs');
      const helper = join(config, 'hooks/lib/windows-search.mjs');
      for (const lib of ['stdin.mjs', 'state-root.mjs', 'windows-search.mjs']) {
        copyFileSync(`scripts/lib/${lib}`, join(config, 'hooks/lib', lib));
      }
      if (kind === 'modified') {
        writeFileSync(hook, readFileSync('templates/hooks/session-end.mjs', 'utf8') + '\n// local\n');
      } else symlinkSync('missing.mjs', hook);
      const file = join(config, 'settings.json');
      const settings = { hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: `node "${hook}"` }] }] } };
      writeFileSync(file, JSON.stringify(settings));
      uninstall();
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(settings);
      expect(existsSync(helper)).toBe(true);
      if (kind === 'dangling') expect(readlinkSync(hook)).toBe('missing.mjs');
      else execFileSync(process.execPath, [hook], { cwd: home, env: { HOME: home, CLAUDE_CONFIG_DIR: config }, input: '{}' });
    });

    it('keeps a helper that a custom-named hook imports', () => {
      mkdirSync(join(config, 'hooks/lib'), { recursive: true });
      const hook = join(config, 'hooks/custom.mjs');
      const helper = join(config, 'hooks/lib/windows-search.mjs');
      copyFileSync('scripts/lib/windows-search.mjs', helper);
      writeFileSync(hook, "import './lib/windows-search.mjs';\nconsole.log('custom');\n");
      const file = join(config, 'settings.json');
      const settings = { hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: `node "${hook}"` }] }] } };
      writeFileSync(file, JSON.stringify(settings));
      uninstall();
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(settings);
      expect(existsSync(helper)).toBe(true);
      expect(execFileSync(process.execPath, [hook], { encoding: 'utf8' })).toBe('custom\n');
    });

    it('keeps a bundled hook and its registration when the command passes a Node option', () => {
      mkdirSync(join(config, 'hooks/lib'), { recursive: true });
      const hook = join(config, 'hooks/session-end.mjs');
      copyFileSync('templates/hooks/session-end.mjs', hook);
      for (const lib of ['stdin.mjs', 'state-root.mjs', 'windows-search.mjs']) {
        copyFileSync(`scripts/lib/${lib}`, join(config, 'hooks/lib', lib));
      }
      const file = join(config, 'settings.json');
      const settings = { hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: `node --no-warnings "${hook}"` }] }] } };
      writeFileSync(file, JSON.stringify(settings));
      uninstall();
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(settings);
      expect(existsSync(hook)).toBe(true);
      execFileSync(process.execPath, ['--no-warnings', hook], { cwd: home, env: { HOME: home, CLAUDE_CONFIG_DIR: config }, input: '{}' });
    });

    it('keeps the find-node bootstrap and its config helper for a kept hook registered through it', () => {
      mkdirSync(join(config, 'hooks/lib'), { recursive: true });
      const hook = join(config, 'hooks/session-end.mjs');
      const find = join(config, 'hooks/find-node.sh');
      const configDir = join(config, 'hooks/lib/config-dir.sh');
      writeFileSync(hook, "console.log('custom');\n");
      copyFileSync('scripts/find-node.sh', find);
      copyFileSync('scripts/lib/config-dir.sh', configDir);
      writeFileSync(join(config, '.omc-config.json'), JSON.stringify({ nodeBinary: process.execPath }));
      const file = join(config, 'settings.json');
      const settings = { hooks: { SessionEnd: [{ hooks: [{ type: 'command', command: `sh "${find}" "${hook}"` }] }] } };
      writeFileSync(file, JSON.stringify(settings));
      uninstall();
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(settings);
      expect(existsSync(find)).toBe(true);
      expect(existsSync(configDir)).toBe(true);
      expect(existsSync(join(config, '.omc-config.json'))).toBe(true);
      expect(execFileSync('sh', [find, hook], {
        encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: config },
      })).toBe('custom\n');
    });

    it('preserves default tilde hooks and HUD when uninstalling a custom config', () => {
      const settings = { statusLine: 'node ~/.claude/hud/omc-hud.mjs', hooks: { SessionEnd: [{ hooks: [omc] }] } };
      const file = join(config, 'settings.json');
      writeFileSync(file, JSON.stringify(settings));
      uninstall();
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(settings);
    });

    it('retains registrations for preserved scripts alongside bundled hooks', () => {
      mkdirSync(join(config, 'hooks'));
      writeFileSync(join(config, 'hooks/session-start.mjs'), 'custom');
      copyFileSync('templates/hooks/session-end.mjs', join(config, 'hooks/session-end.mjs'));
      const own = { type: 'command', command: `node "${config}/hooks/session-start.mjs"` };
      const bundled = { type: 'command', command: `node "${config}/hooks/session-end.mjs"` };
      const file = join(config, 'settings.json');
      writeFileSync(file, JSON.stringify({ hooks: {
        SessionStart: [{ hooks: [own] }], SessionEnd: [{ hooks: [bundled] }],
      } }));
      uninstall();
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ hooks: { SessionStart: [{ hooks: [own] }] } });
    });

    it.each([true, false])('matches legacy HOME paths only for the default config (default: %s)', (isDefault) => {
      if (isDefault) config = join(home, '.claude');
      mkdirSync(join(config, 'hooks'), { recursive: true });
      const script = join(config, 'hooks/keyword-detector.sh');
      writeFileSync(script, 'legacy');
      const hooks = ['$HOME', '${HOME}'].map(root => ({
        type: 'command', command: `bash "${root}/.claude/hooks/keyword-detector.sh"`,
      }));
      const settings = { hooks: { UserPromptSubmit: [{ hooks }] } };
      const file = join(config, 'settings.json');
      writeFileSync(file, JSON.stringify(settings));
      uninstall();
      expect(existsSync(script)).toBe(false);
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(isDefault ? {} : settings);
    });

    it('keeps custom hooks, prompts, matchers and status while pruning empty groups and events', () => {
      config = join(home, '.claude');
      mkdirSync(config);
      const file = join(config, 'settings.json');
      const settings = { statusLine, hooks: {
        SessionEnd: [{ hooks: [omc] }],
        Stop: [{ hooks: [omc] }, { matcher: '.*', hooks: [custom, omc, prompt] }],
      } };
      writeFileSync(file, JSON.stringify(settings));
      uninstall();
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ statusLine, hooks: {
        Stop: [{ matcher: '.*', hooks: [custom, prompt] }],
      } });
      expect(JSON.parse(readFileSync(`${file}.bak`, 'utf8'))).toEqual(settings);
    });

    it('removes only the OMC block from CLAUDE.md and keeps a backup of the whole file', () => {
      const file = join(config, 'CLAUDE.md');
      const original = 'my notes before\n<!-- OMC:START -->\n<!-- OMC:VERSION:9.9.9 -->\n# OMC\n<!-- OMC:END -->\nmy notes after\n';
      writeFileSync(file, original);

      uninstall();

      expect(readFileSync(file, 'utf8')).toBe('my notes before\nmy notes after\n');
      expect(readFileSync(`${file}.bak`, 'utf8')).toBe(original);
    });

    it('leaves CLAUDE.md untouched when its OMC markers are unpaired', () => {
      const file = join(config, 'CLAUDE.md');
      const original = 'my notes\n<!-- OMC:START -->\nno end marker\n';
      writeFileSync(file, original);

      uninstall();

      expect(readFileSync(file, 'utf8')).toBe(original);
      expect(existsSync(`${file}.bak`)).toBe(false);
    });

    it('removes the HUD status and last hook event without disturbing other settings', () => {
      config = join(home, '.claude');
      mkdirSync(config);
      const file = join(config, 'settings.json');
      writeFileSync(file, JSON.stringify({
        statusLine: { type: 'command', command: 'node ~/.claude/hud/omc-hud.mjs' },
        hooks: { SessionEnd: [{ hooks: [omc] }] }, theme: 'dark',
      }));
      uninstall();
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ theme: 'dark' });
    });

    it('removes hooks and HUD status that run from this config dir, including an absolute path', () => {
      const file = join(config, 'settings.json');
      const ownAbsolute = { type: 'command', command: `node "${join(config, 'hooks', 'session-end.mjs')}"` };
      writeFileSync(file, JSON.stringify({
        statusLine: { type: 'command', command: `node "${join(config, 'hud', 'omc-hud.mjs')}"` },
        hooks: { SessionEnd: [{ hooks: [ownAbsolute] }] },
      }));
      uninstall();
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({});
    });

    it('keeps a custom HUD prefix and hooks under a different root with the same suffix', () => {
      const file = join(config, 'settings.json');
      const settings = {
        statusLine: `node "${config}/hud/omc-hud-local.mjs"`,
        hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `node "/other${config}/hooks/session-start.mjs"` }] }] },
      };
      writeFileSync(file, JSON.stringify(settings));
      uninstall();
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(settings);
    });

    it('keeps hooks and status lines that run another installation or another tool', () => {
      const file = join(config, 'settings.json');
      const elsewhere = { type: 'command', command: 'node "/srv/other/hooks/session-start.mjs"' };
      const otherTool = { type: 'command', command: 'node /srv/omc-hud-notes/render.js' };
      const settings = { statusLine: otherTool, hooks: { SessionStart: [{ hooks: [elsewhere] }] } };
      writeFileSync(file, JSON.stringify(settings));
      uninstall();
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(settings);
    });
  });
});
