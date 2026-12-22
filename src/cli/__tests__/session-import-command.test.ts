import { execFileSync } from 'child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveOmcPath } from '../../lib/worktree-paths.js';
import { sessionImportCommand } from '../commands/session-import.js';

const ROLLOUT = [
  { type: 'session_meta', payload: { id: 'rollout-cli', cwd: '/work/app', title: 'CLI import' } },
  { type: 'event_msg', payload: { type: 'user_message', message: 'hello from the rollout' } },
  { type: 'event_msg', payload: { type: 'agent_message', message: 'hi back' } },
]
  .map((record) => JSON.stringify(record))
  .join('\n');

describe('omc session import command', () => {
  let root: string;
  let previousStateDir: string | undefined;
  let logs: string[];
  let errors: string[];

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'omc-session-import-cli-'));
    previousStateDir = process.env.OMC_STATE_DIR;
    process.env.OMC_STATE_DIR = join(root, 'state');
    logs = [];
    errors = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(' '));
    });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
      errors.push(args.map(String).join(' '));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (previousStateDir === undefined) delete process.env.OMC_STATE_DIR;
    else process.env.OMC_STATE_DIR = previousStateDir;
    rmSync(root, { recursive: true, force: true });
  });

  it('exits 2 with a usage message when neither a file nor --discover is given', async () => {
    const code = await sessionImportCommand(undefined, { cwd: root });

    expect(code).toBe(2);
    expect(errors.join('\n')).toContain('Usage: omc session import');
  });

  it('queues an import from a subdirectory into the imports directory of the repository root, where the session start looks', async () => {
    delete process.env.OMC_STATE_DIR;
    const repo = join(root, 'repo');
    mkdirSync(join(repo, 'src'), { recursive: true });
    execFileSync('git', ['init', '-q'], { cwd: repo });
    const source = join(repo, 'src', 'rollout.jsonl');
    writeFileSync(source, `${ROLLOUT}\n`);

    const code = await sessionImportCommand(source, { cwd: join(repo, 'src'), nextSession: true });

    expect(code).toBe(0);
    const documentLine = logs.find((line) => line.startsWith('Document: '));
    const importsDir = dirname(documentLine!.slice('Document: '.length));
    expect(importsDir).toBe(join(realpathSync(repo), '.omc', 'imports'));
    expect(existsSync(join(importsDir, 'pending.json'))).toBe(true);
  });

  it('imports a file into the OMC imports directory under OMC_STATE_DIR and prints the document path', async () => {
    const source = join(root, 'rollout.jsonl');
    writeFileSync(source, `${ROLLOUT}\n`);

    const code = await sessionImportCommand(source, { cwd: root });

    expect(code).toBe(0);
    const documentLine = logs.find((line) => line.startsWith('Document: '));
    expect(documentLine).toBeDefined();
    const documentPath = documentLine!.slice('Document: '.length);
    expect(documentPath.startsWith(process.env.OMC_STATE_DIR!)).toBe(true);
    expect(readFileSync(documentPath, 'utf8')).toContain('hello from the rollout');
  });

  it('prints the result as one JSON object with --json', async () => {
    const source = join(root, 'rollout.jsonl');
    writeFileSync(source, `${ROLLOUT}\n`);

    const code = await sessionImportCommand(source, { cwd: root, json: true });

    expect(code).toBe(0);
    expect(JSON.parse(logs.join('\n'))).toMatchObject({ provider: 'codex', messages: 2, quarantined: 0 });
  });

  it('prints only one JSON object with --json and --next-session, and says the import is queued inside it', async () => {
    const source = join(root, 'rollout.jsonl');
    writeFileSync(source, `${ROLLOUT}\n`);

    const code = await sessionImportCommand(source, { cwd: root, json: true, nextSession: true });

    expect(code).toBe(0);
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0]!)).toMatchObject({ provider: 'codex', queued: true });
  });

  it('lists the Codex rollouts of the current directory with --discover codex, one per line, and imports nothing', async () => {
    const previousCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = join(root, 'codex');
    try {
      const day = join(root, 'codex', 'sessions', '2026', '12', '01');
      mkdirSync(day, { recursive: true });
      writeFileSync(join(day, 'rollout-here.jsonl'), `${JSON.stringify({ type: 'session_meta', payload: { id: 'here', cwd: root } })}\n`);

      const code = await sessionImportCommand(undefined, { cwd: root, discover: 'codex' });

      expect(code).toBe(0);
      expect(logs.join('\n')).toContain('rollout-here.jsonl');
      expect(existsSync(resolveOmcPath('imports', root))).toBe(false);
    } finally {
      if (previousCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousCodexHome;
    }
  });

  it('with --next-session, writes the queue marker that the next session start reads', async () => {
    const source = join(root, 'rollout.jsonl');
    writeFileSync(source, `${ROLLOUT}\n`);

    const code = await sessionImportCommand(source, { cwd: root, nextSession: true });

    expect(code).toBe(0);
    const importsDir = resolveOmcPath('imports', root);
    const marker = JSON.parse(readFileSync(join(importsDir, 'pending.json'), 'utf8')) as { document: string };
    expect(marker.document).toMatch(/^cli-import-[0-9a-f]{8}\.md$/);
    expect(existsSync(join(importsDir, marker.document))).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('with --next-session, replaces a pending.json symlink instead of writing through it', async () => {
    const source = join(root, 'rollout.jsonl');
    writeFileSync(source, `${ROLLOUT}\n`);
    const importsDir = resolveOmcPath('imports', root);
    mkdirSync(importsDir, { recursive: true });
    const victim = join(root, 'victim.txt');
    writeFileSync(victim, 'keep me');
    symlinkSync(victim, join(importsDir, 'pending.json'));

    const code = await sessionImportCommand(source, { cwd: root, nextSession: true });

    expect(code).toBe(0);
    expect(readFileSync(victim, 'utf8')).toBe('keep me');
    expect(lstatSync(join(importsDir, 'pending.json')).isSymbolicLink()).toBe(false);
    const marker = JSON.parse(readFileSync(join(importsDir, 'pending.json'), 'utf8')) as { document: string };
    expect(marker.document).toMatch(/^cli-import-[0-9a-f]{8}\.md$/);
  });

  it('exits 2 when a file and --discover are both given', async () => {
    const code = await sessionImportCommand(join(root, 'rollout.jsonl'), { cwd: root, discover: 'claude' });

    expect(code).toBe(2);
    expect(errors.join('\n')).toContain('Usage: omc session import');
  });

  it('exits 2 for a file of an unsupported format and names the supported ones', async () => {
    const source = join(root, 'other.json');
    writeFileSync(source, '{"hello":"world"}\n');

    const code = await sessionImportCommand(source, { cwd: root });

    expect(code).toBe(2);
    expect(errors.join('\n')).toContain('Supported:');
  });

  it('exits 1 with a one-line message, not a stack trace, when the path is a directory', async () => {
    mkdirSync(join(root, 'a-directory'));

    const code = await sessionImportCommand('a-directory', { cwd: root });

    expect(code).toBe(1);
    expect(errors.join('\n')).toContain('Not a file: a-directory');
  });

  it('exits 1 with a one-line message, not a stack trace, when the imports directory cannot be written', async () => {
    // The state directory is a file, so the imports directory under it cannot be created.
    const blocker = join(root, 'blocker');
    writeFileSync(blocker, 'not a directory');
    process.env.OMC_STATE_DIR = blocker;
    const source = join(root, 'rollout.jsonl');
    writeFileSync(source, `${ROLLOUT}\n`);

    const code = await sessionImportCommand(source, { cwd: root });

    expect(code).toBe(1);
    expect(errors.join('\n')).toMatch(/^Cannot write .*: ENOTDIR$/m);
  });

  it('with --next-session and a pointer that does not fit the startup line, exits 1 and queues nothing, but writes the document', async () => {
    process.env.OMC_STATE_DIR = join(root, 'd'.repeat(200));
    const source = join(root, 'rollout.jsonl');
    writeFileSync(source, `${ROLLOUT}\n`);

    const code = await sessionImportCommand(source, { cwd: root, nextSession: true, json: true });

    const importsDir = resolveOmcPath('imports', root);
    expect(code).toBe(1);
    expect(logs).toEqual([]);
    expect(errors.join('\n')).toContain('would not fit its 300-byte limit');
    expect(existsSync(join(importsDir, 'pending.json'))).toBe(false);
    expect(readdirSync(importsDir).filter((name) => name.endsWith('.md'))).toHaveLength(1);
  });
});
