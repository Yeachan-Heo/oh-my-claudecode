import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getGlobalOmcStatePath } from '../../utils/paths.js';
import {
  installHookScript,
  planHookInstall,
  planHookRemoval,
  restoreHookFile,
  writeHookFile,
  type HookFileEdit,
} from '../provider-hooks-file.js';
import { shellQuote } from '../tmux-session.js';

// A test seam: the next publication that has a before-rename hook writes `content` to the target first, after the plan's check.
const race = vi.hoisted(() => ({ content: null as string | null }));

vi.mock('../../lib/atomic-write.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/atomic-write.js')>();
  return {
    ...actual,
    atomicWriteFileSync: (...args: Parameters<typeof actual.atomicWriteFileSync>) => {
      const [filePath, , hooks] = args;
      if (race.content !== null && hooks?.beforeRename !== undefined) {
        writeFileSync(filePath, race.content);
        race.content = null;
      }
      return actual.atomicWriteFileSync(...args);
    },
  };
});

const SCRIPT_NAME = 'provider-state-hook.mjs';
const BACKUP_NAME = 'hooks.json.omc-backup';
const CHANGED = 'hooks.json changed while installing; run the command again.';

interface HookGroup {
  hooks: Array<{ type: string; command: string; timeout?: number }>;
}

interface HooksDocument {
  model?: string;
  version?: number;
  hooks: Record<string, HookGroup[]>;
}

interface FlatEntry {
  command: string;
  timeout?: number;
}

interface FlatDocument {
  version?: number;
  hooks: Record<string, FlatEntry[]>;
}

const USER_GROUP: HookGroup = { hooks: [{ type: 'command', command: 'user-stop-script', timeout: 10 }] };

let root = '';
let restoreEnv: () => void = () => {};

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-hooks-file-')));
  const previous = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    OMC_HOME: process.env.OMC_HOME,
    OMC_RUNTIME_CLI_PATH: process.env.OMC_RUNTIME_CLI_PATH,
  };
  process.env.HOME = root;
  process.env.USERPROFILE = root;
  process.env.OMC_HOME = join(root, 'omc-home');
  process.env.OMC_RUNTIME_CLI_PATH = join(root, 'bridge', 'runtime-cli.cjs');
  restoreEnv = () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
});

afterEach(() => {
  restoreEnv();
  race.content = null;
  rmSync(root, { recursive: true, force: true });
});

/** A directory standing in for a Codex home. The real one is never touched. */
function codexHome(): string {
  const dir = join(root, 'codex-home');
  mkdirSync(dir, { recursive: true });
  return dir;
}

function scriptPathFor(): string {
  return getGlobalOmcStatePath('provider-hooks', SCRIPT_NAME);
}

/** A command that names the hook script, as the installed hook does. */
function commandFor(label: string): string {
  return `node '${scriptPathFor()}' ${label}`;
}

function groupWith(command: string): HookGroup {
  return { hooks: [{ type: 'command', command, timeout: 3 }] };
}

function entriesFor(command: string): Record<string, unknown> {
  return { Stop: groupWith(command), UserPromptSubmit: groupWith(command) };
}

function userHooksFile(): string {
  return `${JSON.stringify({ model: 'kept', hooks: { Stop: [USER_GROUP] } }, null, 2)}\n`;
}

function planInstall(path: string, command: string): HookFileEdit {
  return planHookInstall({ path, scriptPath: scriptPathFor(), entries: entriesFor(command), topLevel: { version: 1 } });
}

function install(path: string, command: string): HookFileEdit {
  const edit = planInstall(path, command);
  writeHookFile(edit);
  return edit;
}

function readDocument(path: string): HooksDocument {
  return JSON.parse(readFileSync(path, 'utf8')) as HooksDocument;
}

function readFlatDocument(path: string): FlatDocument {
  return JSON.parse(readFileSync(path, 'utf8')) as FlatDocument;
}

describe('planHookInstall and writeHookFile', () => {
  it('keeps a user hook first and appends ours after it', () => {
    const path = join(codexHome(), 'hooks.json');
    writeFileSync(path, userHooksFile());

    install(path, commandFor('ours'));

    const doc = readDocument(path);
    expect(doc.model).toBe('kept');
    expect(doc.version).toBe(1);
    expect(doc.hooks.Stop).toHaveLength(2);
    expect(doc.hooks.Stop[0]).toEqual(USER_GROUP);
    expect(doc.hooks.Stop[1]).toEqual(groupWith(commandFor('ours')));
    expect(doc.hooks.UserPromptSubmit).toEqual([groupWith(commandFor('ours'))]);
  });

  it('a second install leaves the bytes unchanged and adds no entries', () => {
    const path = join(codexHome(), 'hooks.json');
    writeFileSync(path, userHooksFile());
    install(path, commandFor('ours'));
    const first = readFileSync(path);

    const again = planInstall(path, commandFor('ours'));
    expect(again.changed).toBe(false);
    writeHookFile(again);

    expect(readFileSync(path).equals(first)).toBe(true);
    expect(readDocument(path).hooks.Stop).toHaveLength(2);
  });

  it('a reinstall replaces our group in place rather than adding another', () => {
    const path = join(codexHome(), 'hooks.json');
    writeFileSync(path, userHooksFile());
    install(path, commandFor('old'));

    install(path, commandFor('new'));

    const stop = readDocument(path).hooks.Stop;
    expect(stop).toHaveLength(2);
    expect(stop[0]).toEqual(USER_GROUP);
    expect(stop[1]).toEqual(groupWith(commandFor('new')));
  });

  it('a reinstall keeps a user hook that was added to our group', () => {
    const path = join(codexHome(), 'hooks.json');
    writeFileSync(path, userHooksFile());
    install(path, commandFor('old'));
    const doc = readDocument(path);
    doc.hooks.Stop[1].hooks.push(USER_GROUP.hooks[0]);
    writeFileSync(path, `${JSON.stringify(doc, null, 2)}\n`);

    install(path, commandFor('new'));

    expect(readDocument(path).hooks.Stop).toEqual([
      USER_GROUP,
      groupWith(commandFor('new')),
      { hooks: [USER_GROUP.hooks[0]] },
    ]);
  });

  it('refuses a file that changed after it was planned and writes nothing', () => {
    const path = join(codexHome(), 'hooks.json');
    writeFileSync(path, userHooksFile());
    const edit = planInstall(path, commandFor('ours'));
    writeFileSync(path, '{"changed":true}\n');

    expect(() => writeHookFile(edit)).toThrow(CHANGED);
    expect(readFileSync(path, 'utf8')).toBe('{"changed":true}\n');
    expect(existsSync(join(codexHome(), BACKUP_NAME))).toBe(false);
  });

  it('refuses a file that appeared after the plan found none, and writes nothing', () => {
    const path = join(codexHome(), 'hooks.json');
    const edit = planInstall(path, commandFor('ours'));
    writeFileSync(path, '{}\n');

    expect(() => writeHookFile(edit)).toThrow(CHANGED);
    expect(readFileSync(path, 'utf8')).toBe('{}\n');
  });

  it('refuses a file that changed between the check and the rename and keeps the bytes that replaced it', () => {
    const path = join(codexHome(), 'hooks.json');
    writeFileSync(path, userHooksFile());
    const edit = planInstall(path, commandFor('ours'));
    race.content = '{"changed":true}\n';

    expect(() => writeHookFile(edit)).toThrow(CHANGED);
    expect(race.content).toBeNull();
    expect(readFileSync(path, 'utf8')).toBe('{"changed":true}\n');
  });

  it('refuses unreadable JSON and malformed hooks without a write', () => {
    const path = join(codexHome(), 'hooks.json');
    const broken = ['{ not json', '[]', '{"hooks": []}', '{"hooks": {"Stop": {}}}'];
    for (const content of broken) {
      writeFileSync(path, content);

      expect(() => planInstall(path, commandFor('ours'))).toThrow();
      expect(() => planHookRemoval({ path, scriptPath: scriptPathFor() })).toThrow();
      expect(readFileSync(path, 'utf8')).toBe(content);
      expect(existsSync(join(codexHome(), BACKUP_NAME))).toBe(false);
    }
  });

  it('keeps the first backup of the original bytes across later changes', () => {
    const path = join(codexHome(), 'hooks.json');
    const original = userHooksFile();
    writeFileSync(path, original);
    install(path, commandFor('old'));

    install(path, commandFor('new'));

    expect(readFileSync(join(codexHome(), BACKUP_NAME), 'utf8')).toBe(original);
  });

  it('a file that did not exist is created, and restoring the plan removes it again', () => {
    const path = join(codexHome(), 'hooks.json');

    const edit = install(path, commandFor('ours'));

    expect(readDocument(path).hooks.Stop).toEqual([groupWith(commandFor('ours'))]);
    expect(existsSync(join(codexHome(), BACKUP_NAME))).toBe(false);
    restoreHookFile(edit);
    expect(existsSync(path)).toBe(false);
  });

  it('restoring the plan puts back the bytes the file had before', () => {
    const path = join(codexHome(), 'hooks.json');
    const original = userHooksFile();
    writeFileSync(path, original);

    const edit = install(path, commandFor('ours'));
    restoreHookFile(edit);

    expect(readFileSync(path, 'utf8')).toBe(original);
  });

  it('restoring the plan keeps a file that changed after the install', () => {
    const path = join(codexHome(), 'hooks.json');
    writeFileSync(path, userHooksFile());
    const edit = install(path, commandFor('ours'));
    writeFileSync(path, '{"changed":true}\n');

    restoreHookFile(edit);

    expect(readFileSync(path, 'utf8')).toBe('{"changed":true}\n');
  });

  it('restoring the plan keeps a file that changed between the check and the rename', () => {
    const path = join(codexHome(), 'hooks.json');
    writeFileSync(path, userHooksFile());
    const edit = install(path, commandFor('ours'));
    race.content = '{"changed":true}\n';

    expect(restoreHookFile(edit)).toBe(false);
    expect(race.content).toBeNull();
    expect(readFileSync(path, 'utf8')).toBe('{"changed":true}\n');
  });

  it('restoring the plan keeps a file that appeared after a first install', () => {
    const path = join(codexHome(), 'hooks.json');
    const edit = install(path, commandFor('ours'));
    writeFileSync(path, '{}\n');

    restoreHookFile(edit);

    expect(readFileSync(path, 'utf8')).toBe('{}\n');
  });

  it('restoreHookFile reports whether it put the bytes back', () => {
    const path = join(codexHome(), 'hooks.json');
    writeFileSync(path, userHooksFile());
    const restorable = install(path, commandFor('ours'));
    expect(restoreHookFile(restorable)).toBe(true);

    const changed = install(path, commandFor('ours'));
    writeFileSync(path, '{"changed":true}\n');
    expect(restoreHookFile(changed)).toBe(false);
    expect(readFileSync(path, 'utf8')).toBe('{"changed":true}\n');
  });

  it.skipIf(process.platform === 'win32')('writes through a symlink and keeps the link', () => {
    const real = join(root, 'dotfiles', 'hooks.json');
    mkdirSync(join(root, 'dotfiles'), { recursive: true });
    writeFileSync(real, userHooksFile());
    const link = join(codexHome(), 'hooks.json');
    symlinkSync(real, link);

    install(link, commandFor('ours'));

    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readDocument(real).hooks.Stop).toHaveLength(2);
  });

  it.skipIf(process.platform === 'win32')('keeps the mode of an existing file', () => {
    const path = join(codexHome(), 'hooks.json');
    writeFileSync(path, userHooksFile());
    chmodSync(path, 0o640);

    install(path, commandFor('ours'));

    expect(statSync(path).mode & 0o777).toBe(0o640);
  });
});

describe('planHookRemoval', () => {
  it('removes only our groups, keeps the user hook, and drops lists left empty', () => {
    const path = join(codexHome(), 'hooks.json');
    writeFileSync(path, userHooksFile());
    install(path, commandFor('ours'));

    writeHookFile(planHookRemoval({ path, scriptPath: scriptPathFor() }));

    const doc = readDocument(path);
    expect(doc.hooks.Stop).toEqual([USER_GROUP]);
    expect(doc.hooks.UserPromptSubmit).toBeUndefined();
    expect(readFileSync(path, 'utf8')).not.toContain(scriptPathFor());
  });

  it('removal drops only our hook from a group that also holds a user hook', () => {
    const path = join(codexHome(), 'hooks.json');
    const mixed = { matcher: 'Bash', hooks: [{ type: 'command', command: commandFor('ours'), timeout: 3 }, USER_GROUP.hooks[0]] };
    writeFileSync(path, `${JSON.stringify({ hooks: { Stop: [mixed] } }, null, 2)}\n`);

    writeHookFile(planHookRemoval({ path, scriptPath: scriptPathFor() }));

    expect(readDocument(path).hooks.Stop).toEqual([{ matcher: 'Bash', hooks: [USER_GROUP.hooks[0]] }]);
  });

  it('plans no write when the file has no group of ours', () => {
    const path = join(codexHome(), 'hooks.json');
    const original = userHooksFile();
    writeFileSync(path, original);

    const edit = planHookRemoval({ path, scriptPath: scriptPathFor() });

    expect(edit.changed).toBe(false);
    expect(edit.after).toBe(original);
  });

  it('plans no write when the file is absent', () => {
    const edit = planHookRemoval({ path: join(codexHome(), 'hooks.json'), scriptPath: scriptPathFor() });

    expect(edit.changed).toBe(false);
    expect(edit.before).toBeNull();
  });
});

describe('flat entries (Cursor shape)', () => {
  const FLAT_USER: FlatEntry = { command: 'user-stop-script', timeout: 10 };

  function flatEntry(command: string): FlatEntry {
    return { command, timeout: 3 };
  }

  function flatInstall(path: string, command: string): HookFileEdit {
    const edit = planHookInstall({
      path,
      scriptPath: scriptPathFor(),
      entries: { stop: flatEntry(command) },
      topLevel: { version: 1 },
    });
    writeHookFile(edit);
    return edit;
  }

  it('keeps a user entry first, appends ours, and a second install leaves the bytes unchanged', () => {
    const path = join(codexHome(), 'hooks.json');
    writeFileSync(path, `${JSON.stringify({ hooks: { stop: [FLAT_USER] } }, null, 2)}\n`);
    flatInstall(path, commandFor('ours'));
    const first = readFileSync(path);

    const again = planHookInstall({
      path,
      scriptPath: scriptPathFor(),
      entries: { stop: flatEntry(commandFor('ours')) },
      topLevel: { version: 1 },
    });
    expect(again.changed).toBe(false);

    expect(readFlatDocument(path).hooks.stop).toEqual([FLAT_USER, flatEntry(commandFor('ours'))]);
    expect(readFileSync(path).equals(first)).toBe(true);
  });

  it('a reinstall replaces our flat entry in place', () => {
    const path = join(codexHome(), 'hooks.json');
    writeFileSync(path, `${JSON.stringify({ hooks: { stop: [FLAT_USER] } }, null, 2)}\n`);
    flatInstall(path, commandFor('old'));

    flatInstall(path, commandFor('new'));

    expect(readFlatDocument(path).hooks.stop).toEqual([FLAT_USER, flatEntry(commandFor('new'))]);
  });

  it('removal drops our flat entries and keeps the user entry', () => {
    const path = join(codexHome(), 'hooks.json');
    writeFileSync(path, `${JSON.stringify({ hooks: { stop: [FLAT_USER] } }, null, 2)}\n`);
    flatInstall(path, commandFor('ours'));
    flatInstall(path, commandFor('ours'));

    writeHookFile(planHookRemoval({ path, scriptPath: scriptPathFor() }));

    expect(readFlatDocument(path).hooks.stop).toEqual([FLAT_USER]);
    expect(readFileSync(path, 'utf8')).not.toContain(scriptPathFor());
  });

  it('removal deletes an event list that only held our flat entry', () => {
    const path = join(codexHome(), 'hooks.json');
    flatInstall(path, commandFor('ours'));

    writeHookFile(planHookRemoval({ path, scriptPath: scriptPathFor() }));

    expect(readFlatDocument(path).hooks).toEqual({});
  });
});

describe('a script path with an apostrophe', () => {
  function apostrophePath(): string {
    return join(root, "O'Brien", SCRIPT_NAME);
  }

  /** The command as a POSIX install writes it: the script path is shell-quoted, so the raw path is not in it. */
  function quotedEntries(): Record<string, unknown> {
    return { Stop: groupWith(`node ${shellQuote(apostrophePath())} ours`) };
  }

  it('a second install recognises its own entry and leaves the bytes unchanged', () => {
    const path = join(codexHome(), 'hooks.json');
    writeHookFile(planHookInstall({ path, scriptPath: apostrophePath(), entries: quotedEntries() }));
    const first = readFileSync(path);

    const again = planHookInstall({ path, scriptPath: apostrophePath(), entries: quotedEntries() });

    expect(again.changed).toBe(false);
    expect(readFileSync(path).equals(first)).toBe(true);
  });

  it('removal removes our entry written with the quoted path', () => {
    const path = join(codexHome(), 'hooks.json');
    writeHookFile(planHookInstall({ path, scriptPath: apostrophePath(), entries: quotedEntries() }));

    writeHookFile(planHookRemoval({ path, scriptPath: apostrophePath() }));

    expect(readDocument(path).hooks).toEqual({});
  });
});

describe('installHookScript', () => {
  it('copies the hook script into OMC state, owner-only, and refreshes it on the next call', () => {
    mkdirSync(join(root, 'scripts'), { recursive: true });
    const source = join(root, 'scripts', SCRIPT_NAME);
    writeFileSync(source, 'process.exit(0);\n');

    const target = installHookScript();

    expect(target).toBe(scriptPathFor());
    expect(readFileSync(target, 'utf8')).toBe('process.exit(0);\n');
    if (process.platform !== 'win32') expect(statSync(target).mode & 0o777).toBe(0o600);

    writeFileSync(source, 'process.exit(1);\n');
    expect(installHookScript()).toBe(target);
    expect(readFileSync(target, 'utf8')).toBe('process.exit(1);\n');
  });
});
