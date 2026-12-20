import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..', '..', '..');

describe('editor setup for omc-acp (06.5)', () => {
  it('every JSON block in docs/ACP.md parses', () => {
    const doc = readFileSync(join(ROOT, 'docs', 'ACP.md'), 'utf8');
    const blocks = [...doc.matchAll(/```json\n([\s\S]*?)```/g)].map((match) => match[1]);

    expect(blocks.length).toBeGreaterThan(0);
    for (const block of blocks) {
      expect(() => JSON.parse(block)).not.toThrow();
    }
  });

  it('package.json exposes omc-acp, and the shim starts the ACP agent: --status --json prints only the envelope', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { bin: Record<string, string> };
    expect(pkg.bin['omc-acp']).toBe('bin/omc-acp.js');

    // Without the shim's `acp agent` prefix, the root command would start Claude Code instead of printing this envelope.
    const stdout = execFileSync(process.execPath, [join(ROOT, 'bin', 'omc-acp.js'), '--status', '--json'], {
      encoding: 'utf8',
      env: { ...process.env, OMC_ACP_AGENT: '1' },
      timeout: 60_000,
    });
    expect(JSON.parse(stdout)).toMatchObject({ kind: 'acp', enabled: true, protocol: { name: 'ACP', json_rpc: true } });
  });
});
