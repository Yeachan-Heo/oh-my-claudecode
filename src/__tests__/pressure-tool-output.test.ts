import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// @ts-expect-error Standalone hook runtime source is intentionally JavaScript-only.
import { composeToolOutput } from '../../scripts/post-tool-verifier.mjs';
import { resolveOmcStateRoot } from '../../scripts/lib/state-root.mjs';
// @ts-expect-error Standalone hook runtime source is intentionally JavaScript-only.
import { conservativeTokens, fitToBudget, pressureBudgetChars, pressureTextCost, readAcceptedTokens } from '../../scripts/lib/pressure-output.mjs';

const SWITCHES = ['OMC_PRESSURE_OUTPUT', 'CLAUDE_AUTOCOMPACT_PCT_OVERRIDE', 'OMC_COMPRESS_OUTPUT', 'OMC_REDACT_TOOL_OUTPUT', 'OMC_PRESSURE_STATIC_CHARS'] as const;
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

const pressureCall = (session: string, stdout: string, total: number, env: Record<string, string>, command?: string) =>
  withEnv({ OMC_PRESSURE_OUTPUT: '1', ...env }, () =>
    composeToolOutput(
      { tool_name: 'Bash', tool_input: { command }, tool_response: bashResult(stdout), session_id: session },
      '',
      { stateRoot, pressure: anchor(total) },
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

  it('estimates ASCII at four characters a token and every non-ASCII code unit as a token', () => {
    expect(pressureTextCost('abcd')).toBe(4);
    expect(pressureTextCost('漢字')).toBe(8);
    expect(conservativeTokens('abcd')).toBe(1);
    expect(conservativeTokens('漢字')).toBe(2);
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

  it('never cuts the path of the pointer, and keeps a text that a longer pointer would replace', () => {
    const path = `/${'r'.repeat(80)}/state/compress/0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d/ab12cd34ef56.txt`;
    const out = fitToBudget(distinctText(40000), 300, path);
    expect(out.startsWith('Tool output omitted by OMC pressure budget (40000 chars), full output: ')).toBe(true);
    expect(out.endsWith(path)).toBe(true);
    expect(fitToBudget('x'.repeat(60), 0, path)).toBe('x'.repeat(60));
  });

  it('uses the pointer when the marker alone is longer than a budget of 400 or more', () => {
    const path = `/${'d'.repeat(600)}/stored.txt`;
    const text = distinctText(40000);
    const out = fitToBudget(text, 400, path);
    expect(out).toBe(`Tool output omitted by OMC pressure budget (${text.length} chars), full output: ${path}`);
    expect(out.length).toBeLessThan(text.length);
  });

  it('keeps CJK output within a quarter of the budget in characters', () => {
    const text = '漢'.repeat(10000);
    const out = fitToBudget(text, 12800, '/stored/original.txt');
    expect(out).toContain(`${MARKER}: kept `);
    expect(out.startsWith('漢'.repeat(100))).toBe(true);
    expect(conservativeTokens(out)).toBeLessThanOrEqual(3200);
    expect(out.length).toBeLessThan(4000);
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
    expect(composed.savings.at(-1)).toMatchObject({ session: 'pressure-cut', tool: 'Bash', kind: 'pressure', rule: 'pressure' });
  });

  it('leaves the result alone without the override when the budget is above the static limit', () => {
    const text = distinctText(40000, 'b');
    const composed = pressureCall('pressure-full-window', text, 176000, {});
    expect(composed.updatedToolOutput).toBeUndefined();
  });

  it('budgets and accounts CJK-heavy Bash stdout conservatively', () => {
    const session = 'pressure-cjk';
    const env = { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '90' };
    // 4000 ideographs are below the 12800-character ASCII budget but cost 4000 tokens, over the 3200-token headroom.
    const composed = pressureCall(session, '漢'.repeat(4000), 176000, env);
    const out = composed.updatedToolOutput.stdout as string;
    expect(out).toContain(MARKER);
    expect(conservativeTokens(out)).toBeLessThanOrEqual(3200);
    expect(out.length).toBeLessThan(4000);
    expect(readAcceptedTokens(stateRoot, session, 176000)).toBe(conservativeTokens(out));
  });

  it('leaves the result alone without an anchor or with the switch off', () => {
    const text = distinctText(40000, 'c');
    const noAnchor = withEnv({ OMC_PRESSURE_OUTPUT: '1', CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '90' }, () =>
      composeToolOutput({ tool_name: 'Bash', tool_response: bashResult(text), session_id: 'pressure-no-anchor' }, '', { stateRoot }),
    );
    expect(noAnchor.updatedToolOutput).toBeUndefined();
    const switchOff = withEnv({ CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '90' }, () =>
      composeToolOutput({ tool_name: 'Bash', tool_response: bashResult(text), session_id: 'pressure-off' }, '', { stateRoot, pressure: anchor(176000) }),
    );
    expect(switchOff.updatedToolOutput).toBeUndefined();
  });

  it('stores and shows only masked text when redaction is off', () => {
    const token = `ghp_${'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'}`;
    const composed = pressureCall('pressure-masked', `${token}\n${distinctText(40000, 'm')}`, 176000, { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '90' });
    const out = composed.updatedToolOutput;
    expect(out.stdout).toContain(MARKER);
    expect(out.stdout).not.toContain(token);
    const path = out.stdout.split('full output: ')[1].replace(/]$/, '');
    expect(readFileSync(path, 'utf8')).not.toContain(token);
  });

  it('cuts only the stdout of a Bash result and leaves a large stderr whole and uncounted', () => {
    const stderr = distinctText(100000, 'e');
    const composed = withEnv({ OMC_PRESSURE_OUTPUT: '1', CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '90' }, () =>
      composeToolOutput(
        { tool_name: 'Bash', tool_response: { stdout: distinctText(40000, 'o'), stderr, interrupted: false, isImage: false }, session_id: 'pressure-stderr' },
        '',
        { stateRoot, pressure: anchor(176000) },
      ),
    );
    expect(composed.updatedToolOutput.stdout).toContain(MARKER);
    expect(composed.updatedToolOutput.stderr).toBe(stderr);
  });

  it('leaves a non-Bash result and a Bash result that fits the budget alone', () => {
    const read = withEnv({ OMC_PRESSURE_OUTPUT: '1', CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '90' }, () =>
      composeToolOutput(
        { tool_name: 'Read', tool_response: { file: { content: distinctText(40000, 'f') } }, session_id: 'pressure-read' },
        '',
        { stateRoot, pressure: anchor(176000) },
      ),
    );
    expect(read.updatedToolOutput).toBeUndefined();
    const short = pressureCall('pressure-short', 'ls\nREADME.md', 176000, { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '90' });
    expect(short.updatedToolOutput).toBeUndefined();
  });

  it('keeps subagent Bash results out of the parent-context budget', () => {
    const session = 'pressure-subagent-shared';
    const env = { OMC_PRESSURE_OUTPUT: '1', CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '90' };
    for (const [key, agent] of [['agent_id', 'worker-1'], ['agentId', 'worker-2']] as const) {
      const worker = withEnv(env, () => composeToolOutput(
        { tool_name: 'Bash', tool_response: bashResult(distinctText(40000, key)), session_id: session, [key]: agent },
        '',
        { stateRoot, pressure: anchor(176000) },
      ));
      expect(worker.updatedToolOutput).toBeUndefined();
    }
    const parent = pressureCall(session, distinctText(40000, 'parent'), 176000, { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '90' });
    // The worker output spent none of the parent budget: the parent still gets the full 12800 characters.
    expect(parent.updatedToolOutput.stdout.length).toBeGreaterThan(12000);
    expect(parent.updatedToolOutput.stdout.length).toBeLessThanOrEqual(12800);
  });

  it('leaves an image-valued Bash result out of the text pressure stage', () => {
    const image = 'A'.repeat(40000);
    const composed = withEnv({ OMC_PRESSURE_OUTPUT: '1', CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '90' }, () =>
      composeToolOutput(
        { tool_name: 'Bash', tool_response: { stdout: image, stderr: '', interrupted: false, isImage: true }, session_id: 'pressure-image' },
        '',
        { stateRoot, pressure: anchor(176000) },
      ),
    );
    expect(composed.updatedToolOutput).toBeUndefined();
  });

  it('budgets and accounts the unchanged raw result when a masking-only change is not published', () => {
    const token = `ghp_${'z9Y8x7W6v5U4t3S2r1Q0p9O8n7M6l5K4j3I2'}`;
    // The masking, when on, and the default compression set each publish a masking change, so this case keeps both off.
    const env = { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '90', OMC_REDACT_TOOL_OUTPUT: '0', OMC_COMPRESS_OUTPUT: '0' };
    // Under the budget: no replacement, so the raw result is what the accepted count must record.
    const underSession = 'pressure-masked-under';
    const under = Array.from({ length: 60 }, () => token).join(' ');
    const underComposed = pressureCall(underSession, under, 176000, env);
    expect(underComposed.updatedToolOutput).toBeUndefined();
    expect(readAcceptedTokens(stateRoot, underSession, 176000)).toBe(Math.ceil(under.length / 4));
    // Over the budget: masking shrinks it below the budget, and the replacement is what is delivered and counted.
    const overSession = 'pressure-masked-over';
    const over = Array.from({ length: 500 }, () => token).join(' ');
    const overComposed = pressureCall(overSession, over, 176000, env);
    expect(overComposed.updatedToolOutput).toBeDefined();
    expect(overComposed.updatedToolOutput.stdout).not.toContain(token);
    expect(overComposed.updatedToolOutput.stdout.length).toBeLessThanOrEqual(12800);
    expect(readAcceptedTokens(stateRoot, overSession, 176000)).toBe(Math.ceil(overComposed.updatedToolOutput.stdout.length / 4));
  });

  it('keeps the pressure ledger and lock of two valid session ids sharing their first 80 characters apart', () => {
    const env = { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '90' };
    const first = `${'p'.repeat(80)}-a`;
    const second = `${'p'.repeat(80)}-b`;
    const a = pressureCall(first, distinctText(40000, 'pa'), 176000, env);
    const b = pressureCall(second, distinctText(40000, 'pb'), 176000, env);
    expect(a.updatedToolOutput.stdout.length).toBeLessThanOrEqual(12800);
    // Session b gets its own full allowance: a shared ledger would leave it 2560 characters.
    expect(b.updatedToolOutput.stdout.length).toBeGreaterThan(12000);
    expect(b.updatedToolOutput.stdout.length).toBeLessThanOrEqual(12800);
    expect(readAcceptedTokens(stateRoot, first, 176000)).toBe(Math.ceil(a.updatedToolOutput.stdout.length / 4));
    expect(readAcceptedTokens(stateRoot, second, 176000)).toBe(Math.ceil(b.updatedToolOutput.stdout.length / 4));
  });

  it('skips the pressure stage when masking ran out of time', () => {
    const session = 'pressure-unscanned';
    const composed = withEnv({ OMC_PRESSURE_OUTPUT: '1', CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '90', OMC_REDACT_TOOL_OUTPUT: '0', OMC_COMPRESS_OUTPUT: '0' }, () =>
      composeToolOutput(
        { tool_name: 'Bash', tool_response: bashResult(distinctText(100000, 'u')), session_id: session },
        '',
        { stateRoot, pressure: anchor(176000), budgetMs: 0 },
      ),
    );
    expect(composed.updatedToolOutput).toBeUndefined();
    expect(composed.savings).toEqual([]);
    expect(readAcceptedTokens(stateRoot, session, 176000)).toBe(0);
  });

  it('skips the pressure cut and stores nothing when the secret store cannot be read', () => {
    const session = 'pressure-secret-unreadable';
    const text = distinctText(40000, 'su');
    const composed = withEnv({ OMC_PRESSURE_OUTPUT: '1', CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '90' }, () =>
      composeToolOutput(
        { tool_name: 'Bash', tool_response: bashResult(text), session_id: session },
        '',
        { stateRoot, pressure: anchor(176000), secretStoreUnreadable: true },
      ),
    );
    expect(composed.updatedToolOutput).toBeUndefined();
    expect(composed.savings).toEqual([]);
    expect(readAcceptedTokens(stateRoot, session, 176000)).toBe(0);
    expect(existsSync(join(stateRoot, 'state', 'compress', session))).toBe(false);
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

describe('pressure stage: static limit, accepted count and compressed results', () => {
  it('cuts only below OMC_PRESSURE_STATIC_CHARS: a 76800 budget passes a 100000-character result at the 25000 default', () => {
    const text = distinctText(100000, 'sl');
    expect(pressureCall('pressure-static-default', text, 176000, {}).updatedToolOutput).toBeUndefined();
    const raised = pressureCall('pressure-static-raised', text, 176000, { OMC_PRESSURE_STATIC_CHARS: '100000' });
    expect(raised.updatedToolOutput.stdout).toContain(MARKER);
    expect(raised.updatedToolOutput.stdout.length).toBeLessThanOrEqual(76800);
  });

  it('starts the accepted count again when the HUD reports another input total', () => {
    const session = 'pressure-reset';
    const env = { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '90' };
    // 176000 input tokens: 12800 characters; the 3000-character result passes and 750 tokens are accepted.
    expect(pressureCall(session, distinctText(3000, 'r1'), 176000, env).updatedToolOutput).toBeUndefined();
    // 175000 input tokens: a fresh count gives 16000 characters, the stale 750 tokens would give 13600.
    expect(pressureCall(session, distinctText(15000, 'r2'), 175000, env).updatedToolOutput).toBeUndefined();
  });

  it('cuts a compressed result to the budget and names the masked text before compression as the original', () => {
    // A vitest run: the filter drops the passing lines and keeps the program output lines.
    const passed = Array.from({ length: 600 }, (_, i) => `✓ src/module-${i}.test.ts (3 tests) ${'x'.repeat(40)}`);
    const text = [...passed, distinctText(2000, 'k')].join('\n');
    // 179900 input tokens: (180000 - 179900) / 1.25 x 4 = 320 characters, less than the compressed result.
    const composed = pressureCall('pressure-compressed', text, 179900, { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '90', OMC_COMPRESS_OUTPUT: '1' }, 'npx vitest run');
    expect(composed.savings.some((row: { kind: string }) => row.kind !== 'pressure')).toBe(true);
    const out = composed.updatedToolOutput.stdout as string;
    expect(out).toContain('full output: ');
    const path = out.split('full output: ')[1].replace(/]$/, '');
    expect(readFileSync(path, 'utf8')).toBe(text);
  });
});

describe('pressure stage through the PostToolUse hook', () => {
  const session = 'pressure-hook-spawn';
  const token = `ghp_${'z9Y8x7W6v5U4t3S2r1Q0p9O8n7M6l5K4j3I2'}`;

  // Runs scripts/post-tool-verifier.mjs for real on a Bash result with the token at its head; the window comes from the HUD cache.
  const runBashHook = (
    extraEnv: Record<string, string>,
    stdoutText = `${token}\n${distinctText(40000, 'h')}`,
    hookSession = session,
  ) => {
    const cacheDir = join(stateRoot, 'state', 'sessions', hookSession);
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(join(cacheDir, 'hud-stdin-cache.json'), JSON.stringify({
      cwd: home,
      context_window: {
        context_window_size: 200000,
        total_input_tokens: 175000,
        current_usage: { input_tokens: 175000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      },
    }));
    const payload = {
      session_id: hookSession,
      cwd: home,
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'cat big.log' },
      tool_response: { stdout: stdoutText, stderr: 'warn: slow', interrupted: false, isImage: false },
    };
    const repoRoot = resolve(process.cwd());
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(OMC_|CLAUDE|ANTHROPIC_|CODEX|DISABLE_OMC)/i.test(key)));
    const stdout = execFileSync(process.execPath, [join(repoRoot, 'scripts', 'post-tool-verifier.mjs')], {
      cwd: repoRoot,
      encoding: 'utf8',
      input: JSON.stringify(payload),
      env: {
        ...inherited,
        HOME: home,
        USERPROFILE: home,
        OMC_STATE_DIR: stateDir,
        CLAUDE_PLUGIN_ROOT: repoRoot,
        OMC_PRESSURE_OUTPUT: '1',
        OMC_PRESSURE_WINDOW_TOKENS: '200000',
        CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '90',
        OMC_REDACT_TOOL_OUTPUT: '1',
        ...extraEnv,
      },
    });
    return JSON.parse(stdout.trim()).hookSpecificOutput.updatedToolOutput;
  };

  it('cuts and masks a Bash stdout with the window from the HUD cache, and stores the masked original', () => {
    const out = runBashHook({});
    expect(out.stdout).toContain(MARKER);
    expect(out.stdout).not.toContain(token);
    expect(out.stderr).toBe('warn: slow');
    const path = out.stdout.split('full output: ')[1].replace(/]$/, '');
    expect(readFileSync(path, 'utf8')).not.toContain(token);
  });

  it('keeps the token out of the result with compression on as well', () => {
    const out = runBashHook({ OMC_COMPRESS_OUTPUT: '1' });
    expect(JSON.stringify(out)).not.toContain(token);
    expect(out.stderr).toBe('warn: slow');
  });

  it('skips the pressure cut and stores nothing when the secret store cannot be read', () => {
    const hookSession = 'pressure-hook-secrets-unreadable';
    const secretHome = join(home, 'omc');
    mkdirSync(join(secretHome, 'secrets'), { recursive: true });
    writeFileSync(join(secretHome, 'secrets', 'store.json'), '{ not json');
    const value = 'SEKRET-PRESSURE-5d1c0b7e';
    const out = runBashHook(
      { OMC_ENABLE_TOOLS: 'secrets', OMC_HOME: secretHome },
      `${value}\n${distinctText(40000, 's')}`,
      hookSession,
    );
    expect(out).toBeUndefined();
    expect(existsSync(join(stateRoot, 'state', 'compress', hookSession))).toBe(false);
  });
});

describe('a secret store that cannot be read', () => {
  it('leaves the result uncut, because the stored original would keep the stored values unmasked', () => {
    const composeWith = (session: string, secretStoreUnreadable: boolean) =>
      withEnv({ OMC_PRESSURE_OUTPUT: '1', CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: '90' }, () =>
        composeToolOutput(
          { tool_name: 'Bash', tool_response: bashResult(distinctText(40000)), session_id: session },
          '',
          { stateRoot, pressure: anchor(176000), secretStoreUnreadable },
        ),
      );

    expect(composeWith('store-readable', false).updatedToolOutput.stdout).toContain(MARKER);
    const unreadable = composeWith('store-unreadable', true);
    expect(unreadable.updatedToolOutput).toBeUndefined();
    expect(unreadable.savings).toEqual([]);
  });
});
