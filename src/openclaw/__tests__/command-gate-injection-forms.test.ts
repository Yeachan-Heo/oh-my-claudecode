import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { wakeCommandGateway } from '../dispatcher.js';

// Real execution: the value tries to create a marker file if a shell ever parses it.
const dir = mkdtempSync(join(tmpdir(), 'omc-gate-forms-'));
const marker = join(dir, 'pwned');
const out = join(dir, 'out.txt');
const value = `x; touch ${marker}`;

function run(command: string) {
  return wakeCommandGateway('gw', { type: 'command', command } as never, { text: value });
}

describe('OpenClaw command gate: every placeholder form passes the value as data', () => {
  it.each([
    ['plain', `printf '%s\\n' {{text}} > ${out}`],
    ['double quotes', `printf '%s\\n' "{{text}}" > ${out}`],
    ['single quotes', `printf '%s\\n' '{{text}}' > ${out}`],
  ])('%s context', async (_name, command) => {
    const result = await run(command);
    expect(result.success).toBe(true);
    expect(existsSync(marker)).toBe(false);
    expect(readFileSync(out, 'utf8')).toBe(`${value}\n`);
  });
});

describe('OpenClaw command gate: placeholders inside a nested shell are refused', () => {
  it.each([
    ['command substitution', `printf '%s' "$(printf '%s' {{text}})" > ${out}`],
    ['backticks', `printf '%s' \`printf '%s' {{text}}\` > ${out}`],
    ['sh -c argument', `sh -c "printf '%s' {{text}} > ${out}"`],
    ['bash -c argument', `bash -c "printf '%s' {{text}} > ${out}"`],
    ['eval', `eval "printf '%s' {{text}} > ${out}"`],
    ['ssh', `ssh example.invalid printf '%s' {{text}}`],
  ])('%s', async (_name, command) => {
    const result = await run(command);
    expect(result.success).toBe(false);
    expect(result.error).toContain('nested shell');
    expect(existsSync(marker)).toBe(false);
    expect(existsSync(out)).toBe(false);
  });
});
