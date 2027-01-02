import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { NO_PROJECT_REASON } from '../../lib/memory-location.js';
import { memorySaveTool } from '../../tools/memory-save.js';
import { trustedDirectory } from '../../lib/trusted-directory.js';
import { writeOrigin } from '../../lib/write-origin.js';
import {
  CLIENT_ROOTS_WAIT_MS,
  ClientRoots,
  callDirectoryOf,
  connectClientRoots,
  inCallDirectory,
  listsRootsAt,
  localPathOfFileUri,
  resolveCallDirectory,
} from '../client-project.js';
import { standaloneTools, type ToolDef } from '../tool-registry.js';

/** The environment the memory tools read from process.env; each test sets it, and afterEach puts the real values back. */
const ENV_NAMES = ['HOME', 'USERPROFILE', 'OMC_HOME', 'OMC_ONLY_TOOLS', 'OMC_MEMORY', 'OMC_MEMORY_PROJECT', 'CLAUDE_CODE_SESSION_ID'] as const;

/** The memory group of OMC_ONLY_TOOLS, with OMC_MEMORY=1 so that recall_search is registered. */
const ONLY_MEMORY: Record<string, string | undefined> = { OMC_ONLY_TOOLS: 'memory', OMC_MEMORY: '1' };

const startCwd = process.cwd();
let base: string;
let home: string;
let saved: Record<string, string | undefined>;

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-client-call-')));
  home = join(base, 'home');
  mkdirSync(home);
  saved = Object.fromEntries(ENV_NAMES.map((name) => [name, process.env[name]]));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.OMC_HOME = join(base, 'omc-home');
  process.env.OMC_ONLY_TOOLS = 'memory';
  process.env.OMC_MEMORY = '1';
  delete process.env.OMC_MEMORY_PROJECT;
  delete process.env.CLAUDE_CODE_SESSION_ID;
});

afterEach(() => {
  vi.restoreAllMocks();
  process.chdir(startCwd);
  for (const name of ENV_NAMES) {
    const value = saved[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(base, { recursive: true, force: true, maxRetries: 5 });
});

/** A git repository of its own under the test base, with its real path. */
function gitProject(name: string): string {
  const dir = join(base, name);
  mkdirSync(dir);
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'ignore' });
  return realpathSync.native(dir);
}

function plainFolder(name: string): string {
  const dir = join(base, name);
  mkdirSync(dir);
  return realpathSync.native(dir);
}

function toolNamed(tools: ToolDef[], name: string): ToolDef {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`${name} is not listed`);
  return tool;
}

function textOf(reply: { content: Array<{ type: 'text'; text: string }> }): string {
  return reply.content.map((part) => part.text).join('\n');
}

describe('callDirectoryOf', () => {
  it('is the start directory without OMC_MEMORY_PROJECT', () => {
    const folder = plainFolder('plain');

    expect(callDirectoryOf({}, folder)).toEqual({ ok: true, directory: folder });
    expect(callDirectoryOf({}, home)).toEqual({ ok: true, directory: home });
  });

  it('refuses a start directory that no longer exists, with the reason, when OMC_MEMORY_PROJECT is not set', () => {
    const gone = join(base, 'gone');
    mkdirSync(gone);
    rmSync(gone, { recursive: true });

    const result = callDirectoryOf({}, gone);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('the folder the server started in does not exist or cannot be read');
  });

  it('is the project root that OMC_MEMORY_PROJECT names, even when it names a subdirectory of the project', () => {
    const project = gitProject('app');
    const sub = join(project, 'src');
    mkdirSync(sub);

    expect(callDirectoryOf({ OMC_MEMORY_PROJECT: sub }, base)).toEqual({ ok: true, directory: project });
  });

  it('refuses an OMC_MEMORY_PROJECT that names no project, with the reason', () => {
    const file = join(base, 'a-file');
    writeFileSync(file, 'x');
    const cases: Array<[string, string]> = [
      ['', 'OMC_MEMORY_PROJECT is set but empty'],
      ['relative/project', 'project path must be an absolute path'],
      [join(base, 'missing'), 'project directory does not exist or cannot be read'],
      [file, 'project path is not a directory'],
      [home, 'the home directory is not a project'],
    ];

    for (const [value, reason] of cases) {
      const result = callDirectoryOf({ OMC_MEMORY_PROJECT: value }, base);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toContain(reason);
    }
  });
});

describe('inCallDirectory', () => {
  it('gives each of two interleaved calls its own trusted directory and write origin, and leaves process.cwd() alone', async () => {
    const one = gitProject('one');
    const two = gitProject('two');
    const before = process.cwd();
    const seen = (directory: string) =>
      inCallDirectory(directory, async () => {
        await new Promise((resolve) => setImmediate(resolve));
        const first = [trustedDirectory(), writeOrigin()];
        await new Promise((resolve) => setImmediate(resolve));
        return [...first, trustedDirectory(), writeOrigin()];
      });

    const [a, b] = await Promise.all([seen(one), seen(two)]);

    expect(a).toEqual([one, one, one, one]);
    expect(b).toEqual([two, two, two, two]);
    expect(process.cwd()).toBe(before);
  });
});

describe('the memory group runs each call in its own directory', () => {
  it('keeps the entries of two projects apart when their calls run at once', async () => {
    const events: string[] = [];
    const original = memorySaveTool.handler;
    vi.spyOn(memorySaveTool, 'handler').mockImplementation(async (...params) => {
      events.push(`start ${params[0].title}`);
      await new Promise((resolve) => setImmediate(resolve));
      const reply = await original(...params);
      events.push(`end ${params[0].title}`);
      return reply;
    });
    const alpha = standaloneTools(ONLY_MEMORY, gitProject('alpha'));
    const beta = standaloneTools(ONLY_MEMORY, gitProject('beta'));
    const saveInAlpha = toolNamed(alpha, 'memory_save').handler({ title: 'Alpha pipeline', content: 'Alpha pipeline runs nightly.', scope: 'project' });
    const saveInBeta = toolNamed(beta, 'memory_save').handler({ title: 'Beta gateway', content: 'Beta gateway runs hourly.', scope: 'project' });

    const [alphaSaved, betaSaved] = await Promise.all([saveInAlpha, saveInBeta]);
    const alphaList = textOf(await toolNamed(alpha, 'memory_entry').handler({ action: 'list' }));
    const betaList = textOf(await toolNamed(beta, 'memory_entry').handler({ action: 'list' }));

    expect(events.slice(0, 2)).toEqual(['start Alpha pipeline', 'start Beta gateway']);
    expect(alphaSaved.isError).not.toBe(true);
    expect(betaSaved.isError).not.toBe(true);
    expect(alphaList).toContain('Alpha pipeline');
    expect(alphaList).not.toContain('Beta gateway');
    expect(betaList).toContain('Beta gateway');
    expect(betaList).not.toContain('Alpha pipeline');
  }, 30_000);

  it('reads the entries of the call directory with recall_search, whatever the process directory is', async () => {
    const alphaDir = gitProject('alpha');
    const betaDir = gitProject('beta');
    const alpha = standaloneTools(ONLY_MEMORY, alphaDir);
    const beta = standaloneTools(ONLY_MEMORY, betaDir);
    await toolNamed(alpha, 'memory_save').handler({ title: 'Alpha pipeline', content: 'Alpha pipeline runs nightly.', scope: 'project' });
    await toolNamed(beta, 'memory_save').handler({ title: 'Beta gateway', content: 'Beta gateway runs hourly.', scope: 'project' });

    process.chdir(betaDir);
    const found = textOf(await toolNamed(alpha, 'recall_search').handler({ query: 'pipeline nightly', workingDirectory: betaDir }));

    expect(found).toContain('Alpha pipeline');
    expect(found).not.toContain('Beta gateway');
    expect(process.cwd()).toBe(betaDir);
  }, 30_000);

  it('answers a call whose start folder no longer exists with the reason', async () => {
    const gone = join(base, 'gone');
    mkdirSync(gone);
    rmSync(gone, { recursive: true });
    const save = toolNamed(standaloneTools(ONLY_MEMORY, gone), 'memory_save');
    const reply = await save.handler({ title: 'Gone note', content: 'Gone note text.', scope: 'project' });

    expect(reply.isError).toBe(true);
    expect(textOf(reply)).toContain('Memory refused: the folder the server started in does not exist or cannot be read');
  });

  it('answers a call in a directory outside git with the library and the reason, and does not refuse it', async () => {
    const folder = plainFolder('plain');
    const preview = await toolNamed(standaloneTools(ONLY_MEMORY, folder), 'memory_save').handler({
      title: 'Folder note',
      content: 'Folder note text.',
      preview: true,
    });

    expect(preview.isError).not.toBe(true);
    expect(textOf(preview)).toContain(NO_PROJECT_REASON.folder);
  });

  it('answers a call in the home directory with the library and the reason, and does not refuse it', async () => {
    const preview = await toolNamed(standaloneTools(ONLY_MEMORY, home), 'memory_save').handler({
      title: 'Home note',
      content: 'Home note text.',
      preview: true,
    });

    expect(preview.isError).not.toBe(true);
    expect(textOf(preview)).toContain('in no project');
  });

  it('does not list entries of a project for a call that runs in another directory, and never changes the process directory', async () => {
    const project = gitProject('project');
    const other = gitProject('other');
    await toolNamed(standaloneTools(ONLY_MEMORY, project), 'memory_save').handler({ title: 'Only here', content: 'Only here.', scope: 'project' });

    process.chdir(other);
    const listed = textOf(await toolNamed(standaloneTools(ONLY_MEMORY, other), 'memory_entry').handler({ action: 'list' }));

    expect(listed).toBe('No memory entries.');
    expect(process.cwd()).toBe(other);
  }, 30_000);
});

describe('without OMC_ONLY_TOOLS', () => {
  it('lists the tools without reading the process directory', () => {
    const cwd = vi.spyOn(process, 'cwd');

    standaloneTools({});

    expect(cwd).not.toHaveBeenCalled();
  });
});

describe('localPathOfFileUri', () => {
  it('reads a POSIX file URI and decodes it', () => {
    expect(localPathOfFileUri('file:///srv/my%20app', 'linux')).toBe('/srv/my app');
  });

  it('keeps the drive letter of a Windows file URI, as the path the OS reads', () => {
    expect(localPathOfFileUri('file:///C:/Users/me/my%20app', 'win32')).toBe('C:\\Users\\me\\my app');
    expect(localPathOfFileUri('file:///D:/', 'win32')).toBe('D:\\');
  });

  it('refuses a Windows URI without a drive letter, a remote host, another scheme, and text that is no URI', () => {
    expect(localPathOfFileUri('file:///Users/me', 'win32')).toBeUndefined();
    expect(localPathOfFileUri('file://server/share/app', 'win32')).toBeUndefined();
    expect(localPathOfFileUri('https://example.com/app', 'linux')).toBeUndefined();
    expect(localPathOfFileUri('not a uri', 'linux')).toBeUndefined();
  });
});

describe('listsRootsAt', () => {
  it('is true for the 2025 revisions and false from 2026-07-28 on', () => {
    expect(listsRootsAt('2025-03-26')).toBe(true);
    expect(listsRootsAt('2025-11-25')).toBe(true);
    expect(listsRootsAt('2026-07-28')).toBe(false);
  });
});

describe('connectClientRoots', () => {
  const uri = 'file:///srv/app';

  it('reads the roots of a 2025 client that declares the capability', async () => {
    const peer = { getClientCapabilities: () => ({ roots: {} }), listRoots: vi.fn(async () => ({ roots: [{ uri }] })) };
    const roots = new ClientRoots();
    connectClientRoots(roots, peer, () => true);

    await expect(roots.uris()).resolves.toEqual([uri]);
  });

  it('reads nothing from a client without the roots capability, so its calls use the start directory', async () => {
    const peer = { getClientCapabilities: () => ({}), listRoots: vi.fn(async () => ({ roots: [{ uri }] })) };
    const roots = new ClientRoots();
    connectClientRoots(roots, peer, () => true);

    await expect(roots.uris()).resolves.toEqual([]);
    expect(peer.listRoots).not.toHaveBeenCalled();
  });

  it('reads nothing from a revision that does not list roots', async () => {
    const peer = { getClientCapabilities: () => ({ roots: {} }), listRoots: vi.fn(async () => ({ roots: [{ uri }] })) };
    const roots = new ClientRoots();
    connectClientRoots(roots, peer, () => false);

    await expect(roots.uris()).resolves.toEqual([]);
    expect(peer.listRoots).not.toHaveBeenCalled();
  });
});

describe('ClientRoots', () => {
  it('has no roots before a reader is connected, and does not wait', async () => {
    await expect(new ClientRoots().uris()).resolves.toEqual([]);
  });

  it('gives up waiting for an answer after the limit, and does not wait again for that same read', async () => {
    vi.useFakeTimers();
    try {
      const roots = new ClientRoots();
      roots.connect(() => new Promise<readonly string[]>(() => {}));

      const first = roots.uris();
      await vi.advanceTimersByTimeAsync(CLIENT_ROOTS_WAIT_MS);
      await expect(first).resolves.toEqual([]);
      await expect(roots.uris()).resolves.toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives two calls made before the answer the same roots, and reads them once', async () => {
    vi.useFakeTimers();
    try {
      let answer: (uris: readonly string[]) => void = () => {};
      const reader = vi.fn(() => new Promise<readonly string[]>((resolve) => { answer = resolve; }));
      const roots = new ClientRoots();
      roots.connect(reader);

      const first = roots.uris();
      const second = roots.uris();
      await vi.advanceTimersByTimeAsync(CLIENT_ROOTS_WAIT_MS / 2);
      answer(['file:///srv/app']);

      await expect(first).resolves.toEqual(['file:///srv/app']);
      await expect(second).resolves.toEqual(['file:///srv/app']);
      expect(reader).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps an answer that comes after the limit for the calls after it', async () => {
    vi.useFakeTimers();
    try {
      let answer: (uris: readonly string[]) => void = () => {};
      const roots = new ClientRoots();
      roots.connect(() => new Promise<readonly string[]>((resolve) => { answer = resolve; }));

      const first = roots.uris();
      await vi.advanceTimersByTimeAsync(CLIENT_ROOTS_WAIT_MS);
      await expect(first).resolves.toEqual([]);
      answer(['file:///srv/app']);
      await vi.advanceTimersByTimeAsync(0);
      await expect(roots.uris()).resolves.toEqual(['file:///srv/app']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reads again after a change, and a read from before the change no longer sets the roots', async () => {
    vi.useFakeTimers();
    try {
      const pending: Array<(uris: readonly string[]) => void> = [];
      const roots = new ClientRoots();
      roots.connect(() => new Promise<readonly string[]>((resolve) => { pending.push(resolve); }));

      const before = roots.uris();
      await vi.advanceTimersByTimeAsync(CLIENT_ROOTS_WAIT_MS);
      await expect(before).resolves.toEqual([]);

      roots.changed();
      const after = roots.uris();
      await vi.advanceTimersByTimeAsync(0);
      pending[0]?.(['file:///srv/stale']);
      pending[1]?.(['file:///srv/fresh']);
      await expect(after).resolves.toEqual(['file:///srv/fresh']);
      await expect(roots.uris()).resolves.toEqual(['file:///srv/fresh']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('counts a read that fails as no roots', async () => {
    const roots = new ClientRoots();
    roots.connect(async () => {
      throw new Error('the client does not answer roots/list');
    });

    await expect(roots.uris()).resolves.toEqual([]);
  });
});

describe('the memory group takes its directory from the roots of the client', () => {
  let calls: unknown[];

  beforeEach(() => {
    calls = [];
    vi.spyOn(memorySaveTool, 'handler').mockImplementation(async (input) => {
      calls.push(input);
      return { content: [{ type: 'text', text: 'saved' }] };
    });
  });

  /** Roots whose answer is the file:// URIs of the directories `listed` returns at the time of the call. */
  function rootsOf(listed: () => string[]): ClientRoots {
    const roots = new ClientRoots();
    roots.connect(async () => listed().map((dir) => pathToFileURL(dir).href));
    return roots;
  }

  /** Saves one entry with `tools` and returns the directory the save ran in. */
  async function directoryOfSave(tools: ToolDef[], args: Record<string, unknown> = {}): Promise<unknown> {
    await toolNamed(tools, 'memory_save').handler({ title: 'Root note', content: 'Root note text.', ...args });
    return (calls[calls.length - 1] as { workingDirectory?: unknown }).workingDirectory;
  }

  it('takes the one project among the roots, whatever the start directory is', async () => {
    const project = gitProject('app');
    const tools = standaloneTools(ONLY_MEMORY, plainFolder('start'), rootsOf(() => [project]));

    expect(await directoryOfSave(tools)).toBe(project);
  });

  it('takes the project that holds the workingDirectory of the call, among several roots', async () => {
    const one = gitProject('one');
    const two = gitProject('two');
    mkdirSync(join(two, 'src'));
    const tools = standaloneTools(ONLY_MEMORY, plainFolder('start'), rootsOf(() => [one, two]));

    expect(await directoryOfSave(tools, { workingDirectory: join(two, 'src') })).toBe(two);
  });

  it('takes the project that holds the start directory when the call names none of the roots', async () => {
    const one = gitProject('one');
    const two = gitProject('two');
    mkdirSync(join(two, 'src'));
    const tools = standaloneTools(ONLY_MEMORY, join(two, 'src'), rootsOf(() => [one, two]));

    expect(await directoryOfSave(tools)).toBe(two);
  });

  it('uses the start directory when several roots decide nothing', async () => {
    const one = gitProject('one');
    const two = gitProject('two');
    const start = plainFolder('start');
    const tools = standaloneTools(ONLY_MEMORY, start, rootsOf(() => [one, two]));

    expect(await directoryOfSave(tools)).toBe(start);
  });

  it('skips a root that does not exist, one in no project, and one that is not a file URI', async () => {
    const project = gitProject('app');
    const roots = new ClientRoots();
    roots.connect(async () => [pathToFileURL(join(base, 'gone')).href, pathToFileURL(home).href, 'https://example.com/app', pathToFileURL(project).href]);
    const tools = standaloneTools(ONLY_MEMORY, plainFolder('start'), roots);

    expect(await directoryOfSave(tools)).toBe(project);
  });

  it('uses the start directory for a client without roots, as before', async () => {
    const start = plainFolder('start');

    expect(await directoryOfSave(standaloneTools(ONLY_MEMORY, start, rootsOf(() => [])))).toBe(start);
    expect(await directoryOfSave(standaloneTools(ONLY_MEMORY, start))).toBe(start);
  });

  it('lets OMC_MEMORY_PROJECT decide without reading the roots', async () => {
    const project = gitProject('app');
    const listed = vi.fn(() => [plainFolder('other')]);
    const tools = standaloneTools({ ...ONLY_MEMORY, OMC_MEMORY_PROJECT: project }, plainFolder('start'), rootsOf(listed));

    expect(await directoryOfSave(tools)).toBe(project);
    expect(listed).not.toHaveBeenCalled();
  });

  it('takes the new roots after a change, and leaves the process directory alone', async () => {
    const one = gitProject('one');
    const two = gitProject('two');
    let listed = [one];
    const roots = rootsOf(() => listed);
    const tools = standaloneTools(ONLY_MEMORY, plainFolder('start'), roots);

    const before = process.cwd();
    expect(await directoryOfSave(tools)).toBe(one);
    listed = [two];
    roots.changed();
    expect(await directoryOfSave(tools)).toBe(two);
    expect(process.cwd()).toBe(before);
  });

  it('settles on the start directory when no roots are connected', async () => {
    const start = plainFolder('start');

    await expect(resolveCallDirectory({}, start, new ClientRoots(), undefined)).resolves.toEqual({ ok: true, directory: start });
  });
});
