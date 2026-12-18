/**
 * `omc graph validate` (E24b-06): structural check and seal digest of a draft
 * descriptor. Drives the commander command directly; never spawns the bin.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sealGraphDescriptor } from '../../graph/descriptor.js';
import { loopDescriptor } from '../../graph/__tests__/fixtures.js';
import { graphCommand } from '../graph.js';

const SKILL_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'skills', 'graph', 'SKILL.md');

/** The minimal descriptor example in the graph skill: the first json block under its schema heading. */
function skillExample(): Record<string, unknown> {
  const source = readFileSync(SKILL_PATH, 'utf8');
  const match = /## Descriptor Schema \(minimal\)[\s\S]*?```json\n([\s\S]*?)\n```/.exec(source);
  if (match === null) throw new Error('graph skill has no json example under its schema heading');
  return JSON.parse(match[1]) as Record<string, unknown>;
}

function commandNode(id: string) {
  return {
    id,
    kind: 'command' as const,
    title: `Node ${id}`,
    timeout_ms: 60_000,
    max_attempts: 1,
    effect_policy: { policy: 'side_effect_free' as const },
    command: `echo ${id}`,
  };
}

const duplicateNodeIds = {
  descriptor_version: 1,
  run_id: 'run-validate-dup',
  revision_id: 'rev-validate-dup',
  goal: 'two nodes share one id',
  nodes: [commandNode('n1'), commandNode('n1')],
  edges: [],
  entry_node_ids: ['n1'],
  concurrency_limit: 1,
  terminal_verification_node_id: 'n1',
};

describe('graphCommand validate subcommand', () => {
  const createConsoleLogSpy = () => vi.spyOn(console, 'log').mockImplementation(() => {});
  const createConsoleErrorSpy = () => vi.spyOn(console, 'error').mockImplementation(() => {});
  let workDir: string;
  let previousExitCode: typeof process.exitCode;
  let logSpy: ReturnType<typeof createConsoleLogSpy>;
  let errorSpy: ReturnType<typeof createConsoleErrorSpy>;

  beforeEach(() => {
    workDir = mkdtempSync(join(realpathSync(tmpdir()), 'omc-cli-graph-validate-'));
    previousExitCode = process.exitCode;
    logSpy = createConsoleLogSpy();
    errorSpy = createConsoleErrorSpy();
  });

  afterEach(() => {
    logSpy.mockRestore();
    errorSpy.mockRestore();
    process.exitCode = previousExitCode;
    rmSync(workDir, { recursive: true, force: true });
  });

  function writeDescriptor(name: string, content: unknown): string {
    const path = join(workDir, name);
    writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
    return path;
  }

  async function validate(path: string): Promise<{ code: number; out: string; err: string }> {
    logSpy.mockClear();
    errorSpy.mockClear();
    process.exitCode = undefined;
    await graphCommand().parseAsync(['validate', path], { from: 'user' });
    return {
      code: Number(process.exitCode ?? 0),
      out: logSpy.mock.calls.flat().join('\n'),
      err: errorSpy.mock.calls.flat().join('\n'),
    };
  }

  it('accepts the skill example with exit 0 and the same seal digest on every run', async () => {
    const example = skillExample();
    const path = writeDescriptor('example.json', example);

    const first = await validate(path);
    const second = await validate(path);

    expect(first.code).toBe(0);
    expect(first.err).toBe('');
    expect(first.out).toContain(`descriptor_hash ${sealGraphDescriptor(example).descriptor_hash}`);
    expect(first.out).toContain('node gate (human-approval)');
    expect(second.code).toBe(0);
    expect(second.out).toBe(first.out);
  });

  it('rejects two nodes with one id with exit 2 and names the id', async () => {
    const result = await validate(writeDescriptor('duplicate.json', duplicateNodeIds));

    expect(result.code).toBe(2);
    expect(result.err).toContain('duplicate node ID(s): n1');
  });

  it('warns route_required for conditional and back_edge edges and still exits 0', async () => {
    const result = await validate(writeDescriptor('loop.json', loopDescriptor()));

    expect(result.code).toBe(0);
    expect(result.out).toContain('route_required');
    expect(result.out).toContain('e-work-give-up');
    expect(result.out).toContain('e-work-retry');
  });

  it('exits 2 when the file is not JSON', async () => {
    const result = await validate(writeDescriptor('broken.json', '{ not json'));

    expect(result.code).toBe(2);
    expect(result.err).toContain('invalid graph descriptor');
  });

  it('exits 1 when the descriptor file does not exist', async () => {
    const result = await validate(join(workDir, 'missing.json'));

    expect(result.code).toBe(1);
    expect(result.err).toContain('cannot read descriptor file');
  });
});
