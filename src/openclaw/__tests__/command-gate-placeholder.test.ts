import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { wakeCommandGateway } from '../dispatcher.js';

describe('OpenClaw command gate: placeholder inside double quotes', () => {
  it('does not run a command substitution carried by a variable value', async () => {
    const dir = mkdtempSync(join(tmpdir(), 's5971-n2-openclaw-'));
    try {
      const out = join(dir, 'out.txt');
      const pwned = join(dir, 'pwned');
      const text = `$(touch ${pwned})`;
      await wakeCommandGateway(
        'gateway',
        { type: 'command', command: `printf '%s' "{{text}}" > ${out}` } as never,
        { text },
        undefined,
      );
      expect(existsSync(pwned), 'the substitution ran').toBe(false);
      // A template without other shell syntax gives the whole content of double quotes the exact value as one word.
      expect(readFileSync(out, 'utf8')).toBe(`$(touch ${pwned})`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe('OpenClaw command gate: NUL byte in a value', () => {
  it('does not stop the gate; the environment value has no NUL byte', async () => {
    const dir = mkdtempSync(join(tmpdir(), 's5971-n2-openclaw-'));
    try {
      const out = join(dir, 'out.txt');
      const result = await wakeCommandGateway(
        'gateway',
        { type: 'command', command: `printf '%s' "$OPENCLAW_VAR_text" > ${out}` } as never,
        { text: 'a\u0000b' },
      );
      expect(result).toEqual({ gateway: 'gateway', success: true });
      expect(readFileSync(out, 'utf8')).toBe('ab');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
