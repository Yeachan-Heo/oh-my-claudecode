import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildJudgePrompt,
  MAX_PROMPT_BYTES,
  parseJudgeResponse,
  runJudgePair,
  scanForSecrets,
} from '../judges.js';
import { beginPair, initRun, loadRunRubric, runStatus } from '../ledger.js';

// Returns the RefineError code thrown by fn, or undefined when fn does not throw.
function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (error) {
    return (error as { code?: string }).code ?? 'other';
  }
  return undefined;
}

let root: string;
let candidate: string;
let runDir: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'refine-judges-'));
  candidate = join(root, 'candidate.md');
  writeFileSync(candidate, 'A short plan that names its acceptance test.\n');
  runDir = initRun({ runsRoot: join(root, '.omc', 'refine'), target: candidate, profile: 'plan' }).dir;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function validReply(score: number): string {
  const criteria = loadRunRubric(runDir).criteria.map((criterion) => ({
    id: criterion.name,
    score,
    evidence: 'quoted line',
    reason: 'matches the anchor',
  }));
  return JSON.stringify({ criteria, blockers: [] });
}

describe('blind judge prompt', () => {
  it('carries the rubric hash and no goal, previous result or author', () => {
    const prompt = buildJudgePrompt({
      candidateText: 'candidate body',
      rubric: loadRunRubric(runDir),
      rubricSha256: 'f'.repeat(64),
    });
    expect(prompt).toContain('f'.repeat(64));
    expect(prompt).not.toContain('aggregateTarget');
    expect(prompt).not.toContain('95');
    expect(prompt.toLowerCase()).not.toContain('previous');
    expect(prompt.toLowerCase()).not.toContain('author');
  });
});

describe('secret patterns', () => {
  const body = 'a'.repeat(24);
  it.each([
    ['after =', `token=sk-${body}`],
    ['after :', `key: sk-${body}`],
    ['after a quote', `"sk-${body}"`],
    ['after an underscore', `API_sk-${body}`],
    ['at the start', `sk-${body}`],
    ['after a literal \\n escape', `\\nsk-${body}`],
    ['after a literal \\r escape', `\\rsk-${body}`],
    ['after a literal \\t escape', `\\tsk-${body}`],
    ['after a percent-encoded =', `api_key%3Dsk-${body}`],
  ])('refuses an sk- key %s', (_label, text) => {
    expect(codeOf(() => scanForSecrets(text))).toBe('secret');
  });

  it('passes names that only contain sk- inside a word', () => {
    expect(codeOf(() => scanForSecrets('see task-size-heavy-mode-suppression and desk-top-review-checklist'))).toBeUndefined();
  });

  it.each([
    ['gho_', `gho_${'a'.repeat(36)}`],
    ['ghs_', `ghs_${'a'.repeat(36)}`],
    ['ghu_', `ghu_${'a'.repeat(36)}`],
    ['ghr_', `ghr_${'a'.repeat(36)}`],
    ['glpat-', `glpat-${'a'.repeat(20)}`],
  ])('refuses a %s token', (_label, text) => {
    expect(codeOf(() => scanForSecrets(text))).toBe('secret');
  });
});

describe('secret scan before sending', () => {
  it('refuses a prompt that contains a token-shaped value', () => {
    expect(codeOf(() => scanForSecrets(`token ghp_${'a'.repeat(36)}`))).toBe('secret');
  });

  it('passes a prompt without secrets', () => {
    expect(codeOf(() => scanForSecrets('plain candidate text'))).toBeUndefined();
  });
});

describe('judge response parsing', () => {
  it('parses a fenced JSON object with one entry per criterion', () => {
    const reply = `\`\`\`json\n${validReply(4)}\n\`\`\``;
    const parsed = parseJudgeResponse(reply, loadRunRubric(runDir));
    expect(parsed.criteria).toHaveLength(loadRunRubric(runDir).criteria.length);
    expect(parsed.blockers).toEqual([]);
  });

  it('refuses a reply that is not JSON', () => {
    expect(codeOf(() => parseJudgeResponse('I think it is good', loadRunRubric(runDir)))).toBe('invalid-response');
  });

  it('refuses a reply that omits a criterion', () => {
    const rubric = loadRunRubric(runDir);
    const partial = JSON.stringify({
      criteria: rubric.criteria.slice(1).map((criterion) => ({ id: criterion.name, score: 4, evidence: 'e', reason: 'r' })),
      blockers: [],
    });
    expect(codeOf(() => parseJudgeResponse(partial, rubric))).toBe('invalid-response');
  });
});

describe('judge pair', () => {
  it('sends the same blind prompt to both providers and records two calls', async () => {
    const ask = vi.fn<(provider: string, prompt: string) => Promise<string>>(async (provider) =>
      validReply(provider === 'claude' ? 4 : 3),
    );
    const assessment = await runJudgePair({
      runDir,
      pairId: 'p1',
      candidatePath: candidate,
      providers: ['claude', 'codex'],
      ask,
      now: new Date(),
    });

    expect(ask).toHaveBeenCalledTimes(2);
    expect(ask.mock.calls[0]?.[1]).toBe(ask.mock.calls[1]?.[1]);
    expect(assessment.judges.every((judge) => judge.ok)).toBe(true);
    expect(assessment.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(runStatus(runDir).callsUsed).toBe(2);
    expect(existsSync(join(runDir, 'raw-results', 'p1-claude.txt'))).toBe(true);
    expect(readFileSync(join(runDir, 'raw-results', 'p1-codex.txt'), 'utf8')).toBe(validReply(3));
  });

  it('records a timeout as no score and does not retry it', async () => {
    const ask = vi.fn<(provider: string, prompt: string) => Promise<string>>(async (provider) => {
      if (provider === 'codex') throw new Error('timeout');
      return validReply(4);
    });
    const assessment = await runJudgePair({
      runDir,
      pairId: 'p2',
      candidatePath: candidate,
      providers: ['claude', 'codex'],
      ask,
      now: new Date(),
    });
    expect(ask).toHaveBeenCalledTimes(2);
    const codex = assessment.judges.find((judge) => judge.provider === 'codex');
    expect(codex?.ok).toBe(false);
  });

  it('refuses a repeated pair id before any model call', async () => {
    beginPair(runDir, 'p3', new Date());
    const ask = vi.fn(async () => validReply(4));
    await expect(
      runJudgePair({ runDir, pairId: 'p3', candidatePath: candidate, providers: ['claude', 'codex'], ask, now: new Date() }),
    ).rejects.toMatchObject({ code: 'duplicate-pair' });
    expect(ask).not.toHaveBeenCalled();
  });

  it('refuses a prompt over the argument limit before reserving calls', async () => {
    writeFileSync(candidate, 'a'.repeat(MAX_PROMPT_BYTES + 1));
    const ask = vi.fn(async () => validReply(4));
    await expect(
      runJudgePair({ runDir, pairId: 'p4', candidatePath: candidate, providers: ['claude', 'codex'], ask, now: new Date() }),
    ).rejects.toMatchObject({ code: 'prompt-too-large' });
    expect(ask).not.toHaveBeenCalled();
    expect(runStatus(runDir).callsUsed).toBe(0);
  });
});
