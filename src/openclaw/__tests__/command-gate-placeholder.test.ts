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
      expect(readFileSync(out, 'utf8')).toBe(text);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
