import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { execFileSync } from 'child_process';
import { homedir } from 'os';
import { delimiter, join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearSecurityConfigCache } from '../lib/security-config.js';
import { startCouncilRun, waitCouncilRun } from '../cli/commands/council.js';

// Fake provider CLI, one file per provider name. It logs each call with its prompt to COUNCIL_STUB_LOG and answers:
// a long answer with a citation, a reference to another advisor and a verdict; a short answer for the provider named in
// COUNCIL_STUB_SHORT_BIN (every prompt) or COUNCIL_STUB_SHORT_ONCE_BIN (every prompt except an elaboration request);
// a veto for a verifier in the ratification phase (COUNCIL_STUB_VETO_FORM sets the verdict line of that veto). Round 1
// answers cite a source but name no other seat; later rounds name one. COUNCIL_STUB_FAIL_BIN lists the providers that exit
// with an error at once; COUNCIL_STUB_BLIND_BIN answers with a fabricated code quote outside the ratification and chair.
// COUNCIL_STUB_EXIT_ONE_BIN lists the providers that print their answer and then exit with code 1.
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
  "  if ((process.env.COUNCIL_STUB_FAIL_BIN || '').split(',').includes(name)) process.exit(1);",
  "  const elaborating = prompt.includes('Elaborate');",
  "  const roundOne = prompt.includes('Round 1 of');",
  "  const blinding = name === process.env.COUNCIL_STUB_BLIND_BIN && !prompt.includes('Phase: ratify') && !prompt.includes('You are the council chair');",
  "  const short = name === process.env.COUNCIL_STUB_SHORT_BIN || (name === process.env.COUNCIL_STUB_SHORT_ONCE_BIN && !elaborating);",
  "  const mid = name === process.env.COUNCIL_STUB_MID_BIN;",
  "  const vetoing = prompt.includes('Phase: ratify') && prompt.includes('Persona: verifier');",
  '  let text = Array(74).fill("argument").join(" ") + (roundOne ? " See [1]." : " Doradca 2 raises a point [1].") + "\\nVERDICT: APPROVE";',
  "  if (blinding) text = 'Seat says `function nieistnieje()` exists.\\nVERDICT: APPROVE';",
  "  if (prompt.includes('Phase: critique')) text = 'Critique marker: the cache TTL is unsupported.\\nVERDICT: APPROVE';",
  "  if (short) text = 'Too short answer here.\\nVERDICT: APPROVE';",
  "  if (mid) text = Array(74).fill('argument').join(' ') + ' See [1].\\nVERDICT: APPROVE';",
  "  if (vetoing) text = 'Unsupported claim in the chair synthesis.\\nVERDICT: REJECT';",
  "  if (vetoing && process.env.COUNCIL_STUB_RATIFY_FAIL === '1') process.exit(1);",
  "  if (vetoing && process.env.COUNCIL_STUB_QUOTE_VETO === '1') text = 'Must not write VERDICT: REJECT for a small risk.\\nVERDICT: APPROVE';",
  "  if (vetoing && process.env.COUNCIL_STUB_VETO_FORM) text = process.env.COUNCIL_STUB_VETO_FORM + '\\nUnsupported claim in the chair synthesis.';",
  "  if (prompt.includes('You are the council chair')) text = 'Chair synthesis from the stub.\\nVERDICT: APPROVE';",
  "  const exitOne = (process.env.COUNCIL_STUB_EXIT_ONE_BIN || '').split(',').includes(name);",
  '  setTimeout(() => {',
  "    emit({ ev: 'end', code: exitOne ? 1 : 0 });",
  '    process.stdout.write(text + "\\n");',
  "    process.exit(exitOne ? 1 : 0);",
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
    // The council writes its run state under the project's OMC root, so the test project sits under the home directory.
    wd = mkdtempSync(join(homedir(), 'omc-council-debate-'));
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
      expect(event.prompt).toContain('Doradca 2:\n');
      expect(event.prompt).not.toContain('gemini');
    }
  });

  it('labels the other seat with its provider name in round 2 of a cross debate', async () => {
    const { runDir } = await runWith(debateEnv(), { mode: 'debate', rounds: 2, critique: 'cross' });
    expect(runDir).toBeTruthy();
    const codexRoundTwo = readJsonLines(stubLog).filter(
      (event) => event.bin === 'codex' && event.ev === 'start' && String(event.prompt).includes('Round 2 of 2'),
    );
    expect(codexRoundTwo.length).toBeGreaterThan(0);
    for (const event of codexRoundTwo) expect(event.prompt).toContain('Doradca 2 (gemini):\n');
  });

  it('accepts an answer that scores 50 to 74 and flags it in state.json', async () => {
    const { runDir, summary } = await runWith(debateEnv({ COUNCIL_STUB_MID_BIN: 'gemini' }), {
      mode: 'debate',
      rounds: 2,
      critique: 'cross',
    });
    expect(summary?.status).toBe('complete');
    // Round 2 is the first round with a peer check, so a seat without a reference to another seat scores 50.
    const state = JSON.parse(readFileSync(join(runDir, 'state.json'), 'utf8'));
    expect(state.rounds[1].accepted).toEqual(['A', 'B']);
    expect(state.rounds[1].flagged).toEqual(['B']);
    const flagged = Object.fromEntries(summary?.seats.map((seat: Record<string, any>) => [seat.seat, seat.flagged]));
    expect(flagged).toEqual({ A: false, B: true });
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
    // The elaboration that stays under the gate is still written.
    expect(readFileSync(join(runDir, 'retries', 'r001_B', 'response.md'), 'utf8')).toContain('Too short answer here.');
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
    const elaboration = readJsonLines(stubLog).filter((event) => event.ev === 'start' && String(event.prompt).includes('Elaborate'));
    expect(elaboration).toHaveLength(1);
    // Round 1 has no other answer to refer to, so its elaboration request does not ask for one.
    expect(elaboration[0].prompt).toContain('Elaborate: write at least 50 words, cite a source in [brackets] or with a link.');
    expect(elaboration[0].prompt).not.toContain('refer to another seat');
  });

  it('accepts a round 1 answer in plain prose with a citation, with no elaboration call', async () => {
    const { runDir, summary } = await runWith(debateEnv(), { mode: 'debate', rounds: 1, critique: 'cross' });
    expect(summary?.status).toBe('complete');
    const usage = readJsonLines(join(runDir, 'usage.jsonl'));
    expect(usage.map((entry) => entry.phase)).toEqual(['round-1', 'round-1']);
    expect(existsSync(join(runDir, 'retries'))).toBe(false);
    const prompts = readJsonLines(stubLog).filter((event) => event.ev === 'start').map((event) => String(event.prompt));
    expect(prompts).toHaveLength(2);
    for (const prompt of prompts) {
      expect(prompt).toContain('Quality check, 25 points each: a length of 50 to 1000 words, a citation in [brackets] or a link, a code block. 50 points pass.');
      expect(prompt).toContain('Cite at least one source in [brackets] or with a link.');
    }
  });

  it('refuses a debate roster that repeats a provider before any call, exit 2', async () => {
    const start = await startCouncilRun({
      cwd: wd,
      env: debateEnv({ OMC_COUNCIL_ROSTER: 'codex,codex,gemini' }),
      task: 'Should the cache ship?',
      contextFiles: [],
      argv: ['council', 'run'],
      flags: { mode: 'debate', rounds: 1 },
    } as Parameters<typeof startCouncilRun>[0]);
    expect(start.exitCode).toBe(2);
    expect(start.message).toContain('the roster repeats codex');
    expect(readJsonLines(stubLog)).toEqual([]);
  });

  it('still starts a council run on a roster that repeats a provider', async () => {
    const start = await startCouncilRun({
      cwd: wd,
      env: councilEnv({ OMC_COUNCIL_ROSTER: 'codex,codex,gemini' }),
      task: 'Should the cache ship?',
      contextFiles: [],
      argv: ['council', 'run'],
      flags: {},
    } as Parameters<typeof startCouncilRun>[0]);
    expect(start.exitCode, start.message).toBe(0);
    await waitCouncilRun({ runDir: start.runDir as string, timeoutSec: 60, pollMs: 100 });
  });

  it('counts a seat that exits 1 as failed, even with a complete answer, and does not write that answer', async () => {
    const { runDir, summary } = await runWith(debateEnv({ COUNCIL_STUB_EXIT_ONE_BIN: 'gemini' }), {
      mode: 'debate',
      rounds: 2,
      critique: 'blinded',
    });
    expect(summary?.status).toBe('failed');
    const gemini = summary?.seats.find((seat: Record<string, any>) => seat.provider === 'gemini');
    expect(gemini).toMatchObject({ status: 'failed', answer: null });
    expect(readdirSync(join(runDir, 'rounds')).filter((file) => file.endsWith('_B.md'))).toEqual([]);
    const state = JSON.parse(readFileSync(join(runDir, 'state.json'), 'utf8'));
    expect(state.rounds[0].status).toBe('incomplete');
  });

  it('sends the working-tree diff to every seat in round 1', async () => {
    execFileSync('git', ['init', '-q'], { cwd: wd });
    execFileSync('git', ['add', 'src'], { cwd: wd });
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'base'], { cwd: wd });
    writeFileSync(join(wd, 'src', 'service.ts'), 'export const limit = 5;\n', 'utf8');
    const { summary } = await runWith(debateEnv(), { mode: 'debate', rounds: 1, critique: 'cross' });
    expect(summary?.status).toBe('complete');
    const prompts = readJsonLines(stubLog).filter((event) => event.ev === 'start').map((event) => String(event.prompt));
    expect(prompts).toHaveLength(2);
    for (const prompt of prompts) expect(prompt).toContain('+export const limit = 5;');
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
    // The dry run writes summary.json with status dry-run, so wait returns at once with exit 0.
    expect((await waitCouncilRun({ runDir: start.runDir as string, timeoutSec: 1.5, pollMs: 100 })).exitCode).toBe(0);
    expect(JSON.parse(readFileSync(join(start.runDir as string, 'summary.json'), 'utf8')).status).toBe('dry-run');
    // A worker started by mistake logs its first call within about 100 ms; wait past that before asserting.
    await new Promise((done) => setTimeout(done, 1500));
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
    const preflight = JSON.parse(readFileSync(join(runDir, 'preflight.json'), 'utf8'));
    expect(usage).toHaveLength(preflight.totalCalls);
    expect(summary?.ratified).toEqual([{ seat: 'A', persona: 'verifier', verdict: 'reject', chair: false, blind: false }]);
  });

  it('records a veto role whose ratification call fails as none, with no veto', async () => {
    const { summary } = await runWith(councilEnv({ COUNCIL_STUB_RATIFY_FAIL: '1' }), {
      depth: 'standard',
      members: 3,
      maxCalls: 20,
      persona: ['verifier'],
      goal: 'review',
    });
    expect(summary?.vetoes).toEqual([]);
    expect(summary?.ratified).toEqual([{ seat: 'A', persona: 'verifier', verdict: 'none', chair: false, blind: false }]);
  });

  it('reads the last VERDICT line of a ratification, so a quoted REJECT is not a veto', async () => {
    const { summary } = await runWith(councilEnv({ COUNCIL_STUB_QUOTE_VETO: '1' }), {
      depth: 'standard',
      members: 3,
      maxCalls: 20,
      persona: ['verifier'],
      goal: 'review',
    });
    expect(summary?.vetoes).toEqual([]);
    expect(summary?.ratified).toEqual([{ seat: 'A', persona: 'verifier', verdict: 'approve', chair: false, blind: false }]);
  });

  // PATH holding the given directory first, then a directory with only a link to node. The stub's env shebang finds node
  // there, and no system directory is on the path, so no real provider CLI can answer a probe or a call.
  function pathWith(first: string): string {
    const nodeOnly = join(wd, 'node-only');
    mkdirSync(nodeOnly, { recursive: true });
    if (!existsSync(join(nodeOnly, 'node'))) symlinkSync(process.execPath, join(nodeOnly, 'node'));
    return `${first}${delimiter}${nodeOnly}`;
  }

  function onlyCodexDir(): string {
    const onlyCodex = join(wd, 'only-codex');
    mkdirSync(onlyCodex, { recursive: true });
    writeFileSync(join(onlyCodex, 'codex'), STUB_SOURCE, 'utf8');
    chmodSync(join(onlyCodex, 'codex'), 0o755);
    return onlyCodex;
  }

  function providersRun(env: NodeJS.ProcessEnv, providers: string[]) {
    return startCouncilRun({
      cwd: wd,
      env,
      task: 'Should the cache ship?',
      contextFiles: [],
      argv: ['council', 'run'],
      flags: { depth: 'quick', providers },
    } as Parameters<typeof startCouncilRun>[0]);
  }

  it('refuses --providers that names a CLI which is not installed, before any call, under OMC_COUNCIL_PROVIDER_PROBE=1', async () => {
    const env = councilEnv({ OMC_COUNCIL_PROVIDER_PROBE: '1', PATH: pathWith(onlyCodexDir()) });
    const start = await providersRun(env, ['gemini']);
    expect(start.exitCode).toBe(2);
    expect(start.message).toContain('provider not installed: gemini');
    expect(start.runDir).toBeUndefined();
    expect(readJsonLines(stubLog)).toEqual([]);
  });

  it('does not probe --providers names by default: a missing CLI starts the run as before', async () => {
    const start = await providersRun(councilEnv({ PATH: pathWith(onlyCodexDir()) }), ['gemini']);
    expect(start.exitCode, start.message).toBe(0);
    expect(start.message).not.toContain('provider not installed');
    await waitCouncilRun({ runDir: start.runDir as string, timeoutSec: 60, pollMs: 100 });
  });

  it('names a --providers CLI under OMC_COUNCIL_PROVIDER_PROBE=1 even when no roster CLI is installed', async () => {
    const empty = join(wd, 'empty-bin');
    mkdirSync(empty, { recursive: true });
    const env = councilEnv({ OMC_COUNCIL_PROVIDER_PROBE: '1', PATH: pathWith(empty) });
    delete env.OMC_COUNCIL_ROSTER;
    const start = await providersRun(env, ['gemini']);
    expect(start.exitCode).toBe(2);
    expect(start.message).toContain('provider not installed: gemini');
    expect(start.message).not.toContain('no council provider found');
  });

  it('keeps the roster error by default when no roster CLI is installed, even with --providers', async () => {
    const empty = join(wd, 'empty-bin');
    mkdirSync(empty, { recursive: true });
    const env = councilEnv({ PATH: pathWith(empty) });
    delete env.OMC_COUNCIL_ROSTER;
    const start = await providersRun(env, ['gemini']);
    expect(start.exitCode).toBe(2);
    expect(start.message).toContain('no council provider found');
  });

  it.each([
    ['rounds above 10', { mode: 'debate', rounds: 11 }],
    ['rounds below 1', { mode: 'debate', rounds: 0 }],
    ['an unknown critique', { mode: 'debate', critique: 'x' }],
    ['an unknown debate style', { mode: 'debate', style: 'bogus' }],
    ['an unknown mode', { mode: 'bogus' }],
    ['a panel flag with debate', { mode: 'debate', depth: 'quick' }],
    ['--rounds without --mode debate', { rounds: 5 }],
    ['--style without --mode debate or a panel', { style: 'quick' }],
  ])('refuses %s with exit 2 before any call', async (_name, flags) => {
    const start = await startCouncilRun({
      cwd: wd,
      env: debateEnv(),
      task: 'Should the cache ship?',
      contextFiles: [],
      argv: ['council', 'run'],
      flags,
    } as Parameters<typeof startCouncilRun>[0]);
    expect(start.exitCode).toBe(2);
    expect(start.runDir).toBeUndefined();
    expect(readJsonLines(stubLog)).toEqual([]);
  });

  function chairPrompts(): string[] {
    return readJsonLines(stubLog)
      .filter((event) => event.ev === 'start' && String(event.prompt).includes('You are the council chair'))
      .map((event) => String(event.prompt));
  }

  it('runs a quick panel as advice then chair, with no critique or revision', async () => {
    const { runDir, summary } = await runWith(councilEnv(), { depth: 'quick', members: 3, maxCalls: 20, goal: 'review' });
    expect(summary?.depth).toBe('quick');
    const usage = readJsonLines(join(runDir, 'usage.jsonl'));
    expect(usage.map((entry) => entry.phase)).toEqual(['advice', 'advice', 'advice', 'chair']);
  });

  it('runs a deep panel as advice, critique, revision and chair in that order, and keeps critiques out of the chair', async () => {
    const { runDir } = await runWith(councilEnv(), { depth: 'deep', members: 3, maxCalls: 20, goal: 'review' });
    const usage = readJsonLines(join(runDir, 'usage.jsonl'));
    expect(usage.map((entry) => entry.phase)).toEqual([
      'advice', 'advice', 'advice', 'critique', 'critique', 'critique', 'revision', 'revision', 'revision', 'chair',
    ]);
    expect(chairPrompts()).toHaveLength(1);
    expect(chairPrompts()[0]).not.toContain('Critiques of the answers:');
  });

  it('passes the critiques of a standard panel to the chair, which has no revision phase', async () => {
    await runWith(councilEnv(), { depth: 'standard', members: 3, maxCalls: 20, goal: 'review' });
    const prompts = chairPrompts();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('Critiques of the answers:');
    expect(prompts[0]).toContain('Critique by seat A:\nCritique marker');
    expect(prompts[0]).toContain('Critique by seat C:\nCritique marker');
  });

  it('runs research before advice with --research-first and shows the research notes to every seat', async () => {
    const { runDir } = await runWith(councilEnv(), { depth: 'quick', members: 3, maxCalls: 20, goal: 'review', researchFirst: true });
    const usage = readJsonLines(join(runDir, 'usage.jsonl'));
    expect(usage.map((entry) => entry.phase)).toEqual(['research', 'advice', 'advice', 'advice', 'chair']);
    const preflight = JSON.parse(readFileSync(join(runDir, 'preflight.json'), 'utf8'));
    expect(usage).toHaveLength(preflight.totalCalls);
    const advice = readJsonLines(stubLog).filter((event) => event.ev === 'start' && String(event.prompt).includes('Phase: advice'));
    expect(advice).toHaveLength(3);
    for (const event of advice) expect(event.prompt).toContain('Research notes (check them against the evidence):');
  });

  it('stops a standard panel after advice when quorum is lost: no critique, no chair, the veto role is none', async () => {
    const { summary, runDir } = await runWith(councilEnv({ COUNCIL_STUB_FAIL_BIN: 'gemini,claude' }), {
      depth: 'standard',
      members: 3,
      maxCalls: 20,
      persona: ['verifier'],
      goal: 'review',
    });
    expect(summary?.status).toBe('failed');
    expect(summary?.quorum).toEqual({ met: false, valid: 1, blind_seats: [] });
    expect(summary?.chair.attempts).toBe(0);
    expect(summary?.ratified).toEqual([{ seat: 'A', persona: 'verifier', verdict: 'none', chair: false, blind: false }]);
    const usage = readJsonLines(join(runDir, 'usage.jsonl'));
    expect(usage.map((entry) => entry.phase)).toEqual(['advice', 'advice', 'advice']);
  });

  it('does not veto from the chair seat itself and records it as the chair', async () => {
    const { summary } = await runWith(councilEnv({ COUNCIL_STUB_FAIL_BIN: 'gemini,claude' }), {
      depth: 'quick',
      members: 3,
      maxCalls: 20,
      persona: ['verifier'],
      goal: 'review',
    });
    expect(summary?.chair.seat).toBe('A');
    expect(summary?.vetoes).toEqual([]);
    expect(summary?.ratified).toEqual([{ seat: 'A', persona: 'verifier', verdict: 'reject', chair: true, blind: false }]);
  });

  it('records a REJECT from a blind seat as blind, with no veto', async () => {
    const { summary } = await runWith(councilEnv({ COUNCIL_STUB_BLIND_BIN: 'codex' }), {
      depth: 'standard',
      members: 3,
      maxCalls: 20,
      persona: ['verifier'],
      goal: 'review',
    });
    expect(summary?.vetoes).toEqual([]);
    expect(summary?.ratified).toEqual([{ seat: 'A', persona: 'verifier', verdict: 'reject', chair: false, blind: true }]);
    const seatA = (summary?.seats as Array<Record<string, any>>).find((seat) => seat.seat === 'A');
    expect(seatA).toMatchObject({ status: 'blind', blind: true, persona: 'verifier' });
    // The blind seat's critique is still written in the critique phase, but the chair must not read it.
    const chair = chairPrompts();
    expect(chair).toHaveLength(1);
    expect(chair[0]).toContain('Critique by seat C:\nCritique marker');
    expect(chair[0]).not.toContain('Critique by seat A');
  });

  it('records a veto-role seat that gave no advice as none, with its persona on the seat record', async () => {
    const { summary } = await runWith(councilEnv({ COUNCIL_STUB_FAIL_BIN: 'codex' }), {
      depth: 'standard',
      members: 3,
      maxCalls: 20,
      persona: ['verifier'],
      goal: 'review',
    });
    expect(summary?.quorum.met).toBe(true);
    expect(summary?.vetoes).toEqual([]);
    expect(summary?.ratified).toEqual([{ seat: 'A', persona: 'verifier', verdict: 'none', chair: false, blind: false }]);
    const seatA = (summary?.seats as Array<Record<string, any>>).find((seat) => seat.seat === 'A');
    expect(seatA).toMatchObject({ status: 'failed', persona: 'verifier', blind: false });
  });

  it.each([
    '**VERDICT**: REJECT',
    '## VERDICT: REJECT',
    '- VERDICT: REJECT',
    '- VERDICT: REJECT because the claim is unsupported',
    '**Verdict**: REJECT',
  ])('keeps a veto whose verdict line reads %s', async (form) => {
    const { summary } = await runWith(councilEnv({ COUNCIL_STUB_VETO_FORM: form }), {
      depth: 'standard',
      members: 3,
      maxCalls: 20,
      persona: ['verifier'],
      goal: 'review',
    });
    expect(summary?.vetoes).toEqual([{ seat: 'A', persona: 'verifier', reason: 'Unsupported claim in the chair synthesis.' }]);
    expect(summary?.ratified).toEqual([{ seat: 'A', persona: 'verifier', verdict: 'reject', chair: false, blind: false }]);
  });

  it('keeps the veto when a list remark after the REJECT line reads APPROVE with more words', async () => {
    const form = 'VERDICT: REJECT\n- VERDICT: APPROVE once X is fixed.';
    const { summary } = await runWith(councilEnv({ COUNCIL_STUB_VETO_FORM: form }), {
      depth: 'standard',
      members: 3,
      maxCalls: 20,
      persona: ['verifier'],
      goal: 'review',
    });
    expect(summary?.ratified).toEqual([{ seat: 'A', persona: 'verifier', verdict: 'reject', chair: false, blind: false }]);
    expect(summary?.vetoes).toEqual([{ seat: 'A', persona: 'verifier', reason: 'Unsupported claim in the chair synthesis.' }]);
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
