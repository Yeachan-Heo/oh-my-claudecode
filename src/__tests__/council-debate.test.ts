import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearSecurityConfigCache } from '../lib/security-config.js';
import { startCouncilRun, waitCouncilRun } from '../cli/commands/council.js';

// Fake provider CLI, one file per provider name. It logs each call with its prompt to COUNCIL_STUB_LOG and answers:
// a long answer with a citation, a reference to another advisor and a verdict; a short answer for the provider named in
// COUNCIL_STUB_SHORT_BIN (every prompt) or COUNCIL_STUB_SHORT_ONCE_BIN (every prompt except an elaboration request);
// a veto for a verifier in the ratification phase.
const STUB_SOURCE = [
  '#!/usr/bin/env node',
  "const fs = require('fs');",
  "const path = require('path');",
  'const name = path.basename(process.argv[1]);',
  'const argv = process.argv.slice(2);',
  "if (argv[0] === '--version') { process.stdout.write('stub\\n'); process.exit(0); }",
  'const emit = (ev) => fs.appendFileSync(process.env.COUNCIL_STUB_LOG, JSON.stringify(Object.assign({ bin: name, argv, t: Date.now() }, ev)) + "\\n");',
  "let input = '';",
  "process.stdin.setEncoding('utf8');",
  "process.stdin.on('data', (chunk) => { input += chunk; });",
  "process.stdin.on('end', () => {",
  "  const idx = argv.indexOf('-p');",
  "  const prompt = input || (idx >= 0 ? argv[idx + 1] : argv[argv.length - 1]) || '';",
  "  emit({ ev: 'start', prompt });",
  "  const elaborating = prompt.includes('Elaborate');",
  "  const short = name === process.env.COUNCIL_STUB_SHORT_BIN || (name === process.env.COUNCIL_STUB_SHORT_ONCE_BIN && !elaborating);",
  "  const vetoing = prompt.includes('Phase: ratify') && prompt.includes('Persona: verifier');",
  '  let text = Array(74).fill("argument").join(" ") + " Doradca 2 raises a point [1].\\nVERDICT: APPROVE";',
  "  if (short) text = 'Too short answer here.\\nVERDICT: APPROVE';",
  "  if (vetoing) text = 'Unsupported claim in the chair synthesis.\\nVERDICT: REJECT';",
  "  if (prompt.includes('You are the council chair')) text = 'Chair synthesis from the stub.\\nVERDICT: APPROVE';",
  '  setTimeout(() => {',
  "    emit({ ev: 'end', code: 0 });",
  '    process.stdout.write(text + "\\n");',
  '    process.exit(0);',
  '  }, 100);',
  '});',
  '',
].join('\n');

function readJsonLines(path: string): Array<Record<string, any>> {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, any>);
}

describe('omc council debate mode, quality gate and panel preflight', () => {
  let wd: string;
  let binDir: string;
  let stubLog: string;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    wd = mkdtempSync(join(tmpdir(), 'omc-council-debate-'));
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

  // The debate scenarios use two seats, codex and gemini, as in the plan.
  function debateEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
    return councilEnv({ OMC_COUNCIL_ROSTER: 'codex,gemini', ...extra });
  }

  async function runWith(env: NodeJS.ProcessEnv, flags: Record<string, unknown>, task = 'Should the cache ship?') {
    const start = await startCouncilRun({
      cwd: wd,
      env,
      task,
      contextFiles: [],
      argv: ['council', 'run'],
      flags,
    } as Parameters<typeof startCouncilRun>[0]);
    expect(start.exitCode, start.message).toBe(0);
    const runDir = start.runDir as string;
    await waitCouncilRun({ runDir, timeoutSec: 60, pollMs: 100 });
    const summary = existsSync(join(runDir, 'summary.json'))
      ? (JSON.parse(readFileSync(join(runDir, 'summary.json'), 'utf8')) as Record<string, any>)
      : undefined;
    return { start, summary, runDir };
  }

  it('runs two debate rounds with blinded critique and writes one file per seat and round', async () => {
    const { runDir, summary } = await runWith(debateEnv(), { mode: 'debate', rounds: 2, critique: 'blinded' });
    expect(summary?.status).toBe('complete');
    const rounds = readdirSync(join(runDir, 'rounds')).filter((file) => /^r00[12]_/.test(file));
    expect(rounds).toHaveLength(4);
    const state = JSON.parse(readFileSync(join(runDir, 'state.json'), 'utf8'));
    expect(state.rounds_total).toBe(2);
    expect(state.rounds_completed).toBe(2);
  });

  it('shows the other seat in round 2 under a blinded label and never under its provider name', async () => {
    const { runDir } = await runWith(debateEnv(), { mode: 'debate', rounds: 2, critique: 'blinded' });
    expect(runDir).toBeTruthy();
    const codexRoundTwo = readJsonLines(stubLog).filter(
      (event) => event.bin === 'codex' && event.ev === 'start' && String(event.prompt).includes('Round 2 of 2'),
    );
    expect(codexRoundTwo.length).toBeGreaterThan(0);
    for (const event of codexRoundTwo) {
      expect(event.prompt).toContain('Doradca 2');
      expect(event.prompt).not.toContain('gemini');
    }
  });

  it('excludes a seat whose answer stays under 50 quality points and marks the round incomplete', async () => {
    const { runDir, summary } = await runWith(debateEnv({ COUNCIL_STUB_SHORT_BIN: 'gemini' }), {
      mode: 'debate',
      rounds: 2,
      critique: 'blinded',
    });
    expect(summary?.status).toBe('failed');
    const retries = readdirSync(join(runDir, 'retries'));
    expect(retries).toEqual(['r001_B']);
    const state = JSON.parse(readFileSync(join(runDir, 'state.json'), 'utf8'));
    expect(state.rounds[0].status).toBe('incomplete');
    expect(state.rounds_completed).toBe(0);
  });

  it('keeps a seat whose one elaboration reaches 50 quality points', async () => {
    const { runDir, summary } = await runWith(debateEnv({ COUNCIL_STUB_SHORT_ONCE_BIN: 'gemini' }), {
      mode: 'debate',
      rounds: 1,
      critique: 'cross',
    });
    expect(summary?.status).toBe('complete');
    expect(existsSync(join(runDir, 'retries', 'r001_B', 'response.md'))).toBe(true);
  });

  it('stops before any provider call on a dry run that exceeds --max-calls and exits 0', async () => {
    const start = await startCouncilRun({
      cwd: wd,
      env: councilEnv(),
      task: 'Should the cache ship?',
      contextFiles: [],
      argv: ['council', 'run'],
      flags: { depth: 'standard', members: 3, maxCalls: 2, dryRun: true },
    } as Parameters<typeof startCouncilRun>[0]);
    expect(start.exitCode).toBe(0);
    expect(start.message).toContain('max-calls');
    const preflight = JSON.parse(readFileSync(join(start.runDir as string, 'preflight.json'), 'utf8'));
    expect(preflight.totalCalls).toBe(7);
    expect(preflight.exceeded).toBe(true);
    expect(readJsonLines(stubLog)).toEqual([]);
  });

  it('refuses a real panel run that exceeds --max-calls before any dispatch', async () => {
    const start = await startCouncilRun({
      cwd: wd,
      env: councilEnv(),
      task: 'Should the cache ship?',
      contextFiles: [],
      argv: ['council', 'run'],
      flags: { depth: 'standard', members: 3, maxCalls: 2 },
    } as Parameters<typeof startCouncilRun>[0]);
    expect(start.exitCode).toBe(2);
    expect(start.runDir).toBeUndefined();
    expect(readJsonLines(stubLog)).toEqual([]);
  });

  it('runs a standard panel and counts the ratification of a verifier veto', async () => {
    const { summary, runDir } = await runWith(councilEnv(), {
      depth: 'standard',
      members: 3,
      maxCalls: 20,
      persona: ['verifier'],
      goal: 'review',
    });
    expect(summary?.depth).toBe('standard');
    expect(summary?.vetoes).toHaveLength(1);
    expect(summary?.vetoes[0].persona).toBe('verifier');
    const usage = readJsonLines(join(runDir, 'usage.jsonl'));
    // Three advice, three critique, one chair and one ratification by the verifier.
    expect(usage).toHaveLength(8);
  });

  it('rejects an unknown persona during preflight', async () => {
    const start = await startCouncilRun({
      cwd: wd,
      env: councilEnv(),
      task: 'Should the cache ship?',
      contextFiles: [],
      argv: ['council', 'run'],
      flags: { depth: 'quick', persona: ['astrologer'] },
    } as Parameters<typeof startCouncilRun>[0]);
    expect(start.exitCode).toBe(2);
    expect(start.message).toContain('astrologer');
  });
});
