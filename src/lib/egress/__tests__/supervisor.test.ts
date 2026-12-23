/**
 * The SSH reverse-forward supervisor. A fake ssh (and fake lsof, ps and kill, through a shell prelude) stands on PATH,
 * so no real host is contacted. The fake ssh records the tunnel invocations and exits 255 for the first two.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { delimiter, join } from 'path';
import {
  buildSshTunnelArgs,
  cleanupStaleRemoteListener,
  runEgressTunnel,
  type EgressTunnelConfig,
} from '../supervisor.js';

const posix = process.platform !== 'win32';

let root: string;
let bin: string;
let calls: string;
let kills: string;
let savedPath: string | undefined;
let logs: string[];

function config(overrides: Partial<EgressTunnelConfig> = {}): EgressTunnelConfig {
  return {
    sshHost: 'runtime-host',
    localPort: 0,
    remotePort: 18080,
    retryDelayMs: 10,
    serverAliveInterval: 30,
    serverAliveCountMax: 3,
    cleanupStaleListener: false,
    ...overrides,
  };
}

function installFake(name: string, body: string): void {
  writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(bin, name), 0o755);
}

/**
 * A fake ssh that runs the remote script it gets as its last argument, with a recording kill in front of it. With
 * onlyBin, the script sees only the fakes in bin, so any tool that is not faked there is missing.
 */
function remoteShim(options: { onlyBin?: boolean } = {}): string {
  const path = options.onlyBin ? bin : `${bin}:$PATH`;
  return `for arg; do script=$arg; done
printf '%s\\n' "$script" > "${root}/remote.sh"
PATH="${path}" KILLS="${kills}" /bin/sh -c 'kill() { printf "kill %s\\n" "$*" >> "$KILLS"; }; . "$1"' sh "${root}/remote.sh"`;
}

/** A fake ss that reports port 18080 busy until a kill has been recorded, then reports it free. */
function ssBody(): string {
  return `[ -s "${kills}" ] && exit 0
echo 'LISTEN 0 128 127.0.0.1:18080 0.0.0.0:*'`;
}

function lines(path: string): string[] {
  return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter((line) => line.length > 0) : [];
}

async function waitFor(check: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the condition');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'omc-egress-supervisor-'));
  bin = join(root, 'bin');
  calls = join(root, 'calls');
  kills = join(root, 'kills');
  mkdirSync(bin);
  savedPath = process.env.PATH;
  process.env.PATH = `${bin}${delimiter}${savedPath ?? ''}`;
  logs = [];
});

afterEach(() => {
  if (savedPath === undefined) delete process.env.PATH;
  else process.env.PATH = savedPath;
  rmSync(root, { recursive: true, force: true });
});

describe('buildSshTunnelArgs', () => {
  it('uses fixed ssh options and a loopback reverse forward, with the alias after --', () => {
    expect(buildSshTunnelArgs(config({ sshHost: 'runtime-host', localPort: 18080, remotePort: 18090 }))).toEqual([
      '-x',
      '-N',
      '-T',
      '-o',
      'ControlMaster=no',
      '-o',
      'ControlPath=none',
      '-o',
      'ControlPersist=no',
      '-o',
      'BatchMode=yes',
      '-o',
      'ServerAliveInterval=30',
      '-o',
      'ServerAliveCountMax=3',
      '-o',
      'ConnectTimeout=10',
      '-o',
      'ExitOnForwardFailure=yes',
      '-R',
      '127.0.0.1:18090:127.0.0.1:18080',
      '--',
      'runtime-host',
    ]);
  });
});

describe.skipIf(!posix)('egress tunnel supervisor', () => {
  it('refuses an alias that ssh would read as an option, before ssh starts', async () => {
    installFake('ssh', `echo ran >> "${calls}"`);
    await expect(
      runEgressTunnel(config({ sshHost: '-oProxyCommand=x' }), { signal: new AbortController().signal }),
    ).rejects.toThrow(/config alias/);
    expect(existsSync(calls)).toBe(false);
  });

  it('restarts ssh after two failed exits, runs the stale-listener check each time, and stays alive', async () => {
    installFake(
      'ssh',
      `case "$*" in
  *" -N "*)
    echo "$*" >> "${calls}"
    if [ "$(wc -l < "${calls}" | tr -d ' ')" -lt 3 ]; then exit 255; fi
    exec sleep 30 ;;
  *)
    echo none ;;
esac`,
    );
    const controller = new AbortController();
    let finished = false;
    const run = runEgressTunnel(config({ cleanupStaleListener: true }), {
      signal: controller.signal,
      log: (line) => logs.push(line),
    }).then((code) => {
      finished = true;
      return code;
    });

    try {
      await waitFor(() => lines(calls).length >= 3);
      expect(finished).toBe(false);
      expect(logs.filter((line) => line === 'ssh_tunnel_exit:255')).toHaveLength(2);
      expect(logs.filter((line) => line === 'stale_listener_cleanup:none')).toHaveLength(2);
      expect(lines(calls)[0]).toContain('ExitOnForwardFailure=yes');
    } finally {
      controller.abort();
    }
    await expect(run).resolves.toBe(0);
  });

  it('ends a stale sshd listener of the same user and reports it', async () => {
    installFake('ss', ssBody());
    installFake('lsof', 'echo 4242');
    installFake('ps', 'case "$*" in *comm=*) echo sshd-session ;; *) id -u ;; esac');
    installFake('ssh', remoteShim());

    const code = await cleanupStaleRemoteListener(config({ cleanupStaleListener: true }), (line) => logs.push(line));

    expect(code).toBe(0);
    expect(logs).toContain('stale_listener_cleanup:terminated:4242');
    expect(lines(kills)).toEqual(['kill -TERM 4242']);
  });

  it('refuses to end a listener that is not sshd and logs exit code 65', async () => {
    installFake('ss', ssBody());
    installFake('lsof', 'echo 4242');
    installFake('ps', 'case "$*" in *comm=*) echo nginx ;; *) id -u ;; esac');
    installFake('ssh', remoteShim());

    const code = await cleanupStaleRemoteListener(config({ cleanupStaleListener: true }), (line) => logs.push(line));

    expect(code).toBe(65);
    expect(logs.some((line) => line.startsWith('stale_listener_cleanup_failed:exit=65:'))).toBe(true);
    expect(existsSync(kills)).toBe(false);
  });

  it('retries the holder lookup with sudo -n when the account cannot see it, then ends the holder', async () => {
    installFake('ss', ssBody());
    installFake('lsof', 'if [ -z "$SUDO_MARK" ]; then exit 1; fi\necho 4242');
    installFake('sudo', `[ "$1" = -n ] && shift
echo "$*" >> "${root}/sudo"
export SUDO_MARK=1
exec "$@"`);
    installFake('ps', 'case "$*" in *comm=*) echo sshd-session ;; *) id -u ;; esac');
    installFake('ssh', remoteShim());

    const code = await cleanupStaleRemoteListener(config({ cleanupStaleListener: true }), (line) => logs.push(line));

    expect(code).toBe(0);
    expect(lines(join(root, 'sudo'))).toEqual(['lsof -t -nP -iTCP@127.0.0.1:18080 -sTCP:LISTEN']);
    expect(logs).toContain('stale_listener_cleanup:terminated:4242');
    expect(lines(kills)).toEqual(['kill -TERM 4242']);
  });

  it('reports busy-pid-unknown with a hint, not none, when even sudo -n cannot see the holder', async () => {
    installFake('ss', ssBody());
    installFake('lsof', 'exit 1');
    installFake('sudo', `echo "$*" >> "${root}/sudo"
exit 1`);
    installFake('ssh', remoteShim());

    const code = await cleanupStaleRemoteListener(config({ cleanupStaleListener: true }), (line) => logs.push(line));

    expect(code).toBe(67);
    expect(lines(join(root, 'sudo'))).toEqual(['-n lsof -t -nP -iTCP@127.0.0.1:18080 -sTCP:LISTEN']);
    expect(logs.some((line) => line.startsWith('stale_listener_cleanup_failed:exit=67:busy-pid-unknown:'))).toBe(true);
    expect(logs.some((line) => line.includes('hint=') && line.includes('sudo ss -tlnp'))).toBe(true);
    expect(logs).not.toContain('stale_listener_cleanup:none');
    expect(existsSync(kills)).toBe(false);
  });

  it('exits with code 68 and a message when lsof is not installed on the remote host', async () => {
    installFake('ss', ssBody());
    installFake('ssh', remoteShim({ onlyBin: true }));

    const code = await cleanupStaleRemoteListener(config({ cleanupStaleListener: true }), (line) => logs.push(line));

    expect(code).toBe(68);
    expect(logs.some((line) => line.startsWith('stale_listener_cleanup_failed:exit=68:lsof_missing:'))).toBe(true);
    expect(existsSync(kills)).toBe(false);
  });

  it('exits with code 69 when neither ss nor nc can check the port', async () => {
    installFake('ssh', remoteShim({ onlyBin: true }));

    const code = await cleanupStaleRemoteListener(config({ cleanupStaleListener: true }), (line) => logs.push(line));

    expect(code).toBe(69);
    expect(logs.some((line) => line.startsWith('stale_listener_cleanup_failed:exit=69:port_check_unavailable:'))).toBe(true);
  });

  it('does not count a listener bound to another address as the busy port', async () => {
    installFake('ss', "echo 'LISTEN 0 128 [::1]:18080 [::]:*'");
    installFake('ssh', remoteShim());

    const code = await cleanupStaleRemoteListener(config({ cleanupStaleListener: true }), (line) => logs.push(line));

    expect(code).toBe(0);
    expect(logs).toContain('stale_listener_cleanup:none');
    expect(existsSync(kills)).toBe(false);
  });

  it('does not count a v6only listener on [::] as the busy port', async () => {
    installFake('ss', "echo 'LISTEN 0 128 [::]:18080 [::]:*'");
    installFake('ssh', remoteShim());

    const code = await cleanupStaleRemoteListener(config({ cleanupStaleListener: true }), (line) => logs.push(line));

    expect(code).toBe(0);
    expect(logs).toContain('stale_listener_cleanup:none');
    expect(existsSync(kills)).toBe(false);
  });

  it('counts an IPv4-mapped loopback listener as the busy port', async () => {
    installFake('ss', "echo 'LISTEN 0 128 [::ffff:127.0.0.1]:18080 [::]:*'");
    installFake('ssh', remoteShim({ onlyBin: true }));

    const code = await cleanupStaleRemoteListener(config({ cleanupStaleListener: true }), (line) => logs.push(line));

    // Busy means the script goes on to find the holder. lsof is not on this PATH, so the script stops with 68.
    expect(code).toBe(68);
    expect(logs.some((line) => line.startsWith('stale_listener_cleanup_failed:exit=68:lsof_missing:'))).toBe(true);
    expect(existsSync(kills)).toBe(false);
  });

  it('checks the port with nc when ss is missing, and ends the holder once nc reports it free', async () => {
    installFake('nc', `[ -s "${kills}" ] && exit 1\nexit 0`);
    installFake('lsof', 'echo 4242');
    installFake('id', 'echo 4242');
    installFake('ps', 'case "$*" in *comm=*) echo sshd-session ;; *) echo 4242 ;; esac');
    installFake('tr', 'exec /usr/bin/tr "$@"');
    installFake('head', 'exec /usr/bin/head "$@"');
    installFake('ssh', remoteShim({ onlyBin: true }));

    const code = await cleanupStaleRemoteListener(config({ cleanupStaleListener: true }), (line) => logs.push(line));

    expect(code).toBe(0);
    expect(logs).toContain('stale_listener_cleanup:terminated:4242');
    expect(lines(kills)).toEqual(['kill -TERM 4242']);
  });

  it('refuses a holder that belongs to another uid with code 64, and ends nothing', async () => {
    installFake('ss', ssBody());
    installFake('lsof', 'echo 4242');
    installFake('ps', 'case "$*" in *comm=*) echo sshd-session ;; *) echo $(( $(id -u) + 1 )) ;; esac');
    installFake('ssh', remoteShim());

    const code = await cleanupStaleRemoteListener(config({ cleanupStaleListener: true }), (line) => logs.push(line));

    expect(code).toBe(64);
    expect(logs.some((line) => line.startsWith('stale_listener_cleanup_failed:exit=64:'))).toBe(true);
    expect(existsSync(kills)).toBe(false);
  });
});
