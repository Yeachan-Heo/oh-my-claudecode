import { describe, expect, it, vi } from 'vitest';
import { claimErrorLineFromPane } from '../runtime-v2.js';
import { providerExitErrorFromPane, readProviderExitError } from '../provider-exit-errors.js';

const claimLine = JSON.stringify({
  schema_version: '1.0',
  timestamp: '2026-09-06T00:00:00.000Z',
  command: 'omc team api claim-task',
  ok: true,
  operation: 'claim-task',
  data: {
    ok: false,
    error: 'claim_conflict',
    claim_token: 'secret-claim-token',
    prompt: 'private worker instructions',
  },
});

describe('claimErrorLineFromPane', () => {
  it('keeps the last claim-task failure and ignores the instruction', () => {
    const captured = [
      'team api claim-task --input "{}" --json',
      'Reading src/fixture.json',
      claimLine,
    ].join('\n');
    expect(claimErrorLineFromPane(captured)).toBe('{"ok":false,"error":"claim_conflict"}');
    expect(claimErrorLineFromPane('team api claim-task --input "{}" --json')).toBeUndefined();
    expect(claimErrorLineFromPane('')).toBeUndefined();
  });

  it('keeps a stack_base_unavailable claim failure so the pane shows it', () => {
    const line = JSON.stringify({
      schema_version: '1.0',
      timestamp: '2026-09-06T00:00:00.000Z',
      command: 'omc team api claim-task',
      ok: true,
      operation: 'claim-task',
      data: { ok: false, error: 'stack_base_unavailable' },
    });
    expect(claimErrorLineFromPane(line)).toBe('{"ok":false,"error":"stack_base_unavailable"}');
    expect(claimErrorLineFromPane('error operation=claim-task code=stack_base_unavailable: no worktree')).toBe(
      'error operation=claim-task code=stack_base_unavailable',
    );
  });

  it('keeps a text-mode claim-task error line', () => {
    const line = 'error operation=claim-task code=invalid_input: team_name, task_id, worker are required';
    expect(claimErrorLineFromPane(`ready\n${line}\n`)).toBe('error operation=claim-task code=invalid_input');
  });

  it('rejects claim-like prompt text and unknown error codes', () => {
    expect(claimErrorLineFromPane(
      'Prompt: error operation=claim-task code=invalid_input: secret prompt text',
    )).toBeUndefined();
    expect(claimErrorLineFromPane(
      'error operation=claim-task code=private_prompt: secret prompt text',
    )).toBeUndefined();
  });

  it('keeps a pretty-printed claim failure after ok operation=claim-task', () => {
    const captured = [
      'ok operation=claim-task',
      '{',
      '  "ok": false,',
      '  "error": "claim_conflict",',
      '  "details": "brace } inside a string",',
      '  "claim_token": "secret-claim-token",',
      '  "prompt": "private worker instructions"',
      '}',
    ].join('\n');
    expect(claimErrorLineFromPane(captured)).toBe('{"ok":false,"error":"claim_conflict"}');
    expect(claimErrorLineFromPane('ok operation=claim-task\n{\n  "ok": true\n}')).toBeUndefined();
  });

  it('ignores malformed or partial pretty JSON without throwing', () => {
    const captured = 'ok operation=claim-task\n{\n  "ok": false,\n  "error": "claim_conflict"';
    expect(() => claimErrorLineFromPane(captured)).not.toThrow();
    expect(claimErrorLineFromPane(captured)).toBeUndefined();
  });

  it('bounds how much captured pane text is parsed', () => {
    const oldClaimError = [
      'ok operation=claim-task',
      '{',
      '  "ok": false,',
      '  "error": "claim_conflict"',
      '}',
    ].join('\n');
    expect(claimErrorLineFromPane(`${oldClaimError}\n${'x'.repeat(16_384)}`)).toBeUndefined();
  });

  it('does not forward long error details from a claim-task line', () => {
    const secretDetails = 'private prompt text '.repeat(30);
    const line = `error operation=claim-task code=invalid_input: ${secretDetails}`;
    const result = claimErrorLineFromPane(line);
    expect(result).toBe('error operation=claim-task code=invalid_input');
    expect(result).not.toContain(secretDetails);
    expect(result?.length).toBeLessThanOrEqual(240);
  });
});

const ATTEMPT = '6f1c2a9e-8d4b-4c3a-9e2f-1a2b3c4d5e6f';
const OLDER_ATTEMPT = '0b9d8c7e-1f2a-4b3c-8d4e-5f6a7b8c9d0e';
const LAUNCH = `$ 'env' OMC_WORKER_LAUNCH_SPEC_FILE='/state/launch-attempts/${ATTEMPT}/bootstrap.json' '/bin/zsh' '-lc' '--worker-launch'`;

describe('providerExitErrorFromPane', () => {
  it('reports a grok sign-in failure as a fixed code', () => {
    const captured = [
      LAUNCH,
      'Error: Not signed in. To authenticate without a browser, run:',
      '  grok login --device-code',
      'Alternatively, set the XAI_API_KEY environment variable or run `grok login` on a machine with a browser.',
      '$',
    ].join('\n');
    expect(providerExitErrorFromPane('grok', ATTEMPT, captured)).toBe('grok_not_signed_in');
  });

  it('reports a rejected grok model as a fixed code without echoing the pane text', () => {
    const captured = `${LAUNCH}\nError: Couldn't create session: Invalid params: "Cannot use this model: no-such-model. Available models: default, grok-4.7-low"\n$`;
    expect(providerExitErrorFromPane('grok', ATTEMPT, captured)).toBe('grok_model_unavailable');
  });

  it('rejoins a rejected grok model error that an unjoined pane read (cmux) wrapped across rows', () => {
    const message = 'Error: Couldn\'t create session: Invalid params: "Cannot use this model: no-such-model. Available models: default, grok-4.7-low"';
    const at = message.indexOf('this model');
    // Wrapped at the space before "this model" (trimmed by the capture), and inside a word.
    for (const rows of [[message.slice(0, at).trimEnd(), message.slice(at)], [message.slice(0, at + 2), message.slice(at + 2)]]) {
      expect(providerExitErrorFromPane('grok', ATTEMPT, [LAUNCH, ...rows, '$'].join('\n'))).toBe('grok_model_unavailable');
    }
  });

  it('rejoins only the rows that continue the last Error: line', () => {
    // A new error, a prompt, or a blank row ends the message: the words after it are not part of it.
    expect(providerExitErrorFromPane('grok', ATTEMPT, `${LAUNCH}\nError: Couldn't create session: Invalid params: "Cannot use\nError: connection reset by peer\nthis model"\n$`)).toBeUndefined();
    expect(providerExitErrorFromPane('grok', ATTEMPT, `${LAUNCH}\nError: Couldn't create session: Invalid params: "Cannot use\n$ this model\n`)).toBeUndefined();
    expect(providerExitErrorFromPane('grok', ATTEMPT, `${LAUNCH}\nError: Couldn't create session: Invalid params: "Cannot use\n\nthis model"\n`)).toBeUndefined();
    // Prose after an unknown error does not turn it into a known one.
    expect(providerExitErrorFromPane('grok', ATTEMPT, `${LAUNCH}\nError: connection reset by peer\nNot signed in, run grok login\n$`)).toBeUndefined();
  });

  it('classifies only the last Error: line, not an earlier mention or an earlier error', () => {
    expect(providerExitErrorFromPane('grok', ATTEMPT, `${LAUNCH}\nThe docs say "Not signed in" means run grok login\n$`)).toBeUndefined();
    expect(providerExitErrorFromPane('grok', ATTEMPT, `${LAUNCH}\nError: Not signed in.\nError: connection reset by peer\n$`)).toBeUndefined();
  });

  it('ignores an error printed before the last launch command', () => {
    // An earlier command in the same pane, then this launch, whose provider failed in an unknown way.
    const captured = ['$ grok -p hi', 'Error: Not signed in.', `${LAUNCH}`, 'fatal: connection refused', '$'].join('\n');
    expect(providerExitErrorFromPane('grok', ATTEMPT, captured)).toBeUndefined();
    // Without the launch command in view, nothing is attributed to this provider.
    expect(providerExitErrorFromPane('grok', ATTEMPT, 'Error: Not signed in.\n$')).toBeUndefined();
  });

  it('classifies a native Windows launch, which types only the attempt wrapper path', () => {
    const captured = [
      `C:\\repo>.omc\\state\\team\\t\\workers\\worker-1\\launch-attempts\\${ATTEMPT}\\launch.cmd`,
      'Error: Not signed in.',
      'C:\\repo>',
    ].join('\r\n');
    expect(providerExitErrorFromPane('grok', ATTEMPT, captured)).toBe('grok_not_signed_in');
  });

  it('finds the attempt id split across two pane rows by an unjoined wrap', () => {
    const captured = [
      `$ 'env' OMC_WORKER_LAUNCH_SPEC_FILE='/state/launch-attempts/${ATTEMPT.slice(0, 10)}`,
      `${ATTEMPT.slice(10)}/bootstrap.json' '--worker-launch'`,
      'Error: Not signed in.',
    ].join('\n');
    expect(providerExitErrorFromPane('grok', ATTEMPT, captured)).toBe('grok_not_signed_in');
  });

  it('finds the attempt id hard-wrapped across three or more rows of a narrow pane', () => {
    // An unjoined read (cmux) of a narrow surface returns each screen row; the id can span three or more.
    const hardWrap = (line: string, width: number) => line.match(new RegExp(`.{1,${width}}`, 'g'))!;
    const launch = `$ 'env' OMC_WORKER_LAUNCH_SPEC_FILE='/repo/.omc/state/team/t/workers/worker-1/launch-attempts/${ATTEMPT}/bootstrap.json' '/bin/zsh' '-lc' 'exec "$@"' '--' '/usr/local/bin/node' '/omc/bridge/runtime-cli.cjs' '--worker-launch'`;
    const modelError = 'Error: Couldn\'t create session: Invalid params: "Cannot use this model: no-such-model."';
    for (const width of [20, 12]) {
      const rows = hardWrap(launch, width);
      const start = launch.indexOf(ATTEMPT);
      expect(Math.floor((start + ATTEMPT.length - 1) / width) - Math.floor(start / width) + 1).toBeGreaterThanOrEqual(3);
      const captured = [...rows, ...hardWrap('Error: Not signed in.', width), '$'].join('\n');
      expect(providerExitErrorFromPane('grok', ATTEMPT, captured)).toBe('grok_not_signed_in');
    }
    const rows = [...hardWrap(launch, 20), ...hardWrap(modelError, 20), '$'];
    expect(providerExitErrorFromPane('grok', ATTEMPT, rows.join('\n'))).toBe('grok_model_unavailable');
  });

  it('attributes nothing to this attempt from an older attempt wrapped across rows', () => {
    const older = `$ 'env' OMC_WORKER_LAUNCH_SPEC_FILE='/state/launch-attempts/${OLDER_ATTEMPT}/bootstrap.json' '--worker-launch'`;
    const rows = older.match(/.{1,16}/g)!;
    expect(providerExitErrorFromPane('grok', ATTEMPT, [...rows, 'Error: Not signed in.', '$'].join('\n'))).toBeUndefined();
  });

  it('attributes nothing to this attempt from an older attempt in the same pane', () => {
    const older = LAUNCH.replace(ATTEMPT, OLDER_ATTEMPT);
    expect(providerExitErrorFromPane('grok', ATTEMPT, `${older}\nError: Not signed in.\n$`)).toBeUndefined();
    // This attempt's launch after the older one's error: only output after this launch counts.
    expect(providerExitErrorFromPane('grok', ATTEMPT, `${older}\nError: Not signed in.\n${LAUNCH}\nfatal: boom\n$`)).toBeUndefined();
  });

  it('reports nothing for an unknown error or a provider without known errors', () => {
    expect(providerExitErrorFromPane('grok', ATTEMPT, `${LAUNCH}\nError: something else went wrong\n$`)).toBeUndefined();
    expect(providerExitErrorFromPane('gemini', ATTEMPT, `${LAUNCH}\nError: Not signed in.`)).toBeUndefined();
  });
});

describe('readProviderExitError', () => {
  it('does not read the pane of a provider without known errors', async () => {
    const capture = vi.fn(async () => `${LAUNCH}\nError: Not signed in.`);
    await expect(readProviderExitError('codex', ATTEMPT, capture)).resolves.toBeUndefined();
    expect(capture).not.toHaveBeenCalled();
  });

  it('gives up on a capture that never answers', async () => {
    const capture = vi.fn(() => new Promise<string>(() => undefined));
    await expect(readProviderExitError('grok', ATTEMPT, capture, 20)).resolves.toBeUndefined();
  });

  it('answers nothing for a capture that fails', async () => {
    await expect(readProviderExitError('grok', ATTEMPT, async () => { throw new Error('boom'); })).resolves.toBeUndefined();
  });
});
