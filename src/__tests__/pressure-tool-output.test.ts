import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// @ts-expect-error Standalone hook runtime source is intentionally JavaScript-only.
import { composeToolOutput } from '../../scripts/post-tool-verifier.mjs';
// @ts-expect-error Standalone hook runtime source is intentionally JavaScript-only.
import { resolveOmcStateRoot } from '../../scripts/lib/state-root.mjs';
// @ts-expect-error Standalone hook runtime source is intentionally JavaScript-only.
import { fitToBudget, pressureBudgetChars } from '../../scripts/lib/pressure-output.mjs';

const SWITCHES = ['OMC_PRESSURE_OUTPUT', 'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', 'OMC_COMPRESS_OUTPUT', 'OMC_REDACT_TOOL_OUTPUT'] as const;
const MARKER = 'Tool output truncated by OMC pressure budget';

// Distinct lines of about `chars` characters; the cut keeps the first part, so each line is kept as the original text.
const distinctText = (chars: number, tag = 'row') => {
  const lines: string[] = [];
  let size = 0;
  for (let i = 0; size < chars; i++) {
    const line = `${tag} ${i} ${(i * 7919).toString(36)} ${'q'.repeat(40)}`;
    lines.push(line);
    size += line.length + 1;
  }
  return lines.join('\n').slice(0, chars);
};

const bashResult = (stdout: string) => ({ stdout, stderr: 'warn: slow', interrupted: false, isImage: false });

let stateDir = '';
let home = '';
let stateRoot = '';
let savedEnv: Record<string, string | undefined> = {};

beforeAll(async () => {
  stateDir = mkdtempSync(join(tmpdir(), 'omc-pressure-state-'));
  home = mkdtempSync(join(tmpdir(), 'omc-pressure-home-'));
  savedEnv = Object.fromEntries(['OMC_STATE_DIR', ...SWITCHES].map((name) => [name, process.env[name]]));
  process.env.OMC_STATE_DIR = stateDir;
  stateRoot = await resolveOmcStateRoot(home);
});

afterAll(() => {
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(stateDir, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
});

const withEnv = <T>(env: Record<string, string>, fn: () => T): T => {
  for (const name of SWITCHES) delete process.env[name];
  Object.assign(process.env, env);
  try {
    return fn();
  } finally {
    for (const name of SWITCHES) delete process.env[name];
  }
};

// The anchor the hook passes in: the HUD's input tokens and the window the user set with OMC_PRESSURE_WINDOW_TOKENS.
const anchor = (totalInputTokens: number) => ({ totalInputTokens, windowTokens: 200000 });

const pressureCall = (session: string, stdout: string, total: number, env: Record<string, string>) =>
  withEnv({ OMC_PRESSURE_OUTPUT: '1', ...env }, () =>
    composeToolOutput(
      { tool_name: 'Bash', tool_response: bashResult(stdout), session_id: session },
      '',
      { stateRoot, pressure: { anchor: anchor(total) } },
    ),
  );

describe('pressureBudgetChars', () => {
  it('gives 3200 tokens (12800 characters) for a 90 % threshold of a 200000 window at 176000 input tokens', () => {
    expect(pressureBudgetChars({ totalInputTokens: 176000, windowTokens: 200000, autoCompactPct: 90, acceptedTokens: 0 })).toBe(12800);
  });

  it('uses the full window when no threshold is given', () => {
    expect(pressureBudgetChars({ totalInputTokens: 176000, windowTokens: 200000, autoCompactPct: undefined, acceptedTokens: 0 })).toBe(76800);
  });

  it('subtracts the tokens already accepted in this session and never goes below zero', () => {
    expect(pressureBudgetChars({ totalInputTokens: 176000, windowTokens: 200000, autoCompactPct: 90, acceptedTokens: 1000 })).toBe(9600);
    expect(pressureBudgetChars({ totalInputTokens: 199000, windowTokens: 200000, autoCompactPct: 90, acceptedTokens: 0 })).toBe(0);
  });
});

describe('fitToBudget', () => {
  it('cuts to the budget including the marker and names the stored original', () => {
    const text = distinctText(40000);
    const out = fitToBudget(text, 12800, '/stored/original.txt');
    expect(out.length).toBeLessThanOrEqual(12800);
    expect(out.startsWith(text.slice(0, 1000))).toBe(true);
    expect(out).toContain(`${MARKER}: kept `);
    expect(out).toContain('full output: /stored/original.txt');
  });

  it('replaces the result with a pointer line of at most 200 characters below 400 characters', () => {
    const out = fitToBudget(distinctText(40000), 300, '/stored/original.txt');
    expect(out.length).toBeLessThanOrEqual(200);
    expect(out).toContain('/stored/original.txt');
  });
});

describe('pressure stage in composeToolOutput', () => {
  it('cuts a 40000-character Bash stdout to the 90 % budget, keeps the other fields and stores the full text', () => {
    const text = distinctText(40000, 'a');
    const composed = pressureCall('pressure-cut', text, 176000, { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '90' });
    const out = composed.updatedToolOutput;
    expect(out.stdout.length).toBeLessThanOrEqual(12800);
    expect(out.stdout).toContain(MARKER);
    expect(out.stderr).toBe('warn: slow');
    expect(out.interrupted).toBe(false);
    expect(out.isImage).toBe(false);
    const path = out.stdout.split('full output: ')[1].replace(/]$/, '');
    expect(readFileSync(path, 'utf8')).toBe(text);
    const savings = readFileSync(join(stateRoot, 'state', 'compress', 'savings.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(savings.at(-1)).toMatchObject({ session: 'pressure-cut', tool: 'Bash', rule: 'pressure' });
  });

  it('leaves the result alone without the override when the budget is above the static limit', () => {
    const text = distinctText(40000, 'b');
    const composed = pressureCall('pressure-full-window', text, 176000, {});
    expect(composed.updatedToolOutput).toBeUndefined();
  });

  it('leaves the result alone without an anchor or with the switch off', () => {
    const text = distinctText(40000, 'c');
    const noAnchor = withEnv({ OMC_PRESSURE_OUTPUT: '1', CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '90' }, () =>
      composeToolOutput({ tool_name: 'Bash', tool_response: bashResult(text), session_id: 'pressure-no-anchor' }, '', { stateRoot }),
    );
    expect(noAnchor.updatedToolOutput).toBeUndefined();
    const switchOff = withEnv({ CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '90' }, () =>
      composeToolOutput({ tool_name: 'Bash', tool_response: bashResult(text), session_id: 'pressure-off' }, '', { stateRoot, pressure: { anchor: anchor(176000) } }),
    );
    expect(switchOff.updatedToolOutput).toBeUndefined();
  });

  it('shares the budget across the results of one session through the stored accepted count', () => {
    const session = 'pressure-shared';
    const outputs: string[] = [];
    for (let i = 0; i < 8; i++) {
      const composed = pressureCall(session, distinctText(30000, `s${i}`), 170000, { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '90' });
      outputs.push(composed.updatedToolOutput?.stdout ?? '');
    }
    // The first result fits the free budget: (180000 - 170000) / 1.25 = 8000 tokens, 32000 characters, so it is not cut.
    expect(outputs[0]).toBe('');
    // The accepted 7500 tokens leave 2000 tokens for the second result: 8000 characters.
    expect(outputs[1].length).toBeLessThanOrEqual(8000);
    expect(outputs[1]).toContain(MARKER);
    // Each later result gets what the accepted count leaves; the sum stays near the free budget.
    const total = outputs.reduce((sum, out) => sum + out.length, 0);
    expect(total).toBeLessThanOrEqual(40000 + 8 * 200);
    expect(outputs.at(-1)!.length).toBeLessThanOrEqual(200);
  });
});
