import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { memorySaveTool } from '../../tools/memory-save.js';
import { trustedDirectory } from '../../lib/trusted-directory.js';
import { writeOrigin } from '../../lib/write-origin.js';
import { callDirectoryOf, inCallDirectory } from '../client-project.js';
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
    expect(textOf(preview)).toContain('in no project');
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
