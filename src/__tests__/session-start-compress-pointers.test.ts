/**
 * Pointers to the outputs that a compaction removed from the context. With OMC_COMPRESS_POINTERS=1 and OMC_OUTPUT_INDEX=1 a SessionStart after a
 * compaction (source 'compact') adds one block that names the newest outputs of the session kept in the output index, each
 * with the output_fetch call that reads it back. The block is at most 800 bytes. Other sources, and the switch off, add nothing.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { indexOriginal } from '../../scripts/lib/tool-output-compress.mjs';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const SESSION_START = join(__dirname, '..', '..', 'scripts', 'session-start.mjs');
const LIB = pathToFileURL(join(__dirname, '..', '..', 'scripts', 'lib', 'compress-pointers.mjs')).href;
const HEADER = '[OMC: outputs saved before the compaction';
const BLOCK_MAX_BYTES = 800;
const SESSION = 's1';
const OUTPUTS = 12;

let root: string;
let project: string;
let home: string;
let stateRoot: string;
let shas: string[];

// Indexes `count` outputs of SESSION into `dir`, oldest first, and returns their sha12 values. Each text is distinct, so each
// output has its own sha12. The tool of the i-th output comes from `toolOf`.
function seed(dir: string, count: number, toolOf: (i: number) => string): string[] {
  const made: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const text = `output ${dir.length} ${i}\n${'line of output\n'.repeat(400)}end ${i}\n`;
    const sha = indexOriginal(dir, { session: SESSION, agent: null, toolName: toolOf(i), text });
    if (typeof sha !== 'string') throw new Error('the output index is unavailable in this environment');
    made.push(sha);
  }
  return made;
}

function sessionStart(source: string, env: Record<string, string> = {}): string {
  const base: Record<string, string> = { ...(process.env as Record<string, string>), HOME: home, USERPROFILE: home };
  for (const key of ['OMC_COMPRESS_POINTERS', 'OMC_OUTPUT_INDEX', 'OMC_STATE_DIR', 'CLAUDE_PLUGIN_ROOT', 'OMC_JEV']) delete base[key];
  return execFileSync(process.execPath, [SESSION_START], {
    input: JSON.stringify({ session_id: SESSION, source, cwd: project }),
    encoding: 'utf-8',
    env: { ...base, OMC_OUTPUT_INDEX: '1', ...env },
    timeout: 15000,
  });
}

// The pointer block inside the hook output, or '' when the output has none.
function blockOf(stdout: string): string {
  if (stdout.trim() === '') return '';
  const context: string = JSON.parse(stdout)?.hookSpecificOutput?.additionalContext ?? '';
  const start = context.indexOf(HEADER);
  if (start < 0) return '';
  const end = context.indexOf('</session-restore>', start);
  return context.slice(start, end < 0 ? undefined : end).trim();
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-compress-pointers-'));
  project = join(root, 'project');
  home = join(root, 'home');
  mkdirSync(join(project, '.git'), { recursive: true });
  mkdirSync(home, { recursive: true });
  execFileSync('git', ['init', '--quiet'], { cwd: project, stdio: 'ignore' });
  stateRoot = join(project, '.omc');
  shas = seed(stateRoot, OUTPUTS, (i) => (i % 2 === 0 ? 'Bash' : 'Grep'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('SessionStart after a compaction with OMC_COMPRESS_POINTERS=1 and the output index', () => {
  it('names the 8 newest saved outputs with output_fetch, in at most 800 bytes', () => {
    const block = blockOf(sessionStart('compact', { OMC_COMPRESS_POINTERS: '1' }));

    expect(block).toContain(HEADER);
    expect(block.match(/output_fetch \{sha: /g)).toHaveLength(8);
    for (const sha of shas.slice(OUTPUTS - 8)) expect(block).toContain(`output_fetch {sha: ${sha}}`);
    for (const sha of shas.slice(0, OUTPUTS - 8)) expect(block).not.toContain(sha);
    expect(Buffer.byteLength(block, 'utf8')).toBeLessThanOrEqual(BLOCK_MAX_BYTES);
  });

  it('names the tool of each output', () => {
    const block = blockOf(sessionStart('compact', { OMC_COMPRESS_POINTERS: '1' }));

    expect(block).toContain('- Grep, ');
    expect(block).toContain('- Bash, ');
  });

  it('leaves the outputs of a subagent out of the block, though it is the newest', () => {
    const subagent = indexOriginal(stateRoot, {
      session: SESSION,
      agent: 'worker-1',
      toolName: 'Bash',
      text: `subagent output\n${'line of subagent output\n'.repeat(400)}`,
    });
    if (typeof subagent !== 'string') throw new Error('the output index is unavailable in this environment');
    const block = blockOf(sessionStart('compact', { OMC_COMPRESS_POINTERS: '1' }));

    expect(block).not.toContain(subagent);
    expect(block.match(/output_fetch \{sha: /g)).toHaveLength(8);
    for (const sha of shas.slice(OUTPUTS - 8)) expect(block).toContain(`output_fetch {sha: ${sha}}`);
  });

  it('adds no block after a startup, though a compaction adds one', () => {
    expect(blockOf(sessionStart('compact', { OMC_COMPRESS_POINTERS: '1' }))).toContain(HEADER);
    expect(blockOf(sessionStart('startup', { OMC_COMPRESS_POINTERS: '1' }))).toBe('');
  });

  it('adds no block without the switch, though a compaction with it adds one', () => {
    expect(blockOf(sessionStart('compact', { OMC_COMPRESS_POINTERS: '1' }))).toContain(HEADER);
    expect(blockOf(sessionStart('compact'))).toBe('');
  });

  it('adds no block without the output index, though the switch is on', () => {
    expect(blockOf(sessionStart('compact', { OMC_COMPRESS_POINTERS: '1' }))).toContain(HEADER);
    expect(blockOf(sessionStart('compact', { OMC_COMPRESS_POINTERS: '1', OMC_OUTPUT_INDEX: '0' }))).toBe('');
  });
});

describe('compressPointerBlock', () => {
  it('returns null when the output index does not exist', async () => {
    const { compressPointerBlock } = await import(LIB);

    expect(compressPointerBlock(join(root, 'no-index'), SESSION)).toBeNull();
  });

  it('returns null for a session without outputs', async () => {
    const { compressPointerBlock } = await import(LIB);

    expect(compressPointerBlock(stateRoot, 'other-session')).toBeNull();
  });

  it('drops the oldest entries first when the block would exceed 800 bytes', async () => {
    const { compressPointerBlock } = await import(LIB);
    const longRoot = join(root, 'long', '.omc');
    const longTool = 'T'.repeat(120);
    const made = seed(longRoot, 8, () => longTool);
    const block: string = compressPointerBlock(longRoot, SESSION);

    expect(Buffer.byteLength(block, 'utf8')).toBeLessThanOrEqual(BLOCK_MAX_BYTES);
    expect(block.match(/output_fetch \{sha: /g)!.length).toBeLessThan(8);
    expect(block).toContain(`output_fetch {sha: ${made[7]}}`);
    expect(block).not.toContain(made[0]);
  });
});
