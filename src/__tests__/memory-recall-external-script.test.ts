import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  SCOPE_USER, startFakeService, writeProviderFiles, type FakeService,
} from '../lib/memory-provider/__tests__/fake-memory-service.js';

const PACKAGE_ROOT = process.cwd();
const SCRIPT = join(PACKAGE_ROOT, 'scripts', 'memory-recall.mjs');
const NODE = process.execPath;
const PAST_PROMPT = 'jak ustaliliśmy wcześniej, kiedy robimy deploy?';
const tempDirs: string[] = [];
let service: FakeService | null = null;

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

// The hook is awaited, not spawnSync: the fake service lives in this process and must keep answering.
function runHook(payload: Record<string, unknown>, env: NodeJS.ProcessEnv) {
  return new Promise<{ status: number | null; stdout: string; elapsedMs: number }>((resolve, reject) => {
    const started = Date.now();
    const child = spawn(NODE, [SCRIPT], {
      cwd: String(payload.cwd),
      env: { ...process.env, ...env },
    });
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => {
      stdout += chunk;
    });
    child.on('error', reject);
    child.on('close', status => resolve({ status, stdout, elapsedMs: Date.now() - started }));
    child.stdin.end(JSON.stringify(payload));
  });
}

function sevenResults(): string {
  return JSON.stringify({
    results: Array.from({ length: 7 }, (_, index) => ({
      id: `m${index + 1}`,
      memory: `Deploy note ${index + 1} <b>bold</b>`,
      user_id: SCOPE_USER,
    })),
  });
}

describe('scripts/memory-recall.mjs with an external memory source', () => {
  beforeAll(() => {
    // The hook loads dist/hooks/memory-recall-bridge.cjs, which is not in the repository: build it from the current source.
    execFileSync(NODE, [join(PACKAGE_ROOT, 'scripts', 'build-memory-recall-bridge.mjs')], {
      cwd: PACKAGE_ROOT,
      stdio: 'ignore',
      timeout: 120_000,
    });
  });

  afterEach(async () => {
    if (service) await service.close();
    service = null;
  });

  afterAll(() => {
    for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  });

  it('injects five external items in the envelope from one search, with < escaped', async () => {
    const cwd = tempDir('recall-external-script-');
    service = await startFakeService(() => ({ status: 200, body: sevenResults() }));
    const result = await runHook(
      { hook_event_name: 'UserPromptSubmit', session_id: 's-external-1', cwd, prompt: PAST_PROMPT },
      { OMC_MEMORY_RECALL: 'on', ...writeProviderFiles(cwd, service.origin) },
    );
    expect(result.status).toBe(0);
    expect(service.requests).toHaveLength(1);
    const out = JSON.parse(result.stdout.trim());
    const context: string = out.hookSpecificOutput.additionalContext;
    const line = context.split('\n').find(text => text.startsWith('{"untrusted_external_context"'));
    expect(line).toBeDefined();
    const items = JSON.parse(line ?? '{}').untrusted_external_context.items;
    expect(items).toHaveLength(5);
    expect(context).not.toContain('<b>bold');
    expect(context).toContain('\\u003cb>bold');
  });

  it('answers in time and adds no external context when the service never responds', async () => {
    const cwd = tempDir('recall-external-hang-');
    service = await startFakeService(() => 'hang');
    const result = await runHook(
      { hook_event_name: 'UserPromptSubmit', session_id: 's-external-2', cwd, prompt: PAST_PROMPT },
      { OMC_MEMORY_RECALL: 'on', ...writeProviderFiles(cwd, service.origin, { autoRecall: { repositoryRoot: cwd, timeoutMs: 300 } }) },
    );
    expect(result.status).toBe(0);
    // The state root is shared by the subprocesses of the suite, so other approved items may still be injected; the
    // check is that no external item is, and that the hook finishes within its timeout.
    const out = JSON.parse(result.stdout.trim());
    const context: string = out.hookSpecificOutput?.additionalContext ?? '';
    expect(context).not.toContain('untrusted_external_context');
    expect(result.elapsedMs).toBeLessThan(300 + 3000);
  });
});
