import { spawnSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildProviderEnv, shouldPipePromptViaStdin } from '../../scripts/lib/provider-args.mjs';
import { verifyGrounding } from '../../scripts/lib/council/grounding.mjs';
import { dispatch } from '../../scripts/lib/council/runner.mjs';
import { clearSecurityConfigCache } from '../lib/security-config.js';
import { councilRunStatus, startCouncilRun, waitCouncilRun } from '../cli/commands/council.js';

// Fake provider CLI, one file per provider name. It answers --version, logs start and end events to
// COUNCIL_STUB_LOG, reads the prompt from stdin (or the argument after -p, or the last argument), and answers by seat.
const STUB_SOURCE = [
  '#!/usr/bin/env node',
  "const fs = require('fs');",
  "const path = require('path');",
  'const name = path.basename(process.argv[1]);',
  'const argv = process.argv.slice(2);',
  "if (argv[0] === '--version' && process.env.COUNCIL_STUB_HANG_VERSION === name) { setTimeout(() => process.exit(0), 60000); return; }",
  "if (argv[0] === '--version') { process.stdout.write('stub\\n'); process.exit(0); }",
  'const emit = (ev) => fs.appendFileSync(process.env.COUNCIL_STUB_LOG, JSON.stringify(Object.assign({ bin: name, argv, t: Date.now() }, ev)) + "\\n");',
  "emit({ ev: 'start' });",
  "let input = '';",
  "process.stdin.setEncoding('utf8');",
  "process.stdin.on('data', (chunk) => { input += chunk; });",
  "process.stdin.on('end', () => {",
  "  const idx = argv.indexOf('-p');",
  "  const prompt = input || (idx >= 0 ? argv[idx + 1] : argv[argv.length - 1]) || '';",
  "  emit({ ev: 'prompt', prompt });",
  '  const seat = (/You are seat ([A-Z])/.exec(prompt) || [])[1];',
  '  setTimeout(() => {',
  '    if (seat && seat === process.env.COUNCIL_STUB_FAIL_SEAT) {',
  "      emit({ ev: 'end', code: 1 });",
  "      process.stderr.write('stub failure for seat ' + seat + '\\n');",
  '      process.exit(1);',
  '    }',
  "    if (prompt.includes('You are the council chair') && process.env.COUNCIL_STUB_CHAIR_FAIL === '1') {",
  "      emit({ ev: 'end', code: 1 });",
  "      process.stderr.write('stub chair failure\\n');",
  '      process.exit(1);',
  '    }',
  "    let text = 'Advice from the stub. See `src/service.ts:1` for the entry point.\\nVERDICT: APPROVE';",
  "    if (prompt.includes('You are the council chair')) {",
  "      text = 'Chair synthesis from the stub.\\nVERDICT: COMMENT';",
  '    } else if (seat && seat === process.env.COUNCIL_STUB_BAD_SEAT) {',
  "      text = 'Seat ' + seat + ' says `function nieistnieje()` exists.\\nVERDICT: COMMENT';",
  '    } else if (seat && seat === process.env.COUNCIL_STUB_EMPTY_SEAT) {',
  "      text = '';",
  "      process.stderr.write('stub empty answer for seat ' + seat + '\\n');",
  '    }',
  "    emit({ ev: 'end', code: 0 });",
  '    process.stdout.write((process.env.COUNCIL_STUB_ANSWER && !prompt.includes("You are the council chair") ? process.env.COUNCIL_STUB_ANSWER : text) + "\\n");',
  '    process.exit(0);',
  '  }, 300);',
  '});',
  '',
].join('\n');

function readJsonLines(path: string): Array<Record<string, unknown>> {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

// Largest number of stub processes alive at once, from the start and end events in the log.
function maxConcurrency(events: Array<Record<string, unknown>>): number {
  let running = 0;
  let max = 0;
  for (const event of events) {
    if (event.ev === 'start') running += 1;
    if (event.ev === 'end') running -= 1;
    max = Math.max(max, running);
  }
  return max;
}

describe('provider argument helpers used by omc council', () => {
  it('pipes multi-line and long codex prompts over stdin and keeps short ones in argv', () => {
    expect(shouldPipePromptViaStdin('codex', 'first line\nsecond line')).toBe(true);
    expect(shouldPipePromptViaStdin('codex', 'x'.repeat(501))).toBe(true);
    expect(shouldPipePromptViaStdin('codex', 'short task')).toBe(false);
  });

  it('strips Claude session markers for every provider and Rust variables for codex only', () => {
    const env = { CLAUDECODE: '1', CLAUDE_SESSION_ID: 's', RUST_LOG: 'debug', KEEP: 'yes' };
    expect(buildProviderEnv('claude', env)).toEqual({ RUST_LOG: 'debug', KEEP: 'yes' });
    expect(buildProviderEnv('codex', env)).toEqual({ KEEP: 'yes' });
  });
});

describe('council grounding verifier', () => {
  const sources = [{ name: 'src/a.ts', text: 'export function ok() {\n  return 1;\n}\n', doc: false }];

  it('counts a code quote found in attached evidence as grounded', () => {
    const result = verifyGrounding('See `export function ok() {` in the file.', { sources });
    expect(result.status).toBe('valid-grounded');
    expect(result.quotes.verified).toBe(1);
  });

  it('rejects a fabricated code quote as invalid-ungrounded', () => {
    const result = verifyGrounding('It calls `function nieistnieje()` here.', { sources });
    expect(result.status).toBe('invalid-ungrounded');
    expect(result.quotes.failed).toBe(1);
  });

  it('treats a response with no checkable quote as valid-unverified', () => {
    const result = verifyGrounding('Looks fine. See `src/a.ts:1`.\nVERDICT: COMMENT', { sources });
    expect(result.status).toBe('valid-unverified');
  });

  it('pairs inline spans from the left, so a short span before a quote does not hide it', () => {
    const prose = verifyGrounding('`id` is unset (line 4); pass `db`', { sources });
    expect(prose.status).toBe('valid-unverified');
    expect(prose.quotes.failed).toBe(0);
    const fake = verifyGrounding('`id` and `function fake()` are used', { sources });
    expect(fake.status).toBe('invalid-ungrounded');
    expect(fake.quotes.failed).toBe(1);
  });

  it('rejects a response over 1 MiB as response_oversized', () => {
    const result = verifyGrounding('x'.repeat(1024 * 1024 + 1), { sources });
    expect(result.status).toBe('invalid-ungrounded');
    expect(result.reason).toBe('response_oversized');
  });

  it('marks an APPROVE without a grounded quote blind when grounded approval is required', () => {
    const result = verifyGrounding('no findings. VERDICT: APPROVE', { sources }, { requireGroundedApprove: true });
    expect(result.status).toBe('blind');
  });

  it('does not count a quote found only in documentation as grounding for APPROVE', () => {
    const docs = [{ name: 'docs/notes.md', text: 'export function ok() {\n', doc: true }];
    const result = verifyGrounding(
      'Reads `export function ok() {` today. VERDICT: APPROVE',
      { sources: docs },
      { requireGroundedApprove: true },
    );
    expect(result.status).toBe('blind');
  });

  it('skips quote checks when quote verification is off', () => {
    const result = verifyGrounding('It calls `function nieistnieje()` here.', { sources }, { quoteVerify: false });
    expect(result.status).toBe('valid-unverified');
  });
});

describe('council dispatch limit', () => {
  it.skipIf(process.platform === 'win32')('ends a seat at its limit even when a child it started keeps stdout open', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-council-kill-'));
    try {
      const bin = join(dir, 'codex');
      writeFileSync(bin, '#!/bin/sh\nsleep 60 &\nexit 0\n', 'utf8');
      chmodSync(bin, 0o755);
      const started = Date.now();
      const result = await dispatch({
        provider: 'codex',
        prompt: 'first line\nsecond line',
        cwd: dir,
        env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH ?? ''}` },
        timeoutMs: 300,
      });
      expect(result.ok).toBe(false);
      expect(result.stderr).toContain('killed after 300 ms');
      expect(Date.now() - started).toBeLessThan(15_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('omc council run, wait and status', () => {
  let wd: string;
  let binDir: string;
  let stubLog: string;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    wd = mkdtempSync(join(tmpdir(), 'omc-council-'));
    binDir = join(wd, 'bin');
    stubLog = join(wd, 'stub.jsonl');
    mkdirSync(binDir, { recursive: true });
    for (const name of ['codex', 'gemini', 'claude']) {
      const path = join(binDir, name);
      writeFileSync(path, STUB_SOURCE, 'utf8');
      chmodSync(path, 0o755);
    }
    mkdirSync(join(wd, 'src'), { recursive: true });
    writeFileSync(join(wd, 'src', 'service.ts'), 'export const limit = 3;\n', 'utf8');
    writeFileSync(join(wd, 'src', 'big.ts'), 'export const base = 1;\n', 'utf8');
    savedEnv = { OMC_STATE_DIR: process.env.OMC_STATE_DIR, OMC_SECURITY: process.env.OMC_SECURITY };
    process.env.OMC_STATE_DIR = join(wd, 'state');
    clearSecurityConfigCache();
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    clearSecurityConfigCache();
    rmSync(wd, { recursive: true, force: true });
  });

  function councilEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    return {
      ...process.env,
      PATH: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
      OMC_COUNCIL: '1',
      OMC_COUNCIL_ROSTER: 'codex,gemini,claude',
      COUNCIL_STUB_LOG: stubLog,
      ...extra,
    };
  }

  async function runCouncil(env: NodeJS.ProcessEnv, task = 'review ./src/service.ts') {
    const start = await startCouncilRun({
      cwd: wd,
      env,
      task,
      contextFiles: [join(wd, 'src', 'service.ts')],
      argv: ['council', 'run', task],
    });
    expect(start.exitCode).toBe(0);
    const runDir = start.runDir as string;
    const waited = await waitCouncilRun({ runDir, timeoutSec: 60, pollMs: 100 });
    const summary = existsSync(join(runDir, 'summary.json'))
      ? (JSON.parse(readFileSync(join(runDir, 'summary.json'), 'utf8')) as Record<string, any>)
      : undefined;
    return { start, waited, summary, runDir };
  }

  function promptsOf(): string[] {
    return readJsonLines(stubLog).filter((event) => event.ev === 'prompt').map((event) => String(event.prompt));
  }

  function git(args: string[]): void {
    const result = spawnSync('git', args, { cwd: wd, encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  }

  it('tells every seat and the chair which text code quotes may come from', async () => {
    await runCouncil(councilEnv());
    const prompts = promptsOf();
    expect(prompts.length).toBe(10);
    expect(prompts.every((prompt) => prompt.includes('Quote code only in inline backticks'))).toBe(true);
  });

  it('accepts a code quote that appears only in the task', async () => {
    const { summary } = await runCouncil(
      councilEnv({ COUNCIL_STUB_ANSWER: 'Rename `retry(attempts) {` first.\nVERDICT: COMMENT' }),
      'rename `retry(attempts) {` in ./src/service.ts',
    );
    expect(summary?.quorum.valid).toBe(3);
    expect(summary?.seats[0].grounding.status).toBe('valid-grounded');
  });

  it('shows the working-tree diff to every seat and the chair, cut at the limit with a marker', async () => {
    git(['init', '-q']);
    git(['add', 'src/big.ts']);
    git(['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', 'commit', '-q', '-m', 'base']);
    writeFileSync(join(wd, 'src', 'big.ts'), `export const base = 2; // DIFF_MARKER\n${'y'.repeat(300 * 1024)}\n`, 'utf8');
    await runCouncil(councilEnv());
    const prompts = promptsOf();
    expect(prompts.length).toBe(10);
    expect(prompts.every((prompt) => prompt.includes('DIFF_MARKER') && prompt.includes('[diff truncated: showing the first 262144 of'))).toBe(true);
  });

  it('stays off unless OMC_COUNCIL=1 is set', async () => {
    const env = councilEnv();
    delete env.OMC_COUNCIL;
    const start = await startCouncilRun({ cwd: wd, env, task: 'review it', contextFiles: [], argv: [] });
    expect(start.exitCode).toBe(1);
    expect(start.message).toContain('OMC_COUNCIL');
    expect(start.runDir).toBeUndefined();
  });

  it('drops a provider whose --version hangs from the roster when OMC_COUNCIL_ROSTER is unset', async () => {
    const env = councilEnv({ COUNCIL_STUB_HANG_VERSION: 'gemini' });
    delete env.OMC_COUNCIL_ROSTER;
    const start = await startCouncilRun({ cwd: wd, env, task: 'review it', contextFiles: [], argv: ['council', 'run'] });
    expect(start.exitCode).toBe(0);
    const runDir = start.runDir as string;
    const request = JSON.parse(readFileSync(join(runDir, 'request.json'), 'utf8')) as { roster: string[] };
    expect(request.roster).toEqual(['codex', 'claude']);
    await waitCouncilRun({ runDir, timeoutSec: 60, pollMs: 100 });
  }, 30_000);

  it('marks seat B blind for a fabricated quote and keeps quorum from the two valid seats', async () => {
    const { start, summary } = await runCouncil(councilEnv({ COUNCIL_STUB_BAD_SEAT: 'B' }));
    expect(summary?.run_id).toBe(start.runId);
    expect(summary?.command).toContain('council run');
    expect(summary?.status).toBe('partial');
    expect(summary?.quorum).toEqual({ met: true, valid: 2, blind_seats: ['B'] });
    const seatB = (summary?.seats as Array<Record<string, any>>).find((seat) => seat.seat === 'B');
    expect(seatB?.grounding.status).toBe('invalid-ungrounded');
    expect(seatB?.status).toBe('blind');
  });

  it('keeps the round when one provider fails and writes its stderr diagnostics', async () => {
    const { summary, runDir } = await runCouncil(councilEnv({ COUNCIL_STUB_FAIL_SEAT: 'C' }));
    expect(summary?.failed).toEqual(['C']);
    expect(summary?.quorum.valid).toBe(2);
    const stderrLog = readFileSync(join(runDir, 'stderr', 'C.log'), 'utf8');
    expect(stderrLog.trim().length).toBeGreaterThan(0);
  });

  it('keeps the round when one provider exits 0 with an empty answer', async () => {
    const { summary, runDir } = await runCouncil(councilEnv({ COUNCIL_STUB_EMPTY_SEAT: 'C' }));
    expect(summary?.status).toBe('partial');
    expect(summary?.failed).toEqual(['C']);
    expect(summary?.quorum).toEqual({ met: true, valid: 2, blind_seats: [] });
    expect(existsSync(join(runDir, 'chair.txt'))).toBe(true);
    expect(readFileSync(join(runDir, 'stderr', 'C.log'), 'utf8')).toContain('stub empty answer for seat C');
    const seatC = readJsonLines(join(runDir, 'usage.jsonl')).find((line) => line.seat === 'C' && line.phase === 'advice');
    expect(seatC?.ok).toBe(false);
  });

  it('reports partial, not complete, when every chair attempt fails', async () => {
    const { summary, runDir } = await runCouncil(councilEnv({ COUNCIL_STUB_CHAIR_FAIL: '1' }));
    expect(summary?.quorum).toEqual({ met: true, valid: 3, blind_seats: [] });
    expect(summary?.chair).toMatchObject({ seat: null, status: 'failed', attempts: 2 });
    expect(summary?.status).toBe('partial');
    expect(existsSync(join(runDir, 'chair.txt'))).toBe(false);
  });

  it('runs one call at a time for a single provider when its limit is 1', async () => {
    await runCouncil(councilEnv({ OMC_COUNCIL_ROSTER: 'codex,codex,codex', OMC_COUNCIL_PROVIDER_MAX_PARALLEL: '1' }));
    expect(maxConcurrency(readJsonLines(stubLog))).toBe(1);
  });

  it('runs two different providers at once under the default global limit of 2', async () => {
    await runCouncil(councilEnv());
    expect(maxConcurrency(readJsonLines(stubLog))).toBe(2);
  });

  it('dispatches codex read-only, never with the sandbox bypass flag', async () => {
    await runCouncil(councilEnv());
    const codexStarts = readJsonLines(stubLog).filter((event) => event.bin === 'codex' && event.ev === 'start');
    expect(codexStarts.length).toBeGreaterThan(0);
    for (const event of codexStarts) {
      const argv = event.argv as string[];
      expect(argv).toContain('read-only');
      expect(argv).not.toContain('--dangerously-bypass-approvals-and-sandbox');
    }
  });

  it('dispatches gemini and claude read-only too', async () => {
    await runCouncil(councilEnv());
    const starts = readJsonLines(stubLog).filter((event) => event.ev === 'start');
    const gemini = starts.filter((event) => event.bin === 'gemini');
    const claude = starts.filter((event) => event.bin === 'claude');
    expect(gemini.length).toBeGreaterThan(0);
    expect(claude.length).toBeGreaterThan(0);
    for (const event of gemini) {
      const argv = event.argv as string[];
      expect(argv).toEqual(expect.arrayContaining(['--approval-mode', 'plan']));
      expect(argv).not.toContain('--yolo');
    }
    for (const event of claude) {
      expect(event.argv as string[]).toEqual(expect.arrayContaining(['--permission-mode', 'plan']));
    }
  });

  it('records one usage line per dispatch across advice, critique, revision and chair', async () => {
    const { runDir } = await runCouncil(councilEnv());
    const usage = readJsonLines(join(runDir, 'usage.jsonl'));
    // Three seats: 3 advice + 3 critique + 3 revision + 1 chair.
    expect(usage).toHaveLength(10);
    expect(usage.map((line) => line.phase)).toContain('chair');
  });

  it('records the chair synthesis in summary.json and in the run directory', async () => {
    const { runDir, summary } = await runCouncil(councilEnv());
    expect(summary?.chair.seat).toBe('A');
    expect(summary?.chair.status).toBe('valid-unverified');
    expect(readFileSync(join(runDir, 'chair.txt'), 'utf8')).toContain('Chair synthesis');
  });

  it('warns about an artifact path without a context file and still starts', async () => {
    const start = await startCouncilRun({
      cwd: wd,
      env: councilEnv(),
      task: 'review ./src/service.ts',
      contextFiles: [],
      argv: [],
    });
    expect(start.exitCode).toBe(0);
    expect(start.message).toMatch(/--context-file/);
    await waitCouncilRun({ runDir: start.runDir as string, timeoutSec: 60, pollMs: 100 });
  });

  it('refuses an artifact path without a context file when OMC_COUNCIL_REQUIRE_CONTEXT=1', async () => {
    const start = await startCouncilRun({
      cwd: wd,
      env: councilEnv({ OMC_COUNCIL_REQUIRE_CONTEXT: '1' }),
      task: 'review ./src/service.ts',
      contextFiles: [],
      argv: [],
    });
    expect(start.exitCode).toBe(2);
    expect(start.runDir).toBeUndefined();
  });

  it('returns exit code 2 when wait times out on a run without a summary', async () => {
    const runDir = join(wd, 'running-round');
    mkdirSync(runDir, { recursive: true });
    const waited = await waitCouncilRun({ runDir, timeoutSec: 2, pollMs: 200 });
    expect(waited.exitCode).toBe(2);
    expect((await councilRunStatus(runDir)).state).toBe('running');
  });

  it('reports a finished run through status', async () => {
    const { runDir, summary } = await runCouncil(councilEnv());
    expect(await councilRunStatus(runDir)).toEqual({ state: 'done', status: summary?.status });
  });

  it('refuses external seats when disableExternalLLM is set', async () => {
    process.env.OMC_SECURITY = 'strict';
    clearSecurityConfigCache();
    const start = await startCouncilRun({
      cwd: wd,
      env: councilEnv({ OMC_COUNCIL_ROSTER: 'codex' }),
      task: 'review it',
      contextFiles: [],
      argv: [],
    });
    expect(start.exitCode).toBe(1);
    expect(start.message).toContain('disableExternalLLM');
  });
});
