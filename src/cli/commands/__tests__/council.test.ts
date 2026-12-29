import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { homedir } from 'os';
import { delimiter, join } from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearSecurityConfigCache } from '../../../lib/security-config.js';
import { councilCommand, councilRunStatus, waitCouncilRun } from '../council.js';

// Stub provider CLI for the debate run: one argued paragraph with a citation and a VERDICT line. Newlines come from
// String.fromCharCode so the source holds no escapes.
const STUB_PROVIDER = [
  '#!/usr/bin/env node',
  "const path = require('path');",
  'const name = path.basename(process.argv[1]);',
  "if (process.argv[2] === '--version') { process.stdout.write('stub' + String.fromCharCode(10)); process.exit(0); }",
  "process.stdin.setEncoding('utf8');",
  "process.stdin.on('data', () => {});",
  "process.stdin.on('end', () => {",
  "  const verdict = 'APPROVE';",
  "  const body = Array(74).fill('argument').join(' ') + ' Doradca 2 raises a point [1].';",
  '  const nl = String.fromCharCode(10);',
  "  process.stdout.write(body + nl + 'VERDICT: ' + verdict + nl);",
  '  process.exit(0);',
  '});',
  '',
].join(String.fromCharCode(10));

const ENV_KEYS = ['OMC_STATE_DIR', 'OMC_COUNCIL', 'OMC_COUNCIL_ROSTER', 'PATH'] as const;

// Captures what the command prints. The first line of stdout is the run directory when a run starts.
function captureConsole(): { out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    out.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    err.push(args.map(String).join(' '));
  });
  return { out, err };
}

describe('omc council command: option mapping and the dry-run summary', () => {
  let project: string;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    // The project and its OMC state live under the home directory, as project tests that write OMC state must.
    project = mkdtempSync(join(homedir(), 'omc-council-cli-'));
    for (const key of ENV_KEYS) saved[key] = process.env[key];
    process.env.OMC_STATE_DIR = join(project, 'state');
    process.env.OMC_COUNCIL = '1';
    process.env.OMC_COUNCIL_ROSTER = 'codex,gemini,claude';
    // The command takes the working directory from process.cwd(), so the project stands in for it.
    vi.spyOn(process, 'cwd').mockReturnValue(project);
    clearSecurityConfigCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    clearSecurityConfigCache();
    rmSync(project, { recursive: true, force: true });
  });

  it('maps --dry-run, --max-calls, --persona, --providers, --goal and --depth into request.json and preflight.json', async () => {
    const { out } = captureConsole();
    await councilCommand().parseAsync(
      [
        'run', 'Should the cache ship?',
        '--goal', 'review', '--depth', 'deep', '--members', '5',
        '--persona', 'verifier', '--providers', 'codex,gemini', '--max-calls', '5', '--dry-run',
      ],
      { from: 'user' },
    );
    expect(process.exitCode).toBe(0);
    const runDir = out[0];
    const request = JSON.parse(readFileSync(join(runDir, 'request.json'), 'utf8'));
    expect(request).toMatchObject({
      mode: 'council',
      roster: ['codex', 'gemini', 'codex', 'gemini', 'codex'],
      panel: {
        goal: 'review',
        depth: 'deep',
        quorumMin: 2,
        personas: ['verifier', 'advisor', 'advisor', 'advisor', 'advisor'],
      },
    });
    const preflight = JSON.parse(readFileSync(join(runDir, 'preflight.json'), 'utf8'));
    // Five advice, five critique, five revision, one chair and one ratification by the verifier.
    expect(preflight).toMatchObject({ goal: 'review', depth: 'deep', members: 5, maxCalls: 5, totalCalls: 17, exceeded: true });
    expect(preflight.seats.map((seat: { provider: string }) => seat.provider)).toEqual(['codex', 'gemini', 'codex', 'gemini', 'codex']);
    expect(JSON.parse(readFileSync(join(runDir, 'summary.json'), 'utf8')).status).toBe('dry-run');
  });

  it('refuses the same panel without --dry-run when its planned calls exceed --max-calls, before any run directory', async () => {
    const { out, err } = captureConsole();
    await councilCommand().parseAsync(
      ['run', 'Should the cache ship?', '--depth', 'standard', '--members', '3', '--providers', 'codex,gemini', '--max-calls', '5'],
      { from: 'user' },
    );
    expect(process.exitCode).toBe(2);
    expect(err.join(' ')).toContain('planned provider calls exceed --max-calls 5');
    expect(out).toEqual([]);
  });

  it('writes summary.json with status dry-run, so status reports done and wait returns at once', async () => {
    const { out } = captureConsole();
    await councilCommand().parseAsync(['run', 'Should the cache ship?', '--depth', 'quick', '--dry-run'], { from: 'user' });
    const runDir = out[0];
    expect(councilRunStatus(runDir)).toEqual({ state: 'done', status: 'dry-run' });

    const started = Date.now();
    expect((await waitCouncilRun({ runDir, timeoutSec: 30, pollMs: 100 })).exitCode).toBe(0);
    expect(Date.now() - started).toBeLessThan(5000);

    out.length = 0;
    await councilCommand().parseAsync(['status', '--run-dir', runDir], { from: 'user' });
    expect(JSON.parse(out[0])).toEqual({ state: 'done', status: 'dry-run' });

    out.length = 0;
    await councilCommand().parseAsync(['wait', '--run-dir', runDir, '--timeout', '30'], { from: 'user' });
    expect(process.exitCode).toBe(0);
  });

  it('maps --mode debate, --rounds, --critique and --words into request.json and runs the debate to summary.json', async () => {
    const binDir = join(project, 'bin');
    mkdirSync(binDir, { recursive: true });
    for (const name of ['codex', 'gemini']) {
      const path = join(binDir, name);
      writeFileSync(path, STUB_PROVIDER, 'utf8');
      chmodSync(path, 0o755);
    }
    process.env.PATH = `${binDir}${delimiter}${process.env.PATH ?? ''}`;
    process.env.OMC_COUNCIL_ROSTER = 'codex,gemini';

    const { out } = captureConsole();
    await councilCommand().parseAsync(
      ['run', 'Should the cache ship?', '--mode', 'debate', '--rounds', '3', '--critique', 'blinded', '--words', '150'],
      { from: 'user' },
    );
    expect(process.exitCode).toBe(0);
    const runDir = out[0];
    const request = JSON.parse(readFileSync(join(runDir, 'request.json'), 'utf8'));
    expect(request).toMatchObject({
      mode: 'debate',
      roster: ['codex', 'gemini'],
      debate: { rounds: 3, style: 'quick', critique: 'blinded', words: 150 },
    });
    expect((await waitCouncilRun({ runDir, timeoutSec: 60, pollMs: 100 })).exitCode).toBe(0);
    const summary = JSON.parse(readFileSync(join(runDir, 'summary.json'), 'utf8'));
    expect(summary).toMatchObject({ mode: 'debate', status: 'complete', quorum: { met: true } });
  });
});
