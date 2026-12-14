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
  });
});
