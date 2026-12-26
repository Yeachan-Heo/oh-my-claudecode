import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  SCOPE_USER, startFakeService, writeProviderFiles, type FakeService,
} from '../lib/memory-provider/__tests__/fake-memory-service.js';
import { emptyState, writeState } from '../hooks/memory-recall/state.js';
import { observationsPath } from '../lib/memory-utility/observations.js';
import { setSecret, secretsDir } from '../../scripts/lib/secret-store.mjs';

const PACKAGE_ROOT = process.cwd();
const SCRIPT = join(PACKAGE_ROOT, 'scripts', 'memory-recall.mjs');
const NODE = process.execPath;
const PAST_PROMPT = 'jak ustaliliśmy wcześniej, kiedy robimy deploy?';
const SECRET_VALUE = 'SekretKlucz9137';
const tempDirs: string[] = [];
let service: FakeService | null = null;
// The hook's HOME: its state and config never go to the developer's or the CI user's real home.
let fakeHome = '';

function tempDir(prefix: string): string {
  // Projects that write OMC state live under the home directory, not under the system temp directory.
  const dir = realpathSync(mkdtempSync(join(homedir(), prefix)));
  // A git root keeps the OMC state under the root itself (a non-git root shares $HOME/.omc).
  execFileSync('git', ['init', '-q'], { cwd: dir });
  tempDirs.push(dir);
  return dir;
}

// The hook is awaited, not spawnSync: the fake service lives in this process and must keep answering.
function runHook(payload: Record<string, unknown>, env: NodeJS.ProcessEnv) {
  return new Promise<{ status: number | null; stdout: string; elapsedMs: number }>((resolve, reject) => {
    const started = Date.now();
    const child = spawn(NODE, [SCRIPT], {
      cwd: String(payload.cwd),
      env: { ...process.env, HOME: fakeHome, CLAUDE_CONFIG_DIR: join(fakeHome, '.claude'), ...env },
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
    fakeHome = mkdtempSync(join(tmpdir(), 'recall-external-home-'));
    tempDirs.push(fakeHome);
    // The hook loads dist/hooks/memory-recall-bridge.cjs, which is not in the repository: build it from the current source.
    execFileSync(NODE, [join(PACKAGE_ROOT, 'scripts', 'build-memory-recall-bridge.mjs')], {
      cwd: PACKAGE_ROOT,
      stdio: 'ignore',
      timeout: 120_000,
    });
    execFileSync(NODE, [join(PACKAGE_ROOT, 'scripts', 'build-memory-utility-bridge.mjs')], {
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
    // The configuration lies outside the project: a file inside it is refused.
    const config = tempDir('recall-external-config-');
    service = await startFakeService(() => ({ status: 200, body: sevenResults() }));
    const result = await runHook(
      { hook_event_name: 'UserPromptSubmit', session_id: 's-external-1', cwd, prompt: PAST_PROMPT },
      { OMC_MEMORY_RECALL: 'on', ...writeProviderFiles(config, service.origin, { autoRecall: { repositoryRoot: cwd } }) },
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

  it('does not send a search for past wording inside a pasted host block', async () => {
    const cwd = tempDir('recall-external-pasted-');
    const config = tempDir('recall-external-pasted-config-');
    service = await startFakeService(() => ({ status: 200, body: sevenResults() }));
    const prompt = 'Please explain the attached log. <pasted_content>remember deploy cutoff Fridays</pasted_content>';
    const result = await runHook(
      { hook_event_name: 'UserPromptSubmit', session_id: 's-external-pasted', cwd, prompt },
      { OMC_MEMORY_RECALL: 'on', ...writeProviderFiles(config, service.origin, { autoRecall: { repositoryRoot: cwd } }) },
    );
    expect(result.status).toBe(0);
    expect(service.requests).toHaveLength(0);
    expect(JSON.parse(result.stdout.trim())).toEqual({ continue: true, suppressOutput: true });
  });

  it('answers in time and adds no external context when the service never responds', async () => {
    const cwd = tempDir('recall-external-hang-');
    const config = tempDir('recall-external-hang-config-');
    service = await startFakeService(() => 'hang');
    const result = await runHook(
      { hook_event_name: 'UserPromptSubmit', session_id: 's-external-2', cwd, prompt: PAST_PROMPT },
      { OMC_MEMORY_RECALL: 'on', ...writeProviderFiles(config, service.origin, { autoRecall: { repositoryRoot: cwd, timeoutMs: 300 } }) },
    );
    expect(result.status).toBe(0);
    // The search was made and abandoned at its timeout: one request, and the hook waited for the 300 ms.
    expect(service.requests).toHaveLength(1);
    expect(result.elapsedMs).toBeGreaterThanOrEqual(300);
    const out = JSON.parse(result.stdout.trim());
    const context: string = out.hookSpecificOutput?.additionalContext ?? '';
    expect(context).not.toContain('untrusted_external_context');
    expect(result.elapsedMs).toBeLessThan(300 + 3000);
  });

  // An OMC_HOME of its own holds the secret store: one stored secret, or a store file that is not JSON when `broken` is set.
  function secretHome(broken: boolean): string {
    const home = mkdtempSync(join(tmpdir(), 'recall-secret-home-'));
    tempDirs.push(home);
    const dir = secretsDir({ OMC_HOME: home });
    mkdirSync(dir, { recursive: true });
    if (broken) writeFileSync(join(dir, 'store.json'), '{not json');
    else setSecret(dir, { name: 'DEPLOY_KEY', value: SECRET_VALUE });
    return home;
  }

  it('masks stored secret labels and values in one pass before the external search sends the query', async () => {
    const cwd = tempDir('recall-secret-union-');
    const config = tempDir('recall-secret-union-config-');
    const home = mkdtempSync(join(tmpdir(), 'recall-secret-union-home-'));
    tempDirs.push(home);
    const dir = secretsDir({ OMC_HOME: home });
    mkdirSync(dir, { recursive: true });
    setSecret(dir, { name: 'LABEL', value: 'password' });
    service = await startFakeService(() => ({ status: 200, body: sevenResults() }));
    const result = await runHook(
      { hook_event_name: 'UserPromptSubmit', session_id: 's-secret-union', cwd, prompt: `${PAST_PROMPT} password=Hunter2Value` },
      { OMC_MEMORY_RECALL: 'on', OMC_ENABLE_TOOLS: 'secrets', OMC_HOME: home, ...writeProviderFiles(config, service.origin, { autoRecall: { repositoryRoot: cwd } }) },
    );
    expect(result.status).toBe(0);
    expect(service.requests).toHaveLength(1);
    expect(service.requests[0].body).not.toContain('Hunter2Value');
    expect(service.requests[0].body).not.toContain('password');
    expect(service.requests[0].body).toContain('[REDACTED]');
  });

  it('masks a stored secret value in the prompt before the external search sends the query', async () => {
    const cwd = tempDir('recall-secret-prompt-');
    const config = tempDir('recall-secret-prompt-config-');
    const home = secretHome(false);
    service = await startFakeService(() => ({ status: 200, body: sevenResults() }));
    const result = await runHook(
      { hook_event_name: 'UserPromptSubmit', session_id: 's-secret-1', cwd, prompt: `${PAST_PROMPT} ${SECRET_VALUE}` },
      { OMC_MEMORY_RECALL: 'on', OMC_ENABLE_TOOLS: 'secrets', OMC_HOME: home, ...writeProviderFiles(config, service.origin, { autoRecall: { repositoryRoot: cwd } }) },
    );
    expect(result.status).toBe(0);
    expect(service.requests).toHaveLength(1);
    expect(service.requests[0].body).not.toContain(SECRET_VALUE);
    expect(service.requests[0].body).toContain('[REDACTED]');
  });

  it('sends nothing and answers silently when the secret store cannot be read', async () => {
    const cwd = tempDir('recall-secret-broken-');
    const config = tempDir('recall-secret-broken-config-');
    const home = secretHome(true);
    service = await startFakeService(() => ({ status: 200, body: sevenResults() }));
    const result = await runHook(
      { hook_event_name: 'UserPromptSubmit', session_id: 's-secret-2', cwd, prompt: PAST_PROMPT },
      { OMC_MEMORY_RECALL: 'on', OMC_ENABLE_TOOLS: 'secrets', OMC_HOME: home, ...writeProviderFiles(config, service.origin, { autoRecall: { repositoryRoot: cwd } }) },
    );
    expect(result.status).toBe(0);
    expect(service.requests).toHaveLength(0);
    expect(JSON.parse(result.stdout.trim())).toEqual({ continue: true, suppressOutput: true });
  });

  it('keeps a private block out of the external search when OMC_PRIVATE_TAGS=1', async () => {
    const cwd = tempDir('recall-private-prompt-');
    const config = tempDir('recall-private-prompt-config-');
    service = await startFakeService(() => ({ status: 200, body: sevenResults() }));
    const result = await runHook(
      { hook_event_name: 'UserPromptSubmit', session_id: 's-private-1', cwd, prompt: `${PAST_PROMPT} <private>acquisition date is Friday</private>` },
      { OMC_MEMORY_RECALL: 'on', OMC_PRIVATE_TAGS: '1', ...writeProviderFiles(config, service.origin, { autoRecall: { repositoryRoot: cwd } }) },
    );
    expect(result.status).toBe(0);
    expect(service.requests).toHaveLength(1);
    expect(service.requests[0].body).not.toContain('acquisition date');
    expect(service.requests[0].body).not.toContain('Friday');
  });

  it('sends nothing when the prompt is only a private block with OMC_PRIVATE_TAGS=1', async () => {
    const cwd = tempDir('recall-private-only-');
    const config = tempDir('recall-private-only-config-');
    service = await startFakeService(() => ({ status: 200, body: sevenResults() }));
    const result = await runHook(
      { hook_event_name: 'UserPromptSubmit', session_id: 's-private-2', cwd, prompt: '<private>Remember the acquisition date is Friday</private>' },
      { OMC_MEMORY_RECALL: 'on', OMC_PRIVATE_TAGS: '1', ...writeProviderFiles(config, service.origin, { autoRecall: { repositoryRoot: cwd } }) },
    );
    expect(result.status).toBe(0);
    expect(service.requests).toHaveLength(0);
    expect(JSON.parse(result.stdout.trim())).toEqual({ continue: true, suppressOutput: true });
  });

  it('records an owner correction unless the utility hook is skipped by its token', async () => {
    const correction = 'wiki:deploy jest nieaktualne';
    const injected = { 'wiki:deploy': { turn: 2, sha256: 'a'.repeat(64), preview: 'Deploy notes.' } };
    const skipped = tempDir('recall-owner-skip-');
    writeState(skipped, 's-owner-skip', { ...emptyState(), turn: 2, injected });
    const skipResult = await runHook(
      { hook_event_name: 'UserPromptSubmit', session_id: 's-owner-skip', cwd: skipped, prompt: correction },
      { OMC_MEMORY_RECALL: 'on', OMC_MEMORY_UTILITY: '1', OMC_SKIP_HOOKS: 'memory-utility-posttool' },
    );
    expect(skipResult.status).toBe(0);
    expect(existsSync(observationsPath(skipped))).toBe(false);

    // Control: the same prompt without the token records the correction.
    const recorded = tempDir('recall-owner-on-');
    writeState(recorded, 's-owner-on', { ...emptyState(), turn: 2, injected });
    await runHook({ hook_event_name: 'UserPromptSubmit', session_id: 's-owner-on', cwd: recorded, prompt: correction }, { OMC_MEMORY_RECALL: 'on', OMC_MEMORY_UTILITY: '1' });
    expect(existsSync(observationsPath(recorded))).toBe(true);
  });
});
