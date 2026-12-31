/**
 * The `--project` of the memory bundle commands, run for real against a temporary project: a directory inside a git repository
 * resolves to that repository, and a directory outside git is the project itself, never the repository of the process cwd.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ingestKnowledge } from '../../../hooks/wiki/ingest.js';
import { memoryExportCommand } from '../memory-bundle.js';

let root: string;
let project: string;
let bundle: string;

function exportedConcepts(): number {
  const line = String(vi.mocked(console.log).mock.calls[0]?.[0]);
  return Number(/^exported (\d+) concepts/.exec(line)?.[1]);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-memory-bundle-project-'));
  project = join(root, 'project');
  mkdirSync(project);
  // A git repository gives the project its own state root, as in the other memory tests.
  execFileSync('git', ['init', '-q', project]);
  bundle = join(root, 'bundle.json');
  vi.stubEnv('HOME', root);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe('memory export --project', () => {
  it('exports the wiki of the git repository from a subdirectory of it', async () => {
    const subdir = join(project, 'packages', 'api');
    mkdirSync(subdir, { recursive: true });
    ingestKnowledge(project, { title: 'Auth', content: 'Token rules.', tags: [], category: 'reference', sources: [] });
    const code = await memoryExportCommand({ project: subdir, jsonFile: bundle });
    expect(code).toBe(0);
    expect(exportedConcepts()).toBe(1);
  });

  it('a --project outside git is that directory, not the repository of the process cwd', async () => {
    ingestKnowledge(project, { title: 'Auth', content: 'Token rules.', tags: [], category: 'reference', sources: [] });
    const outside = join(root, 'outside');
    mkdirSync(outside);
    vi.spyOn(process, 'cwd').mockReturnValue(project);
    const code = await memoryExportCommand({ project: outside, jsonFile: bundle });
    expect(code).toBe(0);
    expect(exportedConcepts()).toBe(0);
  });
});
