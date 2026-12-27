/**
 * `omc egress-tunnel`: the OMC_EGRESS_TUNNEL switch, the alias check at parse time, and the HTTPS_PROXY line printed for
 * the remote host once the proxy listens. A fake ssh on PATH exits 255, so the supervisor only waits between retries.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import { egressTunnelCommand } from '../egress-tunnel.js';

const posix = process.platform !== 'win32';

let root: string;
let bin: string;
let calls: string;
let savedEnv: Record<string, string | undefined>;
let logs: string[];
let errors: string[];

function installFake(name: string, body: string): void {
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(bin, name), 0o755);
}

async function waitFor(check: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the condition');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-egress-cli-'));
  bin = join(root, 'bin');
  calls = join(root, 'calls');
  mkdirSync(bin);
  savedEnv = { PATH: process.env.PATH, OMC_EGRESS_TUNNEL: process.env.OMC_EGRESS_TUNNEL };
  process.env.PATH = `${bin}${delimiter}${savedEnv.PATH ?? ''}`;
  delete process.env.OMC_EGRESS_TUNNEL;
  logs = [];
  errors = [];
  process.exitCode = undefined;
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  });
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    errors.push(args.map(String).join(' '));
  });
});

afterEach(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  process.exitCode = undefined;
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!posix)('omc egress-tunnel', () => {
  it('refuses to run unless OMC_EGRESS_TUNNEL=1, and starts no ssh', async () => {
    installFake('ssh', `echo ran >> "${calls}"`);
    await egressTunnelCommand().parseAsync(['--ssh-host', 'runtime-host', '--local-port', '41873'], { from: 'user' });
    expect(process.exitCode).toBe(1);
    expect(errors.join('\n')).toContain('OMC_EGRESS_TUNNEL=1');
    expect(existsSync(calls)).toBe(false);
  });

  it('rejects an alias that ssh would read as an option, before ssh starts', async () => {
    process.env.OMC_EGRESS_TUNNEL = '1';
    installFake('ssh', `echo ran >> "${calls}"`);
    await expect(
      egressTunnelCommand()
        .exitOverride()
        .parseAsync(['--ssh-host=-oProxyCommand=x', '--local-port', '41873'], { from: 'user' }),
    ).rejects.toThrow(/config alias/);
    expect(existsSync(calls)).toBe(false);
  });

  it('prints the HTTPS_PROXY line for the remote port once the proxy listens, and stops on abort', async () => {
    process.env.OMC_EGRESS_TUNNEL = '1';
    installFake('ssh', `echo ran >> "${calls}"\nexit 255`);
    const controller = new AbortController();
    const run = egressTunnelCommand({ signal: controller.signal }).parseAsync(
      ['--ssh-host', 'runtime-host', '--local-port', '41873', '--remote-port', '18080'],
      { from: 'user' },
    );

    await waitFor(() => logs.includes('export HTTPS_PROXY=http://127.0.0.1:18080'));
    controller.abort();
    await run;

    expect(process.exitCode).toBeUndefined();
    expect(existsSync(calls)).toBe(true);
  });
});
