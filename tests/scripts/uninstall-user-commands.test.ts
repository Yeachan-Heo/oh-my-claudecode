import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// util-linux script gives the real confirmation prompt a controlling terminal.
describe.skipIf(process.platform !== 'linux')('scripts/uninstall.sh keeps user-written commands', () => {
  let home: string;
  let config: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'omc-uninstall-commands-'));
    config = join(home, 'custom config');
    mkdirSync(config, { recursive: true });
  });
  afterEach(() => rmSync(home, { recursive: true, force: true }));

  function uninstall() {
    execFileSync('script', ['-qec', 'bash scripts/uninstall.sh', '/dev/null'], {
      cwd: process.cwd(),
      env: { PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: config },
      input: 'y\n',
      timeout: 10000,
    });
  }

  it.each(['coordinator.md', 'omc.md', 'ultrawork.md', 'deepsearch.md', 'planner.md', 'orchestrator.md'])(
    'keeps a user-written commands/%s that differs from anything OMC ships',
    (name) => {
      const commands = join(config, 'commands');
      mkdirSync(commands, { recursive: true });
      const file = join(commands, name);
      const body = `my own command ${name}\n`;
      writeFileSync(file, body);

      uninstall();

      expect(readFileSync(file, 'utf8')).toBe(body);
    },
  );

  it('removes a commands/planner.md that matches an older OMC release byte for byte', () => {
    const commands = join(config, 'commands');
    mkdirSync(commands, { recursive: true });
    const file = join(commands, 'planner.md');
    writeFileSync(file, '---\ndescription: Strategic planning with interview workflow\n---\n');

    uninstall();

    expect(existsSync(file)).toBe(false);
  });
});
