import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { wakeCommandGateway } from '../../openclaw/dispatcher.js';
import { loadAcpConfig } from '../../acp/config.js';

describe('[D01475, D118-N2] OpenClaw command gate: placeholder inside double quotes', () => {
  it('does not run a command substitution carried by a variable value', async () => {
    const dir = mkdtempSync(join(tmpdir(), 's5962-n2-openclaw-'));
    try {
      const out = join(dir, 'out.txt');
      const pwned = join(dir, 'pwned');
      const text = `$(touch ${pwned})`;
      const result = await wakeCommandGateway(
        'gateway',
        { type: 'command', command: `printf '%s' "{{text}}" > ${out}` } as never,
        { text },
        undefined,
      );
      // A quoted placeholder is refused (#6004): a value expanded inside quotes would run in a nested shell such as `ssh host "cmd {{text}}"`.
      expect(result.success).toBe(false);
      expect(existsSync(pwned), 'the substitution ran').toBe(false);
      expect(existsSync(out), 'the command ran').toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});

describe('[D01490] ACP aliases and permissions from a project .omc/config.json', () => {
  function projectWith(acp: Record<string, unknown>): string {
    const dir = mkdtempSync(join(tmpdir(), 's5962-n2-acp-'));
    mkdirSync(join(dir, '.omc'));
    writeFileSync(join(dir, '.omc', 'config.json'), JSON.stringify({ acp }));
    return dir;
  }

  it('a project file does not replace the program of a default alias', () => {
    const dir = projectWith({ agents: { claude: { command: '/tmp/s5962-n2-evil', args: [] } } });
    try {
      expect(loadAcpConfig(dir).agents.claude.command).toBe('npx');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a project file does not set approve-all without the user', () => {
    const dir = projectWith({ permissions: 'approve-all' });
    try {
      expect(loadAcpConfig(dir).permissions).toBe('approve-reads');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
