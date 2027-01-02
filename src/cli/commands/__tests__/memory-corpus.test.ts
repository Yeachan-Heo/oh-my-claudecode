import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { getOmcRoot } from '../../../lib/worktree-paths.js';
import { closeEvents, insertObservation, openEvents } from '../../../../scripts/lib/observation-store.mjs';
import { registerMemoryCorpusCommand } from '../memory-corpus.js';

// The flags that keep a corpus session free of tools, MCP servers and settings. Each call must carry them as one block.
const NO_TOOLS_SESSION = ['--tools', '', '--disable-slash-commands', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--setting-sources', '', '--permission-mode', 'plan', '--output-format', 'json'];

async function omc(...args: string[]): Promise<void> {
  const program = new Command();
  registerMemoryCorpusCommand(program.command('memory'));
  await program.parseAsync(['memory', 'corpus', ...args], { from: 'user' });
}

// The command runs the real way: commander parses the arguments, the corpus functions read and write the store of the worktree
// root, and the model calls go to a fake claude binary (OMC_CLAUDE_CHILD_BIN) that records its arguments.
describe('omc memory corpus (command)', () => {
  let root: string;
  let subdir: string;
  let argvFile: string;
  let log: MockInstance<typeof console.log>;
  let errorLog: MockInstance<typeof console.error>;

  beforeEach(() => {
    root = mkdtempSync(join(homedir(), 'omc-corpus-cmd-'));
    execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'ignore' });
    subdir = join(root, 'src', 'nested');
    mkdirSync(subdir, { recursive: true });
    argvFile = join(root, 'argv.txt');
    vi.stubEnv('OMC_OBSERVATIONS', '1');
    vi.stubEnv('OMC_STATE_DIR', '');
    const db = openEvents(getOmcRoot(root))!;
    try {
      insertObservation(db, 's1', Date.UTC(2026, 11, 21, 9), { type: 'decision', title: 'auth jwt', narrative: 'n', files: 'src/auth.ts', concepts: 'auth' });
      insertObservation(db, 's1', Date.UTC(2026, 11, 22, 10), { type: 'bugfix', title: 'cache crash', narrative: 'n', files: 'src/cache.ts', concepts: 'cache' });
      insertObservation(db, 's1', Date.UTC(2026, 11, 23, 0), { type: 'decision', title: 'auth crash', narrative: 'n', files: 'src/auth.ts', concepts: 'auth' });
    } finally {
      closeEvents(db);
    }
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    process.exitCode = undefined;
    rmSync(root, { recursive: true, force: true });
  });

  // A stand-in for claude: appends each call's arguments (one per line, after a marker line) and answers with a JSON reply.
  function fakeClaude(answer: string): void {
    const bin = join(root, 'fake-claude');
    writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' '--- call' "$@" >> '${argvFile}'\nprintf '%s' '${JSON.stringify({ is_error: false, result: answer })}'\n`);
    chmodSync(bin, 0o755);
    vi.stubEnv('OMC_CLAUDE_CHILD_BIN', bin);
  }

  it('builds from a subdirectory into the store of the worktree root', async () => {
    await omc('build', '--name', 'auth', '--project', subdir);

    expect(log).toHaveBeenCalledWith('corpus auth: 3 observations');
    expect(existsSync(join(getOmcRoot(root), 'corpora', 'auth.json'))).toBe(true);
    expect(existsSync(join(subdir, '.omc'))).toBe(false);
  });

  it('lists from a subdirectory the corpora that were built at the root', async () => {
    await omc('build', '--name', 'auth', '--project', root);
    log.mockClear();

    await omc('list', '--project', subdir);

    expect(log).toHaveBeenCalledWith('auth\t3 observations\tnot primed');
  });

  it('maps the type and limit options onto the filters, newest first', async () => {
    await omc('build', '--name', 'dec', '--types', 'decision', '--limit', '1', '--project', root);

    expect(log).toHaveBeenCalledWith('corpus dec: 1 observations');
    const file = JSON.parse(readFileSync(join(getOmcRoot(root), 'corpora', 'dec.json'), 'utf8'));
    expect(file.observations.map((o: { title: string }) => o.title)).toEqual(['auth crash']);
  });

  it('takes a bare end date to mean the whole day', async () => {
    await omc('build', '--name', 'day', '--date-start', '2026-12-22', '--date-end', '2026-12-22', '--project', root);

    expect(log).toHaveBeenCalledWith('corpus day: 1 observations');
  });

  it('refuses to run without OMC_OBSERVATIONS=1', async () => {
    vi.stubEnv('OMC_OBSERVATIONS', '0');

    await omc('build', '--name', 'auth', '--project', root);

    expect(errorLog).toHaveBeenCalledWith('observation corpora are off: set OMC_OBSERVATIONS=1');
    expect(process.exitCode).toBe(2);
  });

  it('exits 1 with the message when the limit is outside 1 to 500', async () => {
    await omc('build', '--name', 'auth', '--limit', '0', '--project', root);

    expect(errorLog).toHaveBeenCalledWith('limit must be 1..500');
    expect(process.exitCode).toBe(1);
  });

  it('rebuilds with the filters the corpus was built with when no filter option is given', async () => {
    await omc('build', '--name', 'auth', '--query', 'auth', '--project', root);
    fakeClaude('ok');

    await omc('rebuild', 'auth', '--project', root);

    expect(log.mock.calls.flat().join('\n')).toContain('corpus auth: 2 observations, primed');
  });

  it('primes and queries the corpus session with no tools, MCP servers or settings', async () => {
    fakeClaude('answer text');
    await omc('build', '--name', 'auth', '--project', root);

    await omc('prime', 'auth', '--project', root);
    await omc('query', 'auth', 'why', 'jwt?', '--project', root);

    expect(log).toHaveBeenCalledWith('answer text');
    const argv = readFileSync(argvFile, 'utf8');
    expect(argv.split(NO_TOOLS_SESSION.join('\n'))).toHaveLength(3);
    expect(argv).toContain('--session-id');
    expect(argv).toContain('--resume');
  });

  it('exits 1 when the corpus is queried before it is primed', async () => {
    await omc('build', '--name', 'auth', '--project', root);

    await omc('query', 'auth', 'why', '--project', root);

    expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('not primed'));
    expect(process.exitCode).toBe(1);
  });
});

// Under OMC_MEMORY=1 a linked worktree reads the events and keeps the corpora in the memory of its repository, where the observer writes
// the events. They must stay visible from the main worktree and survive the removal of the linked worktree.
describe('omc memory corpus in a linked worktree (OMC_MEMORY=1)', () => {
  let base: string;
  let repo: string;
  let worktree: string;
  let log: MockInstance<typeof console.log>;
  let errorLog: MockInstance<typeof console.error>;

  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, stdio: 'ignore' });

  beforeEach(() => {
    base = realpathSync.native(mkdtempSync(join(homedir(), 'omc-corpus-wt-')));
    repo = join(base, 'repo');
    worktree = join(base, 'worktree');
    mkdirSync(repo);
    git(repo, 'init', '-q');
    git(repo, '-c', 'user.name=omc', '-c', 'user.email=omc@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init');
    git(repo, 'worktree', 'add', '-q', worktree);
    vi.stubEnv('OMC_OBSERVATIONS', '1');
    vi.stubEnv('OMC_MEMORY', '1');
    vi.stubEnv('OMC_STATE_DIR', '');
    const db = openEvents(getOmcRoot(repo))!;
    try {
      insertObservation(db, 's1', Date.UTC(2026, 11, 21, 9), { type: 'decision', title: 'auth jwt', narrative: 'n', files: 'src/auth.ts', concepts: 'auth' });
      insertObservation(db, 's1', Date.UTC(2026, 11, 22, 10), { type: 'bugfix', title: 'cache crash', narrative: 'n', files: 'src/cache.ts', concepts: 'cache' });
      insertObservation(db, 's1', Date.UTC(2026, 11, 23, 0), { type: 'decision', title: 'auth crash', narrative: 'n', files: 'src/auth.ts', concepts: 'auth' });
    } finally {
      closeEvents(db);
    }
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
    errorLog = vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    process.exitCode = undefined;
    rmSync(base, { recursive: true, force: true });
  });

  function fakeClaude(answer: string): void {
    const bin = join(base, 'fake-claude');
    writeFileSync(bin, `#!/bin/sh\nprintf '%s' '${JSON.stringify({ is_error: false, result: answer })}'\n`);
    chmodSync(bin, 0o755);
    vi.stubEnv('OMC_CLAUDE_CHILD_BIN', bin);
  }

  it('builds the events of the repository memory into its corpora, which the main worktree lists and keeps after removal', async () => {
    expect(getOmcRoot(worktree)).not.toBe(join(repo, '.omc'));
    await omc('build', '--name', 'auth', '--project', worktree);

    expect(log).toHaveBeenCalledWith('corpus auth: 3 observations');
    expect(existsSync(join(repo, '.omc', 'corpora', 'auth.json'))).toBe(true);
    expect(existsSync(join(worktree, '.omc', 'corpora'))).toBe(false);

    log.mockClear();
    await omc('list', '--project', repo);
    expect(log).toHaveBeenCalledWith('auth\t3 observations\tnot primed');

    git(repo, 'worktree', 'remove', '--force', worktree);
    expect(existsSync(worktree)).toBe(false);

    fakeClaude('answer after removal');
    await omc('prime', 'auth', '--project', repo);
    await omc('query', 'auth', 'why?', '--project', repo);

    expect(log).toHaveBeenCalledWith('answer after removal');
    expect(errorLog).not.toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });

  it('does not read the events the worktree keeps in its own .omc', async () => {
    const own = openEvents(getOmcRoot(worktree))!;
    try {
      insertObservation(own, 's2', Date.UTC(2026, 11, 24, 0), { type: 'decision', title: 'stale worktree row', narrative: 'n', files: 'src/x.ts', concepts: 'x' });
    } finally {
      closeEvents(own);
    }

    await omc('build', '--name', 'auth', '--project', worktree);

    expect(log).toHaveBeenCalledWith('corpus auth: 3 observations');
  });

  it('builds nothing from a directory whose memory location is refused', async () => {
    vi.stubEnv('HOME', repo);
    vi.stubEnv('USERPROFILE', repo);

    await omc('build', '--name', 'auth', '--project', repo);

    expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('Memory location refused'));
    expect(log).not.toHaveBeenCalled();
    expect(existsSync(join(repo, '.omc', 'corpora'))).toBe(false);
    expect(process.exitCode).toBe(1);
  });
});
