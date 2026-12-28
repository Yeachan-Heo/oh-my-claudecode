import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { wakeCommandGateway } from '../dispatcher.js';

describe('[D01475, D118-N2] OpenClaw command gate: placeholder inside double quotes', () => {
  it('refuses a quoted placeholder and does not run a substitution carried by its value', async () => {
    const dir = mkdtempSync(join(tmpdir(), 's6004-n2-openclaw-'));
    try {
      const out = join(dir, 'out.txt');
      const pwned = join(dir, 'pwned');
      const text = `$(touch ${pwned})`;
      const result = await wakeCommandGateway(
        'gateway',
        { type: 'command', command: `printf '%s' "{{text}}" > ${out}` },
        { text },
      );
      expect(result.success).toBe(false);
      expect(result.error).toContain('must be unquoted');
      expect(existsSync(pwned), 'the substitution ran').toBe(false);
      expect(existsSync(out), 'the command ran').toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  it('keeps an unquoted placeholder working and writes its value literally', async () => {
    const dir = mkdtempSync(join(tmpdir(), 's6004-n2-openclaw-'));
    try {
      const out = join(dir, 'out.txt');
      const pwned = join(dir, 'pwned');
      const text = `$(touch ${pwned})`;
      const result = await wakeCommandGateway(
        'gateway',
        { type: 'command', command: `printf '%s' {{text}} > ${out}` },
        { text },
      );
      expect(result.success).toBe(true);
      expect(existsSync(pwned), 'the substitution ran').toBe(false);
      expect(readFileSync(out, 'utf8')).toBe(text);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
