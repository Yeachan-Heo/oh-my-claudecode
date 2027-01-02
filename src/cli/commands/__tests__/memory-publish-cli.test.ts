/**
 * The memory CLI commands that touch gbrain and the publish queue, run for real against a temporary project:
 * `memory import --from gbrain` (the refused flag pair, a gbrain that keeps failing), `memory publish drain` (the switches gate the queue)
 * and `memory publish obsidian` (every page, in batches, into the project folder). The gbrain command is a fake shell script.
 */
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { Command } from 'commander';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ingestKnowledge } from '../../../hooks/wiki/ingest.js';
import { getWikiDir, listPages } from '../../../hooks/wiki/storage.js';
import { enqueuePublish, listPublishQueue, projectSegment, publishEnabled, publishQueueDir, readPublishEntry, type PublishEntry } from '../../../features/memory-publish/queue.js';
import { allTools } from '../../../mcp/tool-registry.js';
import { callStandaloneTool } from '../../../mcp/standalone-handlers.js';
import { clearSecurityConfigCache } from '../../../lib/security-config.js';
import { resolveSessionStateAnchor } from '../../../lib/worktree-paths.js';
import { memoryImportFromCommand } from '../memory-bundle.js';
import { memoryPublishDrainCommand, memoryPublishObsidianCommand } from '../memory-publish.js';

// The drain process is replaced by a fake: a test must never start a real drain.
vi.mock('../../../features/memory-publish/drainer.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../../../features/memory-publish/drainer.js')>()),
  startPublishDrain: () => {},
}));

const FAKE_GBRAIN = `#!/bin/sh
printf '%s\\n' "$*" >> "$GBRAIN_LOG"
case "$1" in
  list)
    after=""
    while [ $# -gt 0 ]; do
      if [ "$1" = "--updated-after" ]; then after="$2"; fi
      shift
    done
    if [ -z "$after" ]; then cat "$GBRAIN_DIR/list.json"; else cat "$GBRAIN_DIR/after-$after.json"; fi
    ;;
  get) cat "$GBRAIN_DIR/$2.json" ;;
  put) cat > /dev/null; printf '{}' ;;
  *) exit 2 ;;
esac
`;

// The gbrain fake is a `#!/bin/sh` script, so the tests that run it are skipped where /bin/sh is not available.
const onWindows = process.platform === 'win32';

let root: string;
let project: string;
let fakeDir: string;
let bin: string;
let log: string;

function listing(slugs: string[]): void {
  writeFileSync(join(fakeDir, 'list.json'), JSON.stringify(slugs.map((slug, index) => ({
    slug,
    type: 'person',
    title: slug,
    updated_at_iso: `2026-12-01T10:${String(index).padStart(2, '0')}:00.000Z`,
  }))));
}

function calls(): string[] {
  return existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean) : [];
}

/** The switch of the external services for one directory: security.disableExternalLLM in its project file. */
function holdExternalServices(dir: string): void {
  mkdirSync(join(dir, '.claude'), { recursive: true });
  writeFileSync(join(dir, '.claude', 'omc.jsonc'), JSON.stringify({ security: { disableExternalLLM: true } }));
}

/** A wiki page as the stores hand it to the queue. */
function wikiEntry(key = 'auth.md'): Omit<PublishEntry, 'sinks'> {
  return { project, key, kind: 'wiki', title: key, body: 'Token rules.', tags: [], sources: [], created: new Date().toISOString() };
}

/** The lines the publish drain printed on stdout. */
function logged(): string[] {
  return vi.mocked(console.log).mock.calls.map(call => String(call[0]));
}

// index.ts parses process.argv when it loads unless OMC_CLI_SKIP_PARSE is set; the memory commands below run through its program.
let savedSkipParse: string | undefined;
let program: Command;

beforeAll(async () => {
  savedSkipParse = process.env.OMC_CLI_SKIP_PARSE;
  process.env.OMC_CLI_SKIP_PARSE = '1';
  const { buildProgram } = await import('../../index.js');
  program = buildProgram();
}, 60_000);

afterAll(() => {
  if (savedSkipParse === undefined) delete process.env.OMC_CLI_SKIP_PARSE;
  else process.env.OMC_CLI_SKIP_PARSE = savedSkipParse;
});

/**
 * Runs `omc memory ...` through the program of src/cli/index.ts, so the preAction hook of the memory command sets OMC_MEMORY from
 * settings.json before the subcommand runs, as in the CLI. Gives the exit code the subcommand set.
 */
async function runMemory(args: string[]): Promise<number> {
  const previous = process.exitCode;
  process.exitCode = undefined;
  try {
    await program.parseAsync(['node', 'omc', 'memory', ...args]);
    return Number(process.exitCode ?? 0);
  } finally {
    process.exitCode = previous;
  }
}

/** Writes one entry of the publish queue, as the stores do when publishing is on. */
function queueEntry(): void {
  const dir = publishQueueDir(project);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${Date.now()}-aaaaaaaaaaaa.json`), JSON.stringify({
    project,
    key: 'auth.md',
    kind: 'wiki',
    title: 'Auth',
    body: 'Token rules.',
    tags: [],
    sources: [],
    created: new Date().toISOString(),
    sinks: ['gbrain'],
  }));
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-memory-cli-')));
  project = join(root, 'project');
  mkdirSync(project);
  // A git repository gives the project its own state root, as in the other memory tests.
  execFileSync('git', ['init', '-q', project]);
  fakeDir = join(root, 'fake');
  mkdirSync(fakeDir);
  bin = join(root, 'gbrain');
  log = join(root, 'calls.log');
  writeFileSync(bin, FAKE_GBRAIN);
  chmodSync(bin, 0o755);
  vi.stubEnv('GBRAIN_LOG', log);
  vi.stubEnv('GBRAIN_DIR', fakeDir);
  vi.stubEnv('HOME', root);
  vi.stubEnv('USERPROFILE', root);
  vi.stubEnv('OMC_GBRAIN_BIN', bin);
  vi.stubEnv('CLAUDE_PROJECT_DIR', '');
  vi.stubEnv('OMC_SECURITY', '');
  vi.stubEnv('OMC_MEMORY_PUBLISH_NOTION', '');
  clearSecurityConfigCache();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  clearSecurityConfigCache();
  rmSync(root, { recursive: true, force: true });
});

describe('memory import --from gbrain', () => {
  it('refuses --apply together with --dry-run and writes nothing', async () => {
    listing(['people-ana']);
    writeFileSync(join(fakeDir, 'people-ana.json'), JSON.stringify({ slug: 'people-ana', title: 'Ana', compiled_truth: 'Text.' }));
    const code = await memoryImportFromCommand('gbrain', { project, env: process.env, apply: true, dryRun: true, all: true });
    expect(code).toBe(1);
    expect(String(vi.mocked(console.error).mock.calls[0]?.[0])).toContain('--apply and --dry-run cannot be given together');
    expect(listPages(project)).toEqual([]);
    expect(calls()).toEqual([]);
  });

  it.skipIf(onWindows)('takes in every page with --all and returns 0', async () => {
    listing(['people-ana', 'deals-acme']);
    writeFileSync(join(fakeDir, 'people-ana.json'), JSON.stringify({ slug: 'people-ana', title: 'Ana', compiled_truth: 'Ana runs the team.' }));
    writeFileSync(join(fakeDir, 'deals-acme.json'), JSON.stringify({ slug: 'deals-acme', title: 'Acme', compiled_truth: 'Acme deal.' }));
    const code = await memoryImportFromCommand('gbrain', { project, env: process.env, apply: true, all: true });
    expect(code).toBe(0);
    expect(listPages(project)).toHaveLength(2);
  });

  it.skipIf(onWindows)('exits 1 when gbrain keeps failing to read pages', async () => {
    listing(['missing-a', 'missing-b', 'missing-c', 'missing-d', 'missing-e', 'missing-f']);
    const code = await memoryImportFromCommand('gbrain', { project, env: process.env, apply: true, all: true });
    expect(code).toBe(1);
    expect(String(vi.mocked(console.error).mock.calls[0]?.[0])).toContain('gbrain get failed 5 times in a row');
    expect(calls().filter(line => line.startsWith('get '))).toHaveLength(5);
  });

  it('refuses the preview and --apply when the project file sets disableExternalLLM, and starts no gbrain command', async () => {
    listing(['people-ana']);
    holdExternalServices(project);
    expect(await memoryImportFromCommand('gbrain', { project, env: process.env, all: true })).toBe(1);
    expect(String(vi.mocked(console.error).mock.calls[0]?.[0])).toContain(
      'import from gbrain is refused: security.disableExternalLLM is set, so no gbrain command is started',
    );
    expect(await memoryImportFromCommand('gbrain', { project, env: process.env, apply: true, all: true })).toBe(1);
    expect(calls()).toEqual([]);
    expect(listPages(project)).toEqual([]);
  });
});

describe('memory publish drain', () => {
  beforeEach(() => {
    queueEntry();
    vi.stubEnv('OMC_MEMORY_PUBLISH_GBRAIN', '1');
  });

  it('sends nothing while OMC_MEMORY_PUBLISH is off, and keeps the entry queued', async () => {
    vi.stubEnv('OMC_MEMORY_PUBLISH', '0');
    const code = await memoryPublishDrainCommand({ project });
    expect(code).toBe(0);
    expect(calls()).toEqual([]);
    expect(listPublishQueue(project)).toHaveLength(1);
    expect(vi.mocked(console.log).mock.calls[0]?.[0]).toBe('published 0, skipped 0');
  });

  it('sends nothing to a project that OMC_MEMORY_PUBLISH_EXCLUDE names, and keeps the entry queued', async () => {
    vi.stubEnv('OMC_MEMORY_PUBLISH', '1');
    vi.stubEnv('OMC_MEMORY_PUBLISH_EXCLUDE', basename(project));
    const code = await memoryPublishDrainCommand({ project });
    expect(code).toBe(0);
    expect(calls()).toEqual([]);
    expect(listPublishQueue(project)).toHaveLength(1);
  });

  it.skipIf(onWindows)('sends the queued entry to gbrain when publishing is on for the project', async () => {
    vi.stubEnv('OMC_MEMORY_PUBLISH', '1');
    const code = await memoryPublishDrainCommand({ project });
    expect(code).toBe(0);
    expect(calls().some(line => line.startsWith('put '))).toBe(true);
    expect(listPublishQueue(project)).toEqual([]);
  });

  it.skipIf(onWindows)('sends the entry of --project, not of the process cwd', async () => {
    const elsewhere = join(root, 'elsewhere');
    mkdirSync(elsewhere);
    vi.spyOn(process, 'cwd').mockReturnValue(elsewhere);
    vi.stubEnv('OMC_MEMORY_PUBLISH', '1');
    const code = await memoryPublishDrainCommand({ project });
    expect(code).toBe(0);
    expect(listPublishQueue(project)).toEqual([]);
  });

  it('holds an entry queued without a directory by the switch of the project root', async () => {
    // The entry of the beforeEach of this block has no directory: it counts from the project root.
    vi.stubEnv('OMC_MEMORY_PUBLISH', '1');
    holdExternalServices(project);
    expect(await memoryPublishDrainCommand({ project })).toBe(0);
    expect(logged()).toContain('published 0, skipped 0');
    expect(logged()).toContain('gbrain held auth.md: security.disableExternalLLM is set: no gbrain command is started');
    expect(calls()).toEqual([]);
    expect(listPublishQueue(project)).toHaveLength(1);
  });

  it('refuses a home directory under OMC_MEMORY=1: exit 1 with the reason, and creates no state', async () => {
    vi.stubEnv('OMC_MEMORY', '1');
    vi.stubEnv('OMC_MEMORY_PUBLISH', '1');
    const code = await memoryPublishDrainCommand({ project: root });
    expect(code).toBe(1);
    expect(String(vi.mocked(console.error).mock.calls[0]?.[0])).toContain('Memory location refused:');
    expect(calls()).toEqual([]);
    expect(existsSync(join(root, '.omc'))).toBe(false);
  });

  it.skipIf(onWindows)('still drains its own queue when the older queue cannot be looked for', async () => {
    // Outside git the older queue lives in the home folder. A home that is the filesystem root has no safe state root, so looking for it throws.
    // The source id of this computer is kept in the global state root: OMC_HOME keeps it inside this test's folder, not under the filesystem root.
    const outside = join(root, 'outside');
    mkdirSync(outside);
    vi.stubEnv('HOME', '/');
    vi.stubEnv('USERPROFILE', '/');
    vi.stubEnv('OMC_HOME', join(root, 'omc-home'));
    vi.stubEnv('OMC_MEMORY', '1');
    vi.stubEnv('OMC_MEMORY_PUBLISH', '1');
    enqueuePublish(outside, [{ ...wikiEntry(), project: outside }], process.env, outside);
    expect(listPublishQueue(outside)).toHaveLength(1);
    expect(await memoryPublishDrainCommand({ project: outside })).toBe(0);
    const errors = vi.mocked(console.error).mock.calls.map(call => String(call[0]));
    expect(errors.filter(line => line.startsWith('warning: could not look for an older publish queue'))).toHaveLength(1);
    expect(calls().some(line => line.startsWith('put '))).toBe(true);
    expect(listPublishQueue(outside)).toEqual([]);
  });
});

describe('memory publish from a linked worktree under OMC_MEMORY=1', () => {
  let worktree: string;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.stubEnv('OMC_MEMORY', '1');
    vi.stubEnv('OMC_MEMORY_PUBLISH', '1');
    vi.stubEnv('OMC_MEMORY_PUBLISH_GBRAIN', '1');
    // Notion is reached only through the global fetch, so a call to it shows here.
    fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    // The worktree shares the memory of the project: its memory root is the project root.
    execFileSync('git', ['-C', project, '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'init']);
    worktree = join(root, 'worktree');
    execFileSync('git', ['-C', project, 'worktree', 'add', '-q', '--detach', worktree]);
  });

  it('a write from the worktree with the switch queues nothing for gbrain or Notion, and a drain there sends nothing', async () => {
    vi.stubEnv('OMC_MEMORY_PUBLISH_NOTION', '1');
    vi.stubEnv('OMC_NOTION_TOKEN', 'secret_testtoken');
    vi.stubEnv('OMC_NOTION_DATABASE_ID', '0123456789abcdef0123456789abcdef');
    holdExternalServices(worktree);
    enqueuePublish(project, [wikiEntry()], process.env, worktree);
    expect(listPublishQueue(project)).toEqual([]);
    expect(await memoryPublishDrainCommand({ project: worktree })).toBe(0);
    expect(calls()).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps an entry queued from the main checkout while the drain runs in the worktree with the switch', async () => {
    enqueuePublish(project, [wikiEntry()], process.env, project);
    expect(listPublishQueue(project)).toHaveLength(1);
    holdExternalServices(worktree);
    expect(await memoryPublishDrainCommand({ project: worktree })).toBe(0);
    expect(logged()).toContain('published 0, skipped 0');
    expect(logged()).toContain('gbrain held auth.md: security.disableExternalLLM is set: no gbrain command is started');
    expect(calls()).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(listPublishQueue(project)).toHaveLength(1);
  });

  it.skipIf(onWindows)('sends that entry to gbrain when the drain runs in the main checkout, which holds no switch', async () => {
    // The switch is in the worktree only: it decides for the entries written there and for the drains run there.
    enqueuePublish(project, [wikiEntry()], process.env, project);
    holdExternalServices(worktree);
    expect(await memoryPublishDrainCommand({ project })).toBe(0);
    expect(calls().some(line => line.startsWith('put '))).toBe(true);
    expect(listPublishQueue(project)).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('holds an entry queued from the worktree before its switch was written, when the drain runs in the main checkout', async () => {
    enqueuePublish(project, [wikiEntry()], process.env, worktree);
    expect(listPublishQueue(project)).toHaveLength(1);
    holdExternalServices(worktree);
    expect(await memoryPublishDrainCommand({ project })).toBe(0);
    expect(logged()).toContain('gbrain held auth.md: security.disableExternalLLM is set: no gbrain command is started');
    expect(logged()).not.toContain('gbrain stopped');
    expect(calls()).toEqual([]);
    expect(listPublishQueue(project)).toHaveLength(1);
  });

  it('a manual drain takes OMC_MEMORY=1 from settings.json and holds the excluded content of the queue the hooks filled', async () => {
    // Queued under OMC_MEMORY=1 from the worktree before its switch exists, so the entry sits in the project's shared queue.
    enqueuePublish(project, [wikiEntry()], process.env, worktree);
    expect(listPublishQueue(project)).toHaveLength(1);
    holdExternalServices(worktree);
    // The shell does not set OMC_MEMORY: only the settings.json of an isolated config dir does.
    const configDir = join(root, 'claude-config');
    mkdirSync(configDir);
    writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ env: { OMC_MEMORY: '1' } }));
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
    const shellMemory = process.env.OMC_MEMORY;
    delete process.env.OMC_MEMORY;
    try {
      expect(await runMemory(['publish', 'drain', '--project', worktree])).toBe(0);
    } finally {
      // The memory command sets OMC_MEMORY from settings.json; the process gets back the value the test started with.
      if (shellMemory === undefined) delete process.env.OMC_MEMORY;
      else process.env.OMC_MEMORY = shellMemory;
    }
    expect(logged()).toContain('gbrain held auth.md: security.disableExternalLLM is set: no gbrain command is started');
    expect(calls()).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(listPublishQueue(project)).toHaveLength(1);
  });

  it('names the older queue and its count when the drain runs under OMC_MEMORY=1 and that queue is not empty', async () => {
    // A hook wrote this entry from the worktree with the switch off: it sits in the worktree's own queue, which the drain of the project does not read.
    const off = { ...process.env, OMC_MEMORY: '0' };
    const anchor = resolveSessionStateAnchor(worktree, off);
    enqueuePublish(worktree, [{ ...wikiEntry(), project: worktree }], off, worktree);
    expect(listPublishQueue(anchor, off)).toHaveLength(1);
    expect(await memoryPublishDrainCommand({ project: worktree })).toBe(0);
    const errors = vi.mocked(console.error).mock.calls.map(call => String(call[0]));
    expect(errors).toContain(`warning: ${publishQueueDir(anchor, off)} holds 1 queued entries that this drain does not read`);
    expect(errors).toContain(`warning: to send them, run in ${anchor}: OMC_MEMORY=0 omc memory publish drain (PowerShell: $env:OMC_MEMORY = '0'; omc memory publish drain; Remove-Item Env:OMC_MEMORY)`);
    expect(listPublishQueue(anchor, off)).toHaveLength(1);
  });

  it.skipIf(onWindows)('imports from the worktree under the switch that settings.json holds, into the project memory', async () => {
    const configDir = join(root, 'import-config');
    mkdirSync(configDir);
    writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ env: { OMC_MEMORY: '1' } }));
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
    listing(['people-ana']);
    writeFileSync(join(fakeDir, 'people-ana.json'), JSON.stringify({ slug: 'people-ana', title: 'Ana', compiled_truth: 'Ana runs the team.' }));
    // The shell does not set OMC_MEMORY: only the settings.json of the isolated config dir does.
    const shellMemory = process.env.OMC_MEMORY;
    delete process.env.OMC_MEMORY;
    try {
      expect(await runMemory(['import', '--from', 'gbrain', '--apply', '--all', '--project', worktree])).toBe(0);
    } finally {
      // The memory command sets OMC_MEMORY from settings.json; the process gets back the value the test started with.
      if (shellMemory === undefined) delete process.env.OMC_MEMORY;
      else process.env.OMC_MEMORY = shellMemory;
    }
    // Under the switch the worktree writes into the memory of the project, which is where the page is read from.
    expect(listPages(project)).toHaveLength(1);
  });

  it('exports from the worktree under the switch that settings.json holds, the same memory the hooks wrote', async () => {
    // A hook writes the page from the worktree under OMC_MEMORY=1: it lands in the memory of the project.
    ingestKnowledge(worktree, { title: 'Auth', content: 'Token rules.', tags: [], category: 'reference', sources: [] });
    expect(listPages(project)).toHaveLength(1);
    const configDir = join(root, 'export-config');
    mkdirSync(configDir);
    writeFileSync(join(configDir, 'settings.json'), JSON.stringify({ env: { OMC_MEMORY: '1' } }));
    vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
    // The shell does not set OMC_MEMORY: only the settings.json of the isolated config dir does.
    const shellMemory = process.env.OMC_MEMORY;
    delete process.env.OMC_MEMORY;
    try {
      expect(await runMemory(['export', '--json-file', join(root, 'bundle.json'), '--project', worktree])).toBe(0);
    } finally {
      // The memory command sets OMC_MEMORY from settings.json; the process gets back the value the test started with.
      if (shellMemory === undefined) delete process.env.OMC_MEMORY;
      else process.env.OMC_MEMORY = shellMemory;
    }
    expect(logged().some(line => line.startsWith('exported 1 concepts '))).toBe(true);
  });

  it('sends to the Obsidian vault from the worktree that holds the switch', async () => {
    const vault = join(root, 'vault');
    mkdirSync(join(vault, '.obsidian'), { recursive: true });
    vi.stubEnv('OMC_MEMORY_PUBLISH_OBSIDIAN_VAULT', vault);
    holdExternalServices(worktree);
    enqueuePublish(project, [wikiEntry()], process.env, worktree);
    expect(listPublishQueue(project)).toHaveLength(1);
    expect(await memoryPublishDrainCommand({ project: worktree })).toBe(0);
    expect(String(vi.mocked(console.log).mock.calls.at(-1)?.[0])).toBe('published 1, skipped 0');
    expect(listPublishQueue(project)).toEqual([]);
    expect(calls()).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.skipIf(onWindows)('sends a write from the worktree to gbrain when no switch applies', async () => {
    enqueuePublish(project, [wikiEntry()], process.env, worktree);
    expect(listPublishQueue(project)).toHaveLength(1);
    expect(await memoryPublishDrainCommand({ project: worktree })).toBe(0);
    expect(calls().some(line => line.startsWith('put '))).toBe(true);
    expect(listPublishQueue(project)).toEqual([]);
  });

  it.skipIf(onWindows)('a held entry at the head of the queue does not stop the entries behind it', async () => {
    // Queued from the worktree before its switch was written: it is held once the switch is there.
    enqueuePublish(project, [wikiEntry('auth.md')], process.env, worktree);
    holdExternalServices(worktree);
    enqueuePublish(project, [wikiEntry('billing.md')], process.env, project);
    expect(listPublishQueue(project)).toHaveLength(2);

    expect(await memoryPublishDrainCommand({ project })).toBe(0);

    const puts = calls().filter(line => line.startsWith('put ') && line.includes('/obs/'));
    expect(puts).toHaveLength(1);
    expect(puts[0]).toContain('billing');
    expect(logged()).toContain('gbrain held auth.md: security.disableExternalLLM is set: no gbrain command is started');
    const remaining = listPublishQueue(project).map(name => readPublishEntry(publishQueueDir(project), name));
    expect(remaining.map(entry => entry?.key)).toEqual(['auth.md']);
    expect(remaining[0]?.sinks).toEqual(['gbrain']);
  });

  it.skipIf(onWindows)('a later entry of a held page waits behind it, and the other pages are still sent', async () => {
    enqueuePublish(project, [wikiEntry('auth.md')], process.env, worktree);
    holdExternalServices(worktree);
    enqueuePublish(project, [wikiEntry('auth.md')], process.env, project);
    enqueuePublish(project, [wikiEntry('billing.md')], process.env, project);
    expect(listPublishQueue(project)).toHaveLength(3);

    expect(await memoryPublishDrainCommand({ project })).toBe(0);

    expect(logged()).toContain('gbrain held auth.md: an earlier entry of auth.md is held');
    const puts = calls().filter(line => line.startsWith('put ') && line.includes('/obs/'));
    expect(puts).toHaveLength(1);
    expect(puts[0]).toContain('billing');
    expect(listPublishQueue(project)).toHaveLength(2);
  });
  /** The entries of the project queue, oldest first. */
  function queuedEntries(): PublishEntry[] {
    return listPublishQueue(project)
      .map(name => readPublishEntry(publishQueueDir(project), name))
      .filter((entry): entry is PublishEntry => entry !== null);
  }

  /** A wiki page through wiki_add and a project note through project_memory_write, each called with the worktree as its directory. */
  async function writeFromWorktree(): Promise<void> {
    const page = await callStandaloneTool(allTools, 'wiki_add', { title: 'Auth', content: 'Token rules.', workingDirectory: worktree });
    expect(page.isError).toBe(false);
    const note = await callStandaloneTool(allTools, 'project_memory_write', {
      memory: { customNotes: [{ timestamp: Date.now(), source: 'manual', category: 'decision', content: 'Use cookies.' }] },
      workingDirectory: worktree,
    });
    expect(note.isError).toBe(false);
  }

  it('a wiki page and a project note written through the tool handlers from the worktree queue for Obsidian only, under its switch', async () => {
    mkdirSync(join(root, 'vault', '.obsidian'), { recursive: true });
    vi.stubEnv('OMC_MEMORY_PUBLISH_OBSIDIAN_VAULT', join(root, 'vault'));
    holdExternalServices(worktree);
    // The process runs in the main checkout: the origin of each entry must come from the tool call, not from the process.
    vi.spyOn(process, 'cwd').mockReturnValue(project);

    await writeFromWorktree();

    const entries = queuedEntries();
    expect(entries.map(entry => entry.kind)).toEqual(['wiki', 'note']);
    for (const entry of entries) {
      expect(entry.sinks).toEqual(['obsidian']);
      expect(realpathSync.native(String(entry.cwd))).toBe(realpathSync.native(worktree));
    }
  });

  it('the same writes from the worktree without its switch queue for gbrain as well as Obsidian', async () => {
    mkdirSync(join(root, 'vault', '.obsidian'), { recursive: true });
    vi.stubEnv('OMC_MEMORY_PUBLISH_OBSIDIAN_VAULT', join(root, 'vault'));
    vi.spyOn(process, 'cwd').mockReturnValue(project);

    await writeFromWorktree();

    expect(queuedEntries().map(entry => entry.sinks)).toEqual([['obsidian', 'gbrain'], ['obsidian', 'gbrain']]);
  });
});

describe('the warning about excluded paths that do not exist', () => {
  const warnings = (): string[] => vi.mocked(console.error).mock.calls.map(call => String(call[0])).filter(line => line.startsWith('warning:'));

  it('is one line of drain that names each such path, and no name entry; obsidian does not check the list', async () => {
    const missing = join(root, 'no-such-project');
    vi.stubEnv('OMC_MEMORY_PUBLISH_EXCLUDE', `some-name, work/other, ${missing}, ${root}, ~/no-such-omc-project/`);
    const expected = `warning: OMC_MEMORY_PUBLISH_EXCLUDE names paths that do not exist: ${missing}, ~/no-such-omc-project/`;
    await memoryPublishObsidianCommand({ vault: root, source: 'laptop', project });
    expect(warnings()).toEqual([]);
    await memoryPublishDrainCommand({ project });
    expect(warnings()).toEqual([expected]);
  });

  it('is not printed when every path exists, and never by publishEnabled', async () => {
    vi.stubEnv('OMC_MEMORY_PUBLISH_EXCLUDE', `some-name, ${root}`);
    await memoryPublishDrainCommand({ project });
    vi.stubEnv('OMC_MEMORY_PUBLISH', '1');
    vi.stubEnv('OMC_MEMORY_PUBLISH_EXCLUDE', join(root, 'no-such-project'));
    expect(publishEnabled(project)).toBe(true);
    expect(warnings()).toEqual([]);
  });
});

describe('memory publish obsidian', () => {
  let vault: string;

  beforeEach(() => {
    vault = join(root, 'vault');
    mkdirSync(join(vault, '.obsidian'), { recursive: true });
  });

  it('publishes every wiki page of the project into its project folder, in batches of 100', async () => {
    for (let i = 1; i <= 101; i += 1) {
      const name = String(i).padStart(3, '0');
      ingestKnowledge(project, { title: `Note ${name}`, content: `Body ${name}.`, tags: [], category: 'reference', sources: [] });
    }
    const code = await memoryPublishObsidianCommand({ vault, source: 'laptop', project });
    expect(code).toBe(0);
    const folder = join(vault, 'OMC', 'laptop', projectSegment(project));
    expect(readdirSync(folder).filter(name => name.endsWith('.md'))).toHaveLength(101);
    expect(JSON.parse(String(vi.mocked(console.log).mock.calls[0]?.[0])).created).toHaveLength(101);
  });

  it('refuses more than 100 pages named with --pages, and writes nothing', async () => {
    const names = Array.from({ length: 101 }, (_, index) => `note-${index}.md`).join(',');
    const code = await memoryPublishObsidianCommand({ vault, source: 'laptop', project, pages: names });
    expect(code).toBe(1);
    expect(existsSync(join(vault, 'OMC'))).toBe(false);
  });

  it('publishes the wiki of the git repository from a subdirectory of it', async () => {
    const subdir = join(project, 'packages', 'api');
    mkdirSync(subdir, { recursive: true });
    ingestKnowledge(project, { title: 'Auth', content: 'Token rules.', tags: [], category: 'reference', sources: [] });
    const code = await memoryPublishObsidianCommand({ vault, source: 'laptop', project: subdir });
    expect(code).toBe(0);
    expect(JSON.parse(String(vi.mocked(console.log).mock.calls[0]?.[0])).created).toHaveLength(1);
    const folder = join(vault, 'OMC', 'laptop', projectSegment(project));
    expect(readdirSync(folder).filter(name => name.endsWith('.md'))).toHaveLength(1);
  });

  it('a --project outside git is that directory, not the repository of the process cwd', async () => {
    ingestKnowledge(project, { title: 'Auth', content: 'Token rules.', tags: [], category: 'reference', sources: [] });
    const outside = join(root, 'outside');
    mkdirSync(outside);
    vi.spyOn(process, 'cwd').mockReturnValue(project);
    const code = await memoryPublishObsidianCommand({ vault, source: 'laptop', project: outside });
    expect(code).toBe(1);
    expect(String(vi.mocked(console.error).mock.calls.at(-1)?.[0])).toContain('the project has no wiki pages to publish');
    expect(existsSync(join(vault, 'OMC'))).toBe(false);
  });

  it('skips a page without readable frontmatter when --pages is not given, and still fails on it when it is named', async () => {
    ingestKnowledge(project, { title: 'Auth', content: 'Token rules.', tags: [], category: 'reference', sources: [] });
    writeFileSync(join(getWikiDir(project), 'broken.md'), '# Hand-written page without frontmatter\n');
    const code = await memoryPublishObsidianCommand({ vault, source: 'laptop', project });
    expect(code).toBe(0);
    expect(String(vi.mocked(console.error).mock.calls[0]?.[0])).toContain('skipped broken.md');
    expect(JSON.parse(String(vi.mocked(console.log).mock.calls[0]?.[0])).created).toHaveLength(1);
    const named = await memoryPublishObsidianCommand({ vault, source: 'laptop', project, pages: 'broken.md' });
    expect(named).toBe(1);
    expect(String(vi.mocked(console.error).mock.calls.at(-1)?.[0])).toContain('no readable wiki page broken.md');
  });

  it('refuses a home directory under OMC_MEMORY=1: exit 1 with the reason, and writes no vault folder or state', async () => {
    vi.stubEnv('OMC_MEMORY', '1');
    const code = await memoryPublishObsidianCommand({ vault, source: 'laptop', project: root });
    expect(code).toBe(1);
    expect(String(vi.mocked(console.error).mock.calls[0]?.[0])).toContain('Memory location refused:');
    expect(existsSync(join(vault, 'OMC'))).toBe(false);
    expect(existsSync(join(root, '.omc'))).toBe(false);
  });
});
