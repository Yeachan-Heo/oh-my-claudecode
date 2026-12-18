/**
 * Sub-step e: import of a Codex memory folder, preview, sections, condensing through a claude child with a call limit and retry.
 */
import { readFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { memoryImportFromCommand } from '../../../cli/commands/memory-bundle.js';
import { readAllPages } from '../../../hooks/wiki/storage.js';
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
});
