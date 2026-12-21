import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { researchLedgerPath, researchLedgerTool } from '../research-ledger-tools.js';
import { buildAllTools, buildListToolsResponse } from '../../mcp/tool-registry.js';

const readControl = vi.hoisted(() => ({ failWith: undefined as NodeJS.ErrnoException | undefined }));

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return {
    ...actual,
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      if (readControl.failWith) throw readControl.failWith;
      return actual.readFile(...args);
    },
  };
});

type ToolResult = { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

let savedStateDir: string | undefined;
let stateDir: string;

beforeEach(() => {
  savedStateDir = process.env.OMC_STATE_DIR;
  stateDir = mkdtempSync(join(tmpdir(), 'omc-research-ledger-'));
  process.env.OMC_STATE_DIR = stateDir;
});

afterEach(() => {
  if (savedStateDir === undefined) delete process.env.OMC_STATE_DIR;
  else process.env.OMC_STATE_DIR = savedStateDir;
  rmSync(stateDir, { recursive: true, force: true });
});

const call = async (args: Record<string, unknown>): Promise<ToolResult> =>
  (await researchLedgerTool.handler(args)) as ToolResult;
const textOf = (result: ToolResult): string => result.content[0].text;

const claimArgs = (run: string, claim: string): Record<string, unknown> => ({
  op: 'claim',
  researchSessionID: run,
  claim,
  confidence: 'medium',
  unknowns: [],
  evidenceNeeded: ['a source'],
  counterexampleQueries: ['a counterexample'],
  sourceConflictPolicy: 'accept majority',
  dropCondition: 'x',
  verifierChecks: ['check the source'],
});

const evidenceArgs = (run: string, claimId: string, source: string, verdict: string): Record<string, unknown> => ({
  op: 'evidence',
  researchSessionID: run,
  claimId,
  source,
  confidence: 'high',
  verdict,
});

const readLedger = (run: string): { claims: Array<Record<string, unknown>>; evidence: Array<Record<string, unknown>> } =>
  JSON.parse(readFileSync(researchLedgerPath(run), 'utf-8'));

describe('research_ledger claim and evidence', () => {
  it('returns claim ids c1 and c2 in order', async () => {
    expect(textOf(await call(claimArgs('run-1', 'first')))).toBe('claimId: c1');
    expect(textOf(await call(claimArgs('run-1', 'second')))).toBe('claimId: c2');
  });

  it('defaults omitted unknowns to an empty list', async () => {
    const args = claimArgs('run-1', 'first');
    delete args.unknowns;
    expect(textOf(await call(args))).toBe('claimId: c1');
    expect(readLedger('run-1').claims[0].unknowns).toEqual([]);
  });

  it('refuses a claim without counterexampleQueries', async () => {
    const result = await call({ ...claimArgs('run-1', 'first'), counterexampleQueries: [] });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('counterexampleQueries');
    expect(existsSync(researchLedgerPath('run-1'))).toBe(false);
  });

  it.each(['claim', 'confidence', 'evidenceNeeded', 'sourceConflictPolicy', 'dropCondition', 'verifierChecks'])(
    'refuses a claim without %s and leaves the ledger unchanged',
    async (field) => {
      await call(claimArgs('run-1', 'first'));
      const before = readFileSync(researchLedgerPath('run-1'), 'utf-8');
      const args = claimArgs('run-1', 'second');
      delete args[field];
      const result = await call(args);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain(field);
      expect(readFileSync(researchLedgerPath('run-1'), 'utf-8')).toBe(before);
    },
  );

  it.each([
    ['missing claim', (args: Record<string, unknown>) => delete args.claim, 'claim must be a non-empty string'],
    ['blank claim', (args: Record<string, unknown>) => { args.claim = '   '; }, 'claim must be a non-empty string'],
    ['blank unknowns element', (args: Record<string, unknown>) => { args.unknowns = ['ok', ' ']; }, 'unknowns[1] must be a non-empty string'],
    ['blank evidenceNeeded element', (args: Record<string, unknown>) => { args.evidenceNeeded = ['']; }, 'evidenceNeeded[0] must be a non-empty string'],
    ['blank counterexampleQueries element', (args: Record<string, unknown>) => { args.counterexampleQueries = [' ']; }, 'counterexampleQueries[0] must be a non-empty string'],
    ['blank verifierChecks element', (args: Record<string, unknown>) => { args.verifierChecks = ['']; }, 'verifierChecks[0] must be a non-empty string'],
  ])('refuses a claim with %s and leaves the ledger unchanged', async (_, mutate, message) => {
    await call(claimArgs('run-1', 'first'));
    const before = readFileSync(researchLedgerPath('run-1'), 'utf-8');
    const args = claimArgs('run-1', 'second');
    mutate(args);
    const result = await call(args);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(message);
    expect(readFileSync(researchLedgerPath('run-1'), 'utf-8')).toBe(before);
  });

  it('refuses evidence for an unknown claimId', async () => {
    const result = await call(evidenceArgs('run-1', 'c9', 'a', 'support'));
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('unknown claimId c9');
  });

  it.each([
    ['claimId', { ...evidenceArgs('run-1', 'c1', 'source a', 'support'), claimId: undefined }],
    ['confidence', { ...evidenceArgs('run-1', 'c1', 'source a', 'support'), confidence: undefined }],
    ['source', { ...evidenceArgs('run-1', 'c1', 'source a', 'support'), source: ' ' }],
    ['verdict', { ...evidenceArgs('run-1', 'c1', 'source a', 'support'), verdict: undefined }],
  ])('refuses evidence with invalid %s and leaves the ledger unchanged', async (field, args) => {
    await call(claimArgs('run-1', 'first'));
    const before = readFileSync(researchLedgerPath('run-1'), 'utf-8');
    const result = await call(args);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(field);
    expect(readFileSync(researchLedgerPath('run-1'), 'utf-8')).toBe(before);
  });

  it('keeps two parallel evidence calls for the same claim', async () => {
    await call(claimArgs('run-1', 'first'));
    const [a, b] = await Promise.all([
      call(evidenceArgs('run-1', 'c1', 'source a', 'support')),
      call(evidenceArgs('run-1', 'c1', 'source b', 'support')),
    ]);
    expect(a.isError).toBeUndefined();
    expect(b.isError).toBeUndefined();
    const sources = readLedger('run-1').evidence.map((e) => e.source).sort();
    expect(sources).toEqual(['source a', 'source b']);
  });

  it('refuses a ledger that already holds 200 claims', async () => {
    const claims = Array.from({ length: 200 }, (_, i) => ({ id: `c${i + 1}` }));
    mkdirSync(dirname(researchLedgerPath('run-1')), { recursive: true });
    writeFileSync(researchLedgerPath('run-1'), JSON.stringify({ claims, evidence: [] }));
    const result = await call(claimArgs('run-1', 'one too many'));
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('at most 200 claims');
  });

  it('refuses evidence once the ledger holds 2000 entries', async () => {
    await call(claimArgs('run-1', 'first'));
    const evidence = Array.from({ length: 2000 }, (_, i) => ({ claimId: 'c1', source: `s${i}`, verdict: 'support' }));
    writeFileSync(researchLedgerPath('run-1'), JSON.stringify({ claims: [{ id: 'c1' }], evidence }));
    const result = await call(evidenceArgs('run-1', 'c1', 'one too many', 'support'));
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('at most 2000 entries');
  });

  it.each([
    ['claim', { claim: 'x'.repeat(2001) }],
    ['unknowns', { unknowns: Array.from({ length: 21 }, (_, i) => `u${i}`) }],
  ])('refuses a %s over its schema limit and creates no file', async (field, override) => {
    const result = await call({ ...claimArgs('run-1', 'first'), ...override });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(field);
    expect(existsSync(researchLedgerPath('run-1'))).toBe(false);
  });

  it.each([
    ['a JSON object without the claims and evidence arrays', '{}', 'ledger.json has an unexpected shape'],
    ['truncated JSON', '{"claims":', 'JSON'],
  ])('reports %s as a tool error on status', async (_, content, message) => {
    mkdirSync(dirname(researchLedgerPath('run-1')), { recursive: true });
    writeFileSync(researchLedgerPath('run-1'), content);
    const result = await call({ op: 'status', researchSessionID: 'run-1' });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain(message);
  });

  it.each([
    ['missing evidence', JSON.stringify({ claims: [] })],
    ['non-array evidence', JSON.stringify({ claims: [], evidence: {} })],
  ])('reports %s as a tool error on claim and leaves the ledger unchanged', async (_, content) => {
    mkdirSync(dirname(researchLedgerPath('run-1')), { recursive: true });
    writeFileSync(researchLedgerPath('run-1'), content);
    const result = await call(claimArgs('run-1', 'first'));
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('ledger.json has an unexpected shape');
    expect(readFileSync(researchLedgerPath('run-1'), 'utf-8')).toBe(content);
  });

  it('reports a non-ENOENT ledger read failure and leaves the ledger unchanged', async () => {
    await call(claimArgs('run-1', 'first'));
    const before = readFileSync(researchLedgerPath('run-1'), 'utf-8');
    readControl.failWith = Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
    try {
      const result = await call(claimArgs('run-1', 'second'));
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('EIO');
    } finally {
      readControl.failWith = undefined;
    }
    expect(readFileSync(researchLedgerPath('run-1'), 'utf-8')).toBe(before);
  });
});

describe('research_ledger researchSessionID', () => {
  it.each([[undefined], [''], ['../x']])('refuses %s and creates no file', async (run) => {
    const args = claimArgs('run-1', 'first');
    if (run === undefined) delete args.researchSessionID;
    else args.researchSessionID = run;
    const result = await call(args);
    expect(result.isError).toBe(true);
    expect(readdirSync(stateDir)).toEqual([]);
  });

  it('keeps two research runs in two ledger files', async () => {
    await call(claimArgs('run-a', 'A claim'));
    await call(claimArgs('run-b', 'B claim'));
    expect(researchLedgerPath('run-a')).not.toBe(researchLedgerPath('run-b'));
    expect(readLedger('run-a').claims.map((c) => c.claim)).toEqual(['A claim']);
    expect(readLedger('run-b').claims.map((c) => c.claim)).toEqual(['B claim']);
  });

  it('stores the ledger under the research run directory', () => {
    expect(researchLedgerPath('run-1').endsWith(join('research', 'runs', 'run-1', 'ledger.json'))).toBe(true);
  });
});

describe('research_ledger evaluate and status', () => {
  it('returns no claims before the first claim and creates no ledger', async () => {
    const result = await call({ op: 'evaluate', researchSessionID: 'run-1' });
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toBe('no claims in the ledger');
    expect(existsSync(researchLedgerPath('run-1'))).toBe(false);
  });

  it('accepts a claim with two supporting entries and leaves a claim without entries uncertain', async () => {
    await call(claimArgs('run-1', 'supported'));
    await call(claimArgs('run-1', 'unsupported'));
    await call(evidenceArgs('run-1', 'c1', 'source a', 'support'));
    await call(evidenceArgs('run-1', 'c1', 'source b', 'support'));
    const text = textOf(await call({ op: 'evaluate', researchSessionID: 'run-1' }));
    expect(text).toContain('c1 accepted (sources: source a, source b)');
    expect(text).toContain('c2 uncertain: no evidence collected for claim');
  });

  it('evaluates one claim by claimId and refuses an unknown one', async () => {
    await call(claimArgs('run-1', 'only'));
    await call(evidenceArgs('run-1', 'c1', 'source a', 'contradict'));
    const one = textOf(await call({ op: 'evaluate', researchSessionID: 'run-1', claimId: 'c1' }));
    expect(one).toContain('c1 rejected: claim contradicted by counterexample with no supporting evidence: source a');
    const unknown = await call({ op: 'evaluate', researchSessionID: 'run-1', claimId: 'c7' });
    expect(unknown.isError).toBe(true);
  });

  it('stores the verdict with its evaluation time in the ledger file', async () => {
    await call(claimArgs('run-1', 'supported'));
    await call(evidenceArgs('run-1', 'c1', 'source a', 'support'));
    await call(evidenceArgs('run-1', 'c1', 'source b', 'support'));
    await call({ op: 'evaluate', researchSessionID: 'run-1' });
    const evaluation = readLedger('run-1').claims[0].evaluation as { finalVerdict: string; evaluatedAt: string };
    expect(evaluation.finalVerdict).toBe('accepted');
    expect(Number.isNaN(Date.parse(evaluation.evaluatedAt))).toBe(false);
  });

  it('returns zero status before the first claim and creates no ledger', async () => {
    const result = await call({ op: 'status', researchSessionID: 'run-1' });
    expect(result.isError).toBeUndefined();
    expect(textOf(result)).toBe('claims: 0, evidence: 0, accepted: 0, rejected: 0, uncertain: 0');
    expect(existsSync(researchLedgerPath('run-1'))).toBe(false);
  });

  it('counts the claims by verdict in status', async () => {
    await call(claimArgs('run-1', 'supported'));
    await call(claimArgs('run-1', 'unsupported'));
    await call(evidenceArgs('run-1', 'c1', 'source a', 'support'));
    await call(evidenceArgs('run-1', 'c1', 'source b', 'support'));
    expect(textOf(await call({ op: 'status', researchSessionID: 'run-1' }))).toBe(
      'claims: 2, evidence: 2, accepted: 1, rejected: 0, uncertain: 1',
    );
  });

  it('prints a summary and the state path when the verdicts exceed 2 KB', async () => {
    const claims = Array.from({ length: 200 }, (_, i) => ({
      id: `c${i + 1}`,
      claim: `claim number ${i + 1} with a long enough text to fill the output`,
      confidence: 'low',
      unknowns: [],
      evidenceNeeded: ['a'],
      counterexampleQueries: ['b'],
      sourceConflictPolicy: 'accept majority',
      dropCondition: 'x',
      verifierChecks: ['c'],
    }));
    mkdirSync(dirname(researchLedgerPath('run-1')), { recursive: true });
    writeFileSync(researchLedgerPath('run-1'), JSON.stringify({ claims, evidence: [] }));
    const text = textOf(await call({ op: 'evaluate', researchSessionID: 'run-1' }));
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(2048);
    expect(text).toContain('200 claims');
    expect(text).toContain(researchLedgerPath('run-1'));
  });
});

describe('research_ledger registration', () => {
  it('is registered only when the research group is enabled', () => {
    expect(buildAllTools({}).map((t) => t.name)).not.toContain('research_ledger');
    const tool = buildAllTools({ OMC_ENABLE_TOOLS: 'research' }).find((t) => t.name === 'research_ledger');
    expect(tool?.category).toBe('research');
    expect(tool?.annotations).toEqual({ readOnlyHint: false, destructiveHint: false });
  });

  it('keeps its ListTools entry within 1400 bytes', () => {
    const tools = buildAllTools({ OMC_ENABLE_TOOLS: 'research' }).filter((t) => t.name === 'research_ledger');
    const entries = buildListToolsResponse('', tools).tools;
    expect(Buffer.byteLength(JSON.stringify(entries[0]), 'utf8')).toBeLessThanOrEqual(1400);
  });
});
