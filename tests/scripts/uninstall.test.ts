import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

  function uninstall() {
    execFileSync('script', ['-qec', 'bash scripts/uninstall.sh', '/dev/null'], {
      env: { PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: config },
      input: 'y\n', timeout: 10000,
    });
  }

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
    copyFileSync('templates/hooks/lib/atomic-write.mjs', bundledLib);
    writeFileSync(userHud, 'notes');
    writeFileSync(bundledHud, 'hud');
    uninstall();
    expect(existsSync(bundledHook)).toBe(false);
    expect(readFileSync(userHook, 'utf8')).toBe('my session start');
    expect(existsSync(bundledLib)).toBe(false);
    expect(readFileSync(userLib, 'utf8')).toBe('mine');
    expect(existsSync(bundledHud)).toBe(false);
    expect(readFileSync(userHud, 'utf8')).toBe('notes');
  });

  describe.skipIf(spawnSync('jq', ['--version']).status !== 0)('settings cleanup', () => {
    const omc = { type: 'command', command: 'node "~/.claude/hooks/session-end.mjs"' };
    const custom = { type: 'command', command: 'node hooks/session-end.mjs.custom' };
    const prompt = { type: 'prompt', prompt: 'Check output' };
    const statusLine = { type: 'command', command: 'node custom.js' };

    it('keeps custom hooks, prompts, matchers and status while pruning empty groups and events', () => {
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

    it('removes the HUD status and last hook event without disturbing other settings', () => {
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
