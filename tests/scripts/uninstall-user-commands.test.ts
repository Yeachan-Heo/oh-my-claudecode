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

  function uninstall(): string {
    return execFileSync('script', ['-qec', 'bash scripts/uninstall.sh', '/dev/null'], {
      cwd: process.cwd(),
      env: { PATH: process.env.PATH, HOME: home, CLAUDE_CONFIG_DIR: config },
      input: 'y\n',
      timeout: 10000,
    }).toString();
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

  it('removes a commands/cancel-ralph.md written by an older installer from COMMAND_DEFINITIONS', () => {
    const commands = join(config, 'commands');
    mkdirSync(commands, { recursive: true });
    const file = join(commands, 'cancel-ralph.md');
    writeFileSync(file, '---\ndescription: Cancel active Ralph Loop\n---\n\n[RALPH LOOP CANCELLED]\n\nThe Ralph Loop has been cancelled. You can stop working on the current task.\n\nIf you want to start a new loop, use `/ralph-loop "task description"`.');

    uninstall();

    expect(existsSync(file)).toBe(false);
  });

  it('removes a commands/planner.md that matches an older OMC release byte for byte', () => {
    const commands = join(config, 'commands');
    mkdirSync(commands, { recursive: true });
    const file = join(commands, 'planner.md');
    writeFileSync(file, '---\ndescription: Strategic planning with interview workflow\n---\n');

    uninstall();

    expect(existsSync(file)).toBe(false);
  });

  it('removes a commands/ultraqa.md whose bytes match an older OMC release', () => {
    const commands = join(config, 'commands');
    mkdirSync(commands, { recursive: true });
    const file = join(commands, 'ultraqa.md');
    writeFileSync(
      file,
      [
        '---',
        'description: "QA cycling workflow - test, verify, fix, repeat until goal met"',
        '---',
        '',
        'This command is deprecated. Invoke the skill instead:',
        '',
        '```',
        '/oh-my-claudecode:ultraqa',
        '```',
        '',
        'Pass any arguments after the skill name. For example:',
        '',
        '```',
        '/oh-my-claudecode:ultraqa <your arguments here>',
        '```',
        '',
      ].join('\n'),
    );

    uninstall();

    expect(existsSync(file)).toBe(false);
  });

  it.each([
    'cancel-ultraqa',
    'note',
    'ralph-init',
    'sisyphus-default-global',
    'ultraqa',
    'ultrawork-ralph',
  ])('keeps a user-written commands/%s.md and names it in the Kept message', (name) => {
    const commands = join(config, 'commands');
    mkdirSync(commands, { recursive: true });
    const file = join(commands, `${name}.md`);
    const body = `my own command ${name}\n`;
    writeFileSync(file, body);

    const output = uninstall();

    expect(readFileSync(file, 'utf8')).toBe(body);
    expect(output).toMatch(new RegExp(`Kept (\\S+ )*${name}\\.md( |:)`));
  });
});
