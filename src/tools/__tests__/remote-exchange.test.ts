import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { SshHost } from '../../lib/ssh-hosts.js';
import { exchange } from '../remote-tools.js';

// A fake ssh on PATH: it reads the one request line, then prints the body given by the test.
function writeFakeSsh(dir: string, body: string): void {
  const script = join(dir, 'ssh');
  writeFileSync(script, `#!/bin/sh\nhead -n 1 > /dev/null\n${body}`);
  chmodSync(script, 0o755);
}

const host = { host: 'fake.example' } as unknown as SshHost;
const LIMIT_TEXT = 'longer than 65536 characters';

describe.skipIf(process.platform === 'win32')('remote exchange line limit', () => {
  let dir: string;
  let savedPath: string | undefined;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'remote-exchange-'));
    savedPath = process.env.PATH;
    process.env.PATH = `${dir}${delimiter}${savedPath ?? ''}`;
  });

  afterEach(() => {
    process.env.PATH = savedPath;
    rmSync(dir, { recursive: true, force: true });
  });

  it('accepts an event line within the limit', async () => {
    writeFakeSsh(dir, 'printf \'{"event":"completion","text":"ok"}\\n\'\n');
    const result = await exchange(host, { task: 'x' }, 10_000, () => false);
    expect(result.badLine).toBeUndefined();
  });

  it('refuses a complete line over the limit', async () => {
    writeFakeSsh(dir, 'printf \'{"event":"completion","text":"\'\nhead -c 70000 /dev/zero | tr \'\\0\' x\nprintf \'"}\\n\'\n');
    const result = await exchange(host, { task: 'x' }, 10_000, () => false);
    expect(result.badLine).toMatch(LIMIT_TEXT);
  });

  it('refuses a line over the limit that arrives split across writes', async () => {
    writeFakeSsh(dir, [
      'printf \'{"event":"completion","text":"\'',
      'head -c 40000 /dev/zero | tr \'\\0\' x',
      'sleep 0.2',
      'head -c 30000 /dev/zero | tr \'\\0\' x',
      'printf \'"}\\n\'',
      '',
    ].join('\n'));
    const result = await exchange(host, { task: 'x' }, 10_000, () => false);
    expect(result.badLine).toMatch(LIMIT_TEXT);
  });
});
