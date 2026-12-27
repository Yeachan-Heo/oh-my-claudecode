import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ingestKnowledge } from '../../../hooks/wiki/ingest.js';
import { memoryPalaceCommand } from '../memory-palace.js';

const TITLE = 'Quarterly billing rules';
const FIXED_DAY = new Date('2026-12-18T12:00:00.000Z');

function captureLogger(): { logger: { log: (m?: unknown) => void; error: (m?: unknown) => void }; out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    logger: {
      log: (message?: unknown) => { out.push(String(message)); },
      error: (message?: unknown) => { err.push(String(message)); },
    },
  };
}

describe('omc memory palace', () => {
  let tempDir: string;
  let savedSwitch: string | undefined;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'palace-command-'));
    // A repository keeps its state under the directory itself; a plain directory shares one state anchor.
    execFileSync('git', ['init', '-q'], { cwd: tempDir });
    savedSwitch = process.env.OMC_MEMORY_PALACE;
    ingestKnowledge(tempDir, { title: TITLE, content: 'Billing runs on the first day.', tags: [], category: 'reference' });
  });

  afterEach(() => {
    if (savedSwitch === undefined) delete process.env.OMC_MEMORY_PALACE;
    else process.env.OMC_MEMORY_PALACE = savedSwitch;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('prints the hint and writes nothing without OMC_MEMORY_PALACE=1', async () => {
    delete process.env.OMC_MEMORY_PALACE;
    const { logger, out, err } = captureLogger();

    const code = await memoryPalaceCommand(tempDir, {}, logger, FIXED_DAY);

    expect(code).toBe(1);
    expect(err).toEqual(['omc memory palace needs OMC_MEMORY_PALACE=1']);
    expect(out).toEqual([]);
    expect(() => statSync(join(tempDir, '.omc', 'memory', 'palace'))).toThrow();
  });

  it('writes the page under .omc/memory/palace and prints only the path and counts', async () => {
    process.env.OMC_MEMORY_PALACE = '1';
    const { logger, out } = captureLogger();

    const code = await memoryPalaceCommand(tempDir, {}, logger, FIXED_DAY);

    expect(code).toBe(0);
    const file = join(tempDir, '.omc', 'memory', 'palace', 'palace-2026-12-18.html');
    expect(out[0]).toBe(`palace: ${file}`);
    expect(out[1]).toBe('pages 1, claims 0, commits 0, conflicts 0');
    const stdout = out.join('\n');
    expect(Buffer.byteLength(stdout)).toBeLessThan(300);
    expect(stdout).not.toContain(TITLE);
    expect(readFileSync(file, 'utf-8')).toContain(TITLE);
  });

  it.skipIf(process.platform === 'win32')('creates the page 0600 and its directory 0700', async () => {
    process.env.OMC_MEMORY_PALACE = '1';
    const { logger } = captureLogger();

    await memoryPalaceCommand(tempDir, {}, logger, FIXED_DAY);

    const dir = join(tempDir, '.omc', 'memory', 'palace');
    expect(statSync(join(dir, 'palace-2026-12-18.html')).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it('writes the people view when the program runs `memory palace --people --out <file>`', async () => {
    process.env.OMC_MEMORY_PALACE = '1';
    vi.stubEnv('OMC_CLI_SKIP_PARSE', '1');
    vi.spyOn(process, 'cwd').mockReturnValue(tempDir);
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const target = join(tempDir, 'people', 'palace.html');
    try {
      execFileSync(
        'git',
        ['-c', 'user.name=Palace Tester', '-c', 'user.email=palace@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-q', '-m', 'Start billing'],
        { cwd: tempDir },
      );
      // commander 12 keeps the options of an earlier parseAsync on the shared program, so each case loads a fresh module.
      vi.resetModules();
      const { buildProgram } = await import('../../index.js');
      await buildProgram().parseAsync(['node', 'omc', 'memory', 'palace', '--people', '--out', target]);
      expect(log).toHaveBeenCalledWith(`palace: ${target}`);
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }
    const html = readFileSync(target, 'utf-8');

    const block = /<script type="application\/json" id="palace-data">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? '';
    const data = JSON.parse(block) as { people: { persons: Array<{ name: string }> } | null; history: { commits: Array<{ author?: string }> } };
    expect(data.history.commits[0].author).toBe('Palace Tester');
    expect(data.people?.persons.map(person => person.name)).toEqual(['Palace Tester']);
  });

  it('reads the repository and writes its .omc page when run from a subdirectory', async () => {
    process.env.OMC_MEMORY_PALACE = '1';
    const sub = join(tempDir, 'src', 'deep');
    mkdirSync(sub, { recursive: true });
    vi.stubEnv('OMC_CLI_SKIP_PARSE', '1');
    vi.spyOn(process, 'cwd').mockReturnValue(sub);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      // commander 12 keeps the options of an earlier parseAsync on the shared program, so each case loads a fresh module.
      vi.resetModules();
      const { buildProgram } = await import('../../index.js');
      await buildProgram().parseAsync(['node', 'omc', 'memory', 'palace']);
    } finally {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    }

    const dir = join(tempDir, '.omc', 'memory', 'palace');
    const files = readdirSync(dir);
    expect(files).toHaveLength(1);
    expect(readFileSync(join(dir, files[0]), 'utf-8')).toContain(TITLE);
    expect(existsSync(join(sub, '.omc'))).toBe(false);
  });

  it('writes to the file named by --out', async () => {
    process.env.OMC_MEMORY_PALACE = '1';
    const { logger, out } = captureLogger();
    const target = join(tempDir, 'reports', 'palace.html');

    const code = await memoryPalaceCommand(tempDir, { out: target }, logger, FIXED_DAY);

    expect(code).toBe(0);
    expect(out[0]).toBe(`palace: ${target}`);
    expect(readFileSync(target, 'utf-8')).toContain(TITLE);
  });
});
