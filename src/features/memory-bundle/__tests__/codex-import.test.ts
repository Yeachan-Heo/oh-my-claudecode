/**
 * Sub-step e: import of a Codex memory folder, preview, sections, condensing through a claude child with a call limit and retry.
 */
import { readFileSync, chmodSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryImportFromCommand } from '../../../cli/commands/memory-bundle.js';
import { readAllPages } from '../../../hooks/wiki/storage.js';
import { getOmcRoot, resolveToWorktreeRoot } from '../../../lib/worktree-paths.js';
import { tempDir, writeText } from './test-helpers.js';

/** A fake `claude`: records its arguments and its DISABLE_OMC variable, then answers with a JSON result. */
function fakeClaude(dir: string): string {
  const path = join(dir, 'fake-claude.sh');
  writeText(path, [
    '#!/bin/sh',
    'echo "ARGS $*" >> "$FAKE_CLAUDE_LOG"',
    'echo "DISABLE_OMC=$DISABLE_OMC" >> "$FAKE_CLAUDE_LOG"',
    'cat > /dev/null',
    'echo \'{"type":"result","subtype":"success","result":"condensed section text"}\'',
    '',
  ].join('\n'));
  chmodSync(path, 0o755);
  return path;
}

function codexDir(): string {
  const dir = tempDir('omc-codex-');
  const sections = Array.from({ length: 20 }, (_, index) => `## Section ${index + 1}\n\nBody of section ${index + 1}.\n`);
  writeText(join(dir, 'MEMORY.md'), `# Memory\n\n${sections.join('\n')}`);
  return dir;
}

// The suite runs only where the fake child is a POSIX shell script.
const describeIfPosix = process.platform === 'win32' ? describe.skip : describe;

describeIfPosix('omc memory import --from codex', () => {
  let project: string;
  let dir: string;
  let fakeDir: string;
  let log: string;
  let logged: string[];
  let errored: string[];

  beforeEach(() => {
    project = tempDir('omc-codex-project-');
    dir = codexDir();
    fakeDir = tempDir('omc-codex-fake-');
    log = join(fakeDir, 'calls.log');
    logged = [];
    errored = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(' ')); });
    vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errored.push(args.map(String).join(' ')); });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const env = () => ({ OMC_CLAUDE_CHILD_BIN: fakeClaude(fakeDir), FAKE_CLAUDE_LOG: log }) as NodeJS.ProcessEnv;
  const callCount = (): number => {
    try {
      return readFileSync(log, 'utf8').split('\n').filter((line) => line.startsWith('ARGS ')).length;
    } catch {
      return 0;
    }
  };

  it('preview lists the 20 sections with token estimates and writes nothing', async () => {
    expect(await memoryImportFromCommand('codex', { project, dir, preview: true })).toBe(0);
    expect(logged.join('\n')).toContain('20 sections');
    expect(logged.join('\n')).toMatch(/tokens/);
    expect(await readAllPages(project)).toHaveLength(0);
  });

  it('stores only the chosen sections verbatim with --sections 1,3', async () => {
    expect(await memoryImportFromCommand('codex', { project, dir, sections: '1,3' })).toBe(0);
    const pages = await readAllPages(project);
    expect(pages).toHaveLength(2);
    expect(pages.map((page) => page.content).join('\n')).toContain('Body of section 3.');
  });

  it('condenses in packs of 8 sections: three calls for 20 sections, with the safe child arguments', async () => {
    expect(await memoryImportFromCommand('codex', { project, dir, condense: true, env: env() })).toBe(0);
    expect(callCount()).toBe(3);
    const lines = readFileSync(log, 'utf8').split('\n');
    const args = lines.filter((line) => line.startsWith('ARGS '));
    for (const line of args) {
      expect(line).toContain('--no-session-persistence');
      expect(line).not.toContain('--bare');
    }
    expect(lines).toContain('DISABLE_OMC=1');
    expect(await readAllPages(project)).toHaveLength(3);
  });

  it('stops at --max-calls 2 with the call limit, and --retry then runs only the third pack', async () => {
    expect(await memoryImportFromCommand('codex', { project, dir, condense: true, maxCalls: 2, env: env() })).toBe(1);
    expect(logged.concat(errored).join('\n')).toContain('stopped: call limit');
    expect(callCount()).toBe(2);
    expect(await readAllPages(project)).toHaveLength(2);

    expect(await memoryImportFromCommand('codex', { project, dir, retry: true, env: env() })).toBe(0);
    expect(callCount()).toBe(3);
    expect(await readAllPages(project)).toHaveLength(3);
  });

  it('keeps two sections with the same heading as two pages', async () => {
    const twins = tempDir('omc-codex-twins-');
    writeText(join(twins, 'MEMORY.md'), '## Notes\n\nFirst notes body.\n\n## Notes\n\nSecond notes body.\n');
    expect(await memoryImportFromCommand('codex', { project, dir: twins })).toBe(0);
    const pages = await readAllPages(project);
    expect(pages).toHaveLength(2);
    const contents = pages.map((page) => page.content).join('\n');
    expect(contents).toContain('First notes body.');
    expect(contents).toContain('Second notes body.');
  });

  it('re-importing the same sections stores nothing and counts all 20 as unchanged', async () => {
    expect(await memoryImportFromCommand('codex', { project, dir })).toBe(0);
    expect(logged.at(-1)).toBe('20 written, 0 unchanged');
    logged.length = 0;
    expect(await memoryImportFromCommand('codex', { project, dir })).toBe(0);
    expect(logged.at(-1)).toBe('0 written, 20 unchanged');
    expect(await readAllPages(project)).toHaveLength(20);
  });

  it('keeps headings that differ only in case or punctuation as three pages', async () => {
    const variants = tempDir('omc-codex-variants-');
    writeText(join(variants, 'MEMORY.md'), '## Notes\n\nFirst body.\n\n## notes\n\nSecond body.\n\n## Notes:\n\nThird body.\n');
    expect(await memoryImportFromCommand('codex', { project, dir: variants })).toBe(0);
    const pages = await readAllPages(project);
    expect(pages).toHaveLength(3);
    const contents = pages.map((page) => page.content).join('\n');
    expect(contents).toContain('First body.');
    expect(contents).toContain('Second body.');
    expect(contents).toContain('Third body.');
  });

  it('removes private blocks from the sections when OMC_PRIVATE_TAGS=1', async () => {
    vi.stubEnv('OMC_PRIVATE_TAGS', '1');
    const secret = tempDir('omc-codex-private-');
    writeText(join(secret, 'MEMORY.md'), '## Plan\n\nVisible plan <private>codex-token-123</private> end.\n');
    expect(await memoryImportFromCommand('codex', { project, dir: secret })).toBe(0);
    const contents = (await readAllPages(project)).map((page) => page.content).join('\n');
    expect(contents).toContain('Visible plan');
    expect(contents).not.toContain('codex-token-123');
  });

  it('dry-run reports the sections it would write and writes nothing', async () => {
    expect(await memoryImportFromCommand('codex', { project, dir, sections: '1,3', dryRun: true })).toBe(0);
    expect(logged.join('\n')).toContain('would write 2');
    expect(await readAllPages(project)).toHaveLength(0);
  });

  it('dry-run of a condensing job calls no model and writes nothing', async () => {
    expect(await memoryImportFromCommand('codex', { project, dir, condense: true, dryRun: true, env: env() })).toBe(0);
    expect(callCount()).toBe(0);
    expect(logged.join('\n')).toContain('would call 3 packs');
    expect(await readAllPages(project)).toHaveLength(0);
  });

  it('refuses a --max-calls that is not a whole number before any call', async () => {
    expect(await memoryImportFromCommand('codex', { project, dir, condense: true, maxCalls: Number('abc'), env: env() })).toBe(1);
    expect(callCount()).toBe(0);
    expect(errored.join('\n')).toContain('--max-calls must be a whole number');
  });

  it('stops before the next pack when the job is cancelled during a call', async () => {
    const jobId = createHash('sha256').update(`${resolve(dir)}\n${Array.from({ length: 20 }, (_, index) => index + 1).join(',')}`).digest('hex').slice(0, 12);
    const memoryState = join(getOmcRoot(resolveToWorktreeRoot(project)), 'state', 'memory-import');
    mkdirSync(memoryState, { recursive: true });
    const cancelling = join(fakeDir, 'cancelling-claude.sh');
    writeText(cancelling, [
      '#!/bin/sh',
      'echo "ARGS $*" >> "$FAKE_CLAUDE_LOG"',
      'cat > /dev/null',
      'printf \'{"job":"%s","status":"cancelled","at":"now"}\\n\' "$FAKE_JOB" >> "$FAKE_JOURNAL"',
      'echo \'{"type":"result","subtype":"success","result":"condensed section text"}\'',
      '',
    ].join('\n'));
    chmodSync(cancelling, 0o755);
    const run = { OMC_CLAUDE_CHILD_BIN: cancelling, FAKE_CLAUDE_LOG: log, FAKE_JOB: jobId, FAKE_JOURNAL: join(memoryState, 'codex-jobs.jsonl') } as NodeJS.ProcessEnv;
    expect(await memoryImportFromCommand('codex', { project, dir, condense: true, env: run })).toBe(0);
    expect(logged.join('\n')).toContain(`job ${jobId} cancelled`);
    expect(callCount()).toBe(1);
  });
});
