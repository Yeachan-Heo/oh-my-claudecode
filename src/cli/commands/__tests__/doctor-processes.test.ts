/**
 * `omc doctor processes`: the list and `--stop <pid>`. Real processes are started under a temporary OMC_HOME; only
 * processes this file started are signalled, and only through the stop under test or in cleanup.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listOwned, registerOwned } from '../../../../scripts/lib/owned-processes.mjs';
import { assessOwned } from '../../../features/abandoned/assess.js';
import { updateAbandonedState, type AbandonedItem } from '../../../features/abandoned/state.js';
import { doctorProcessesCommand, stopOwnedRecord } from '../doctor-processes.js';

vi.mock('../../../features/abandoned/assess.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../features/abandoned/assess.js')>();
  return { ...actual, assessOwned: vi.fn(actual.assessOwned) };
});

const OWNED_MODULE = fileURLToPath(new URL('../../../../scripts/lib/owned-processes.mjs', import.meta.url));

// A process that registers one child and exits. Its exit is reaped by spawnSync, so the registering process is gone
// when the test reads the record: the child is an orphan. 'detached' starts a process-group leader with a grandchild.
// 'shielded' is the same, but the grandchild ignores SIGTERM, so a stop ends the leader and leaves a member of the group alive.
const REGISTRANT = `
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { registerOwned } from ${JSON.stringify(OWNED_MODULE)};

const [mode, kind, group, out] = process.argv.slice(2);
// The shielded grandchild is a fresh sh that sets the SIGTERM ignore, writes its own pid to $0, then execs sleep, which keeps that pid.
// The leader passes that script as $1 to the fresh sh.
const grandchildScript = mode === 'shielded'
  ? 'sh -c "$1" "$0" & wait'
  : 'sleep 1000 & echo $! > "$0"; wait';
const shieldedGrandchild = 'trap "" TERM; echo $$ > "$0"; exec sleep 1000';
let pid;
if (mode === 'detached' || mode === 'shielded') {
  const leader = spawn('sh', ['-c', grandchildScript, out + '.grandchild', shieldedGrandchild], { detached: true, stdio: 'ignore' });
  leader.unref();
  pid = leader.pid;
} else if (mode === 'provider') {
  // The way an omc ask or infer call runs its provider: the provider is a child of the registered process, in the same group.
  const leader = spawn('sh', ['-c', 'sleep 1000 & echo $! > "$0"; wait', out + '.grandchild'], { stdio: 'ignore' });
  leader.unref();
  pid = leader.pid;
} else if (mode === 'named') {
  const child = spawn(process.execPath, ['-e', "require('node:fs').writeFileSync('/proc/self/comm', 'foo) Z'); setInterval(() => {}, 1000)"], { stdio: 'ignore' });
  child.unref();
  pid = child.pid;
} else {
  const child = spawn('sleep', ['1000'], { stdio: 'ignore' });
  child.unref();
  pid = child.pid;
}
registerOwned({ pid, kind, group: group === '1' });
if (mode === 'detached' || mode === 'shielded' || mode === 'provider') {
  for (let i = 0; i < 300; i++) {
    if (existsSync(out + '.grandchild') && readFileSync(out + '.grandchild', 'utf8').trim()) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
writeFileSync(out, String(pid));
`;

// True when the pid no longer runs: gone, or on Linux a dead (X) process or a zombie (Z) with no other thread left.
// A zombie whose leader thread ended while another thread still runs (num_threads above 1) is still running.
function endedNow(pid: number): boolean {
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const close = stat.lastIndexOf(')');
      // The command name may contain ') '; the fields follow the closing ')' at the last such delimiter.
      const fields = close === -1 ? [] : stat.slice(close + 1).trimStart().split(' ');
      // num_threads is stat field 20: index 17 here, since the state is index 0.
      if (fields[0] === 'X') return true;
      return fields[0] === 'Z' && !(Number(fields[17]) > 1);
    } catch {
      return true;
    }
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

async function waitEnded(pid: number): Promise<boolean> {
  for (let i = 0; i < 100; i++) {
    if (endedNow(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

function recordFiles(home: string): string[] {
  const dir = join(home, 'state', 'processes');
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith('.json')) : [];
}

function recordPath(home: string, id: string): string {
  return join(home, 'state', 'processes', `${id}.json`);
}

function recordAt(home: string, pid: number): { id: string; path: string; value: Record<string, unknown> } {
  const found = listOwned().processes.find((p) => p.pid === pid);
  if (!found) throw new Error(`no record for pid ${pid}`);
  const path = recordPath(home, found.id);
  return { id: found.id, path, value: JSON.parse(readFileSync(path, 'utf8')) };
}

function setDeadline(home: string, pid: number, deadlineAt: string): void {
  const record = recordAt(home, pid);
  writeFileSync(record.path, JSON.stringify({ ...record.value, deadlineAt }));
}

function abandonedItem(overrides: Partial<AbandonedItem> = {}): AbandonedItem {
  return {
    key: 'team:abc:123:456',
    kind: 'team',
    name: 'api',
    cwd: '/work/project',
    first_seen_at: '2027-01-01T00:00:00.000Z',
    checked_at: '2027-01-01T00:00:00.000Z',
    state: 'waiting',
    cause: 'leader_dead',
    evidence: 'the leader session is not in the session list',
    notified_state: null,
    notified_at: null,
    ...overrides,
  };
}

describe('omc doctor processes', () => {
  let home: string;
  let savedHome: string | undefined;
  let savedSwitch: string | undefined;
  let logged: string[];
  let started: ChildProcess[];
  let pids: number[];

  beforeEach(() => {
    home = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-doctor-processes-')));
    mkdirSync(join(home, 'state', 'processes'), { recursive: true });
    savedHome = process.env.OMC_HOME;
    savedSwitch = process.env.OMC_PROCESS_REGISTRY;
    process.env.OMC_HOME = home;
    process.env.OMC_PROCESS_REGISTRY = '1';
    logged = [];
    started = [];
    pids = [];
    vi.spyOn(console, 'log').mockImplementation((...parts: unknown[]) => { logged.push(parts.join(' ')); });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const child of started) child.kill('SIGKILL');
    for (const pid of pids) {
      if (endedNow(pid)) continue;
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Ended between the check and the kill.
      }
    }
    if (savedHome === undefined) delete process.env.OMC_HOME;
    else process.env.OMC_HOME = savedHome;
    if (savedSwitch === undefined) delete process.env.OMC_PROCESS_REGISTRY;
    else process.env.OMC_PROCESS_REGISTRY = savedSwitch;
    rmSync(home, { recursive: true, force: true });
  });

  // Starts a registrant under the temporary home and returns the pid it registered. The registrant has exited and
  // been reaped when this returns. Detached mode also returns the grandchild pid it started.
  function registerAsOrphan(mode: 'detached' | 'shielded' | 'plain' | 'named' | 'provider', kind: string, group: boolean): { pid: number; grandchild?: number } {
    const script = join(home, `registrant-${randomUUID()}.mjs`);
    writeFileSync(script, REGISTRANT);
    const out = join(home, `pid-${randomUUID()}`);
    const result = spawnSync(process.execPath, [script, mode, kind, group ? '1' : '0', out], {
      env: { ...process.env, OMC_HOME: home, OMC_PROCESS_REGISTRY: '1' },
      stdio: 'ignore',
      timeout: 15_000,
    });
    expect(result.status).toBe(0);
    const pid = Number(readFileSync(out, 'utf8'));
    pids.push(pid);
    if (mode === 'plain' || mode === 'named') return { pid };
    const grandchild = Number(readFileSync(`${out}.grandchild`, 'utf8'));
    expect(grandchild).toBeGreaterThan(1);
    pids.push(grandchild);
    return { pid, grandchild };
  }

  // A child of this test that the test itself registers, so its registering process is alive.
  function liveChild(): ChildProcess {
    const child = spawn('sleep', ['1000'], { stdio: 'ignore' });
    started.push(child);
    return child;
  }

  it('prints that nothing is recorded, and says so when recording is off', async () => {
    delete process.env.OMC_PROCESS_REGISTRY;
    const code = await doctorProcessesCommand({});
    expect(code).toBe(0);
    expect(logged.join('\n')).toContain('No recorded processes.');
    expect(logged.join('\n')).toContain('Recording is off');
  });

  it('prints an empty list as JSON when the switch is on', async () => {
    const code = await doctorProcessesCommand({ json: true });
    expect(code).toBe(0);
    expect(JSON.parse(logged[0])).toMatchObject({ recording: true, processes: [], abandoned: [], notes: [] });
  });

  it.skipIf(process.platform === 'win32')('lists a record whose registering process is alive as running and stops nothing', async () => {
    const child = liveChild();
    expect(registerOwned({ pid: child.pid!, kind: 'lsp', group: false })).not.toBeNull();
    const code = await doctorProcessesCommand({ json: true });
    expect(code).toBe(0);
    const list = JSON.parse(logged[0]) as { processes: Array<{ pid: number; state: string }> };
    expect(list.processes).toEqual([expect.objectContaining({ pid: child.pid, state: 'running' })]);
    expect(endedNow(child.pid!)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('stops an orphan process group with its grandchild and removes the record', async () => {
    const { pid, grandchild } = registerAsOrphan('detached', 'council', true);
    expect(listOwned().processes.find((p: { pid: number }) => p.pid === pid)).toMatchObject({ state: 'orphan' });

    const code = await doctorProcessesCommand({ stop: String(pid) });

    expect(code).toBe(0);
    expect(await waitEnded(pid)).toBe(true);
    expect(await waitEnded(grandchild!)).toBe(true);
    expect(recordFiles(home)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('keeps the record while a member of the stopped group lives on, and says so', async () => {
    const { pid, grandchild } = registerAsOrphan('shielded', 'council', true);
    expect(listOwned().processes.find((p: { pid: number }) => p.pid === pid)).toMatchObject({ state: 'orphan' });

    const result = await stopOwnedRecord(String(pid));

    expect(result).toMatchObject({ outcome: 'signalled', ended: false });
    expect(result.reason).toContain('other members of its process group are still running');
    expect(await waitEnded(pid)).toBe(true);
    expect(endedNow(grandchild!)).toBe(false);
    expect(recordFiles(home)).toHaveLength(1);
  }, 15_000);

  it.skipIf(process.platform === 'win32')('refuses a second stop once the group leader has ended, says the members run on, and signals nothing', async () => {
    const { pid, grandchild } = registerAsOrphan('shielded', 'council', true);
    expect(await doctorProcessesCommand({ stop: String(pid) })).toBe(0);
    expect(await waitEnded(pid)).toBe(true);
    expect(endedNow(grandchild!)).toBe(false);
    logged.length = 0;

    const code = await doctorProcessesCommand({ stop: String(pid) });

    expect(code).toBe(1);
    expect(logged.join('\n')).toContain('the group leader has ended, but other members of its process group are still running; OMC does not stop them');
    expect(endedNow(grandchild!)).toBe(false);
    expect(recordFiles(home)).toHaveLength(1);
  }, 15_000);

  it.skipIf(process.platform === 'win32')('a strict stop signals a language server that the assessment calls stoppable after 61 s, and it ends', async () => {
    const { pid } = registerAsOrphan('plain', 'lsp', false);
    // The assessment takes 61 s: the stop's own deadline must be counted from after it, not from before.
    const realNow = Date.now.bind(Date);
    let shiftMs = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + shiftMs);
    vi.mocked(assessOwned).mockImplementationOnce(async () => {
      shiftMs += 61_000;
      return 'stoppable';
    });

    const result = await stopOwnedRecord(String(pid), { strict: true });

    expect(result).toMatchObject({ outcome: 'signalled', ended: true });
    expect(await waitEnded(pid)).toBe(true);
    expect(recordFiles(home)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('a strict stop refuses a language server that the assessment calls busy, and signals nothing', async () => {
    const { pid } = registerAsOrphan('plain', 'lsp', false);
    vi.mocked(assessOwned).mockResolvedValueOnce('busy');

    const result = await stopOwnedRecord(String(pid), { strict: true });

    expect(result).toMatchObject({ outcome: 'refused', ended: false });
    expect(result.reason).toContain('busy');
    expect(endedNow(pid)).toBe(false);
    expect(recordFiles(home)).toHaveLength(1);
  });

  it.skipIf(process.platform === 'win32')('stops an orphan language-server child by its identity and removes the record', async () => {
    const { pid } = registerAsOrphan('plain', 'lsp', false);
    expect(listOwned().processes.find((p: { pid: number }) => p.pid === pid)).toMatchObject({ state: 'orphan' });

    const code = await doctorProcessesCommand({ stop: String(pid) });

    expect(code).toBe(0);
    expect(await waitEnded(pid)).toBe(true);
    expect(recordFiles(home)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('stops an ask process together with the provider it started', async () => {
    const { pid, grandchild } = registerAsOrphan('provider', 'ask', false);
    expect(listOwned().processes.find((p: { pid: number }) => p.pid === pid)).toMatchObject({ state: 'orphan' });

    const code = await doctorProcessesCommand({ stop: String(pid) });

    expect(code).toBe(0);
    expect(await waitEnded(pid)).toBe(true);
    expect(await waitEnded(grandchild!)).toBe(true);
    expect(recordFiles(home)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('strict stop of an infer process past its deadline stops it with its provider', async () => {
    const { pid, grandchild } = registerAsOrphan('provider', 'infer', false);
    setDeadline(home, pid, new Date(Date.now() - 1000).toISOString());

    const result = await stopOwnedRecord(String(pid), { strict: true });

    expect(result.outcome).toBe('signalled');
    expect(await waitEnded(pid)).toBe(true);
    expect(await waitEnded(grandchild!)).toBe(true);
    expect(recordFiles(home)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('strict stop before the deadline refuses and signals neither the process nor its provider', async () => {
    const { pid, grandchild } = registerAsOrphan('provider', 'ask', false);
    setDeadline(home, pid, new Date(Date.now() + 60_000).toISOString());

    const result = await stopOwnedRecord(String(pid), { strict: true });

    expect(result.outcome).toBe('refused');
    expect(result.reason).toContain('busy');
    expect(endedNow(pid)).toBe(false);
    expect(endedNow(grandchild!)).toBe(false);
    expect(recordFiles(home)).toHaveLength(1);
  });

  it.skipIf(process.platform === 'win32')('lists an orphan under the Abandoned heading and stops nothing', async () => {
    const { pid } = registerAsOrphan('plain', 'lsp', false);

    expect(await doctorProcessesCommand({})).toBe(0);

    expect(logged).toContain('Abandoned');
    expect(endedNow(pid)).toBe(false);
  });

  it('lists an entry of the abandoned state under one Abandoned heading, with no process record', async () => {
    updateAbandonedState(() => [abandonedItem()], Date.now());

    expect(await doctorProcessesCommand({})).toBe(0);

    expect(logged.filter((line) => line === 'Abandoned')).toHaveLength(1);
    expect(logged).not.toContain('No recorded processes.');
    expect(logged).toContain('state\tkind\tname\tdirectory\tfirst seen\tevidence');
    expect(logged).toContain('waiting\tteam\tapi\t/work/project\t2027-01-01T00:00:00.000Z\tthe leader session is not in the session list');
  });

  it('puts the entries of the abandoned state in the JSON list', async () => {
    updateAbandonedState(() => [abandonedItem()], Date.now());

    expect(await doctorProcessesCommand({ json: true })).toBe(0);

    const list = JSON.parse(logged[0]) as { processes: unknown[]; abandoned: AbandonedItem[] };
    expect(list.processes).toEqual([]);
    expect(list.abandoned).toEqual([expect.objectContaining({ key: 'team:abc:123:456', name: 'api', state: 'waiting' })]);
  });

  it.skipIf(process.platform === 'win32')('prints the orphans before the abandoned entries, under one heading', async () => {
    const { pid } = registerAsOrphan('plain', 'lsp', false);
    updateAbandonedState(() => [abandonedItem()], Date.now());

    expect(await doctorProcessesCommand({})).toBe(0);

    const heading = logged.indexOf('Abandoned');
    const orphanRow = logged.findIndex((line) => line.startsWith(`${pid}\t`));
    const entryRow = logged.findIndex((line) => line.startsWith('waiting\tteam\t'));
    expect(logged.filter((line) => line === 'Abandoned')).toHaveLength(1);
    expect(heading).toBeGreaterThanOrEqual(0);
    expect(orphanRow).toBeGreaterThan(heading);
    expect(entryRow).toBeGreaterThan(orphanRow);
    expect(endedNow(pid)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('lists a running record without the Abandoned heading', async () => {
    const child = liveChild();
    expect(registerOwned({ pid: child.pid!, kind: 'lsp', group: false })).not.toBeNull();

    expect(await doctorProcessesCommand({})).toBe(0);

    expect(logged).not.toContain('Abandoned');
    expect(endedNow(child.pid!)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('refuses a record whose registering process is alive, and signals nothing', async () => {
    const child = liveChild();
    expect(registerOwned({ pid: child.pid!, kind: 'lsp', group: false })).not.toBeNull();

    const code = await doctorProcessesCommand({ stop: String(child.pid) });

    expect(code).toBe(1);
    expect(logged.join('\n')).toContain('the record is running');
    expect(endedNow(child.pid!)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('refuses an orphan whose pid now has another start identity (reused pid)', async () => {
    const { pid } = registerAsOrphan('plain', 'lsp', false);
    const record = recordAt(home, pid);
    writeFileSync(record.path, JSON.stringify({ ...record.value, processStart: '0' }));
    expect(listOwned().processes.find((p) => p.pid === pid)).toMatchObject({ state: 'gone' });

    const code = await doctorProcessesCommand({ stop: String(pid) });

    expect(code).toBe(1);
    expect(logged.join('\n')).toContain('is gone');
    expect(endedNow(pid)).toBe(false);
    expect(recordFiles(home)).toHaveLength(1);
  });

  it.skipIf(process.platform === 'win32')('refuses an orphan whose start identity cannot be read (unknown state)', async () => {
    const { pid } = registerAsOrphan('plain', 'lsp', false);
    const record = recordAt(home, pid);
    writeFileSync(record.path, JSON.stringify({ ...record.value, processStart: null }));
    expect(listOwned().processes.find((p: { pid: number }) => p.pid === pid)).toMatchObject({ state: 'unknown' });

    const code = await doctorProcessesCommand({ stop: String(pid) });

    expect(code).toBe(1);
    expect(endedNow(pid)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('refuses a pid that no record lists', async () => {
    const { pid } = registerAsOrphan('plain', 'lsp', false);

    const code = await doctorProcessesCommand({ stop: '4194301' });

    expect(code).toBe(1);
    expect(logged.join('\n')).toContain('no recorded process has this pid');
    expect(endedNow(pid)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('refuses when two records carry the same pid', async () => {
    const { pid } = registerAsOrphan('plain', 'lsp', false);
    const record = recordAt(home, pid);
    writeFileSync(recordPath(home, randomUUID()), JSON.stringify(record.value));

    const code = await doctorProcessesCommand({ stop: String(pid) });

    expect(code).toBe(1);
    expect(logged.join('\n')).toContain('more than one record has this pid');
    expect(endedNow(pid)).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('stops the orphan although a gone record carries the same pid', async () => {
    const { pid } = registerAsOrphan('plain', 'lsp', false);
    const record = recordAt(home, pid);
    writeFileSync(recordPath(home, randomUUID()), JSON.stringify({ ...record.value, processStart: '0' }));
    expect(listOwned().processes.filter((p) => p.pid === pid).map((p) => p.state).sort()).toEqual(['gone', 'orphan']);

    const code = await doctorProcessesCommand({ stop: String(pid) });

    expect(code).toBe(0);
    expect(await waitEnded(pid)).toBe(true);
    expect(recordFiles(home)).toHaveLength(1);
  });

  it.skipIf(process.platform === 'win32')('refuses a group record whose pid does not lead its own group', async () => {
    // A plain child is in the group of this test process, not in a group of its own, so it must not be signalled as a group.
    const { pid } = registerAsOrphan('plain', 'council', true);
    expect(listOwned().processes.find((p: { pid: number }) => p.pid === pid)).toMatchObject({ state: 'orphan' });

    const code = await doctorProcessesCommand({ stop: String(pid) });

    expect(code).toBe(1);
    expect(logged.join('\n')).toContain('does not lead its own process group');
    expect(endedNow(pid)).toBe(false);
  });

  it.skipIf(process.platform !== 'linux')('signals nothing when the orphan leader has ended unreaped, and drops its record', async () => {
    // The shell starts a child that exits once the shell has been replaced by sleep; sleep never reaps it, so the child stays a zombie.
    // The child waits for the leader's comm to become sleep: exiting earlier can race with the shell reaping it before exec.
    const shell = spawn('sh', ['-c', `sh -c 'while [ "$(cat /proc/$PPID/comm 2>/dev/null)" != sleep ]; do sleep 0.01; done' & echo $!; exec sleep 1000`], { stdio: ['ignore', 'pipe', 'ignore'] });
    started.push(shell);
    const zombie = Number(await new Promise<string>((resolve) => shell.stdout!.once('data', (chunk: Buffer) => resolve(String(chunk)))));
    expect(await waitEnded(zombie)).toBe(true);
    expect(registerOwned({ pid: zombie, kind: 'lsp', group: false })).not.toBeNull();
    // The registering process is gone: the pid of a child that spawnSync has already reaped.
    const record = recordAt(home, zombie);
    writeFileSync(record.path, JSON.stringify({ ...record.value, parentPid: spawnSync('true').pid }));
    expect(listOwned().processes.find((p: { pid: number }) => p.pid === zombie)).toMatchObject({ state: 'orphan' });

    const kill = vi.spyOn(process, 'kill');
    const code = await doctorProcessesCommand({ stop: String(zombie) });

    expect(code).toBe(0);
    expect(logged.join('\n')).toContain('already-ended');
    expect(kill.mock.calls.filter(([, signal]) => signal !== 0)).toEqual([]);
    expect(recordFiles(home)).toEqual([]);
  });

  it.skipIf(process.platform !== 'linux' || spawnSync('python3', ['-c', ''], { stdio: 'ignore' }).status !== 0)('stops an orphan whose leader is a zombie while another thread runs, and the process ends', async () => {
    // Python's pthread_exit ends only the main thread: the leader becomes a zombie with num_threads above 1, and a daemon thread still runs.
    const leader = spawn(
      'python3',
      ['-c', "import ctypes, threading, time\nthreading.Thread(target=lambda: time.sleep(30), daemon=True).start()\ntime.sleep(0.05)\nctypes.CDLL(None).pthread_exit(None)"],
      { detached: true, stdio: 'ignore' },
    );
    started.push(leader);
    const pid = leader.pid as number;
    const zombieWithThread = (): boolean => {
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        return fields[0] === 'Z' && Number(fields[17]) > 1;
      } catch {
        return false;
      }
    };
    for (let i = 0; i < 200 && !zombieWithThread(); i++) await new Promise((resolve) => setTimeout(resolve, 25));
    expect(zombieWithThread()).toBe(true);

    expect(registerOwned({ pid, kind: 'lsp', group: false })).not.toBeNull();
    // The registering process is gone: the pid of a child that spawnSync has already reaped.
    const record = recordAt(home, pid);
    writeFileSync(record.path, JSON.stringify({ ...record.value, parentPid: spawnSync('true').pid }));
    expect(listOwned().processes.find((p: { pid: number }) => p.pid === pid)).toMatchObject({ state: 'orphan' });

    const code = await doctorProcessesCommand({ stop: String(pid) });

    expect(code).toBe(0);
    expect(logged.join('\n')).toContain('signalled');
    expect(logged.join('\n')).not.toContain('already-ended');
    expect(await waitEnded(pid)).toBe(true);
    expect(recordFiles(home)).toEqual([]);
  });

  it.skipIf(process.platform !== 'linux')('does not take text inside the process name for a zombie state', async () => {
    const { pid } = registerAsOrphan('named', 'lsp', false);
    expect(listOwned().processes.find((p: { pid: number }) => p.pid === pid)).toMatchObject({ state: 'orphan' });
    let comm = '';
    for (let i = 0; i < 200 && comm.trim() !== 'foo) Z'; i++) {
      try {
        comm = readFileSync(`/proc/${pid}/comm`, 'utf8');
      } catch {
        // The child has not started or has already ended.
      }
      if (comm.trim() !== 'foo) Z') await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(comm.trim()).toBe('foo) Z');

    const code = await doctorProcessesCommand({ stop: String(pid) });

    expect(code).toBe(0);
    expect(logged.join('\n')).toContain('signalled');
    expect(logged.join('\n')).not.toContain('already-ended');
    expect(await waitEnded(pid)).toBe(true);
    expect(recordFiles(home)).toEqual([]);
  });

  it('treats a record with pid 1 as damaged and never signals pid 1', async () => {
    writeFileSync(recordPath(home, randomUUID()), JSON.stringify({
      version: 1, pid: 1, parentPid: process.pid, processStart: null, parentStart: null,
      kind: 'lsp', group: false, createdAt: new Date().toISOString(),
    }));

    expect(await doctorProcessesCommand({ json: true })).toBe(0);
    const list = JSON.parse(logged[0]) as { processes: unknown[]; notes: string[] };
    expect(list.processes).toEqual([]);
    expect(list.notes).toHaveLength(1);

    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const code = await doctorProcessesCommand({ stop: '1' });

    expect(code).toBe(1);
    expect(logged.join('\n')).toContain('pid 1 and below are never stopped');
    expect(kill).not.toHaveBeenCalled();
  });

  it.skipIf(process.platform === 'win32')('keeps a record whose registering process is pid 1, as in a container', async () => {
    const child = liveChild();
    const registration = registerOwned({ pid: child.pid!, kind: 'lsp', group: false });
    expect(registration).not.toBeNull();
    const record = recordAt(home, child.pid!);
    writeFileSync(record.path, JSON.stringify({ ...record.value, parentPid: 1 }));

    expect(await doctorProcessesCommand({ json: true })).toBe(0);
    const list = JSON.parse(logged[0]) as { processes: Array<{ pid: number }>; notes: string[] };
    expect(list.processes).toEqual([expect.objectContaining({ pid: child.pid })]);
    expect(list.notes).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('refuses every argument that is not one positive pid, and never stops all', async () => {
    const { pid } = registerAsOrphan('plain', 'lsp', false);

    for (const text of ['all', '*', '0', '-1', '12x', '']) {
      expect(await doctorProcessesCommand({ stop: text })).toBe(1);
    }

    expect(endedNow(pid)).toBe(false);
    expect(recordFiles(home)).toHaveLength(1);
  });

  it('refuses every stop on Windows and touches nothing', async () => {
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      const code = await doctorProcessesCommand({ stop: '4242' });
      expect(code).toBe(1);
      expect(logged.join('\n')).toContain('Windows is list-only');
    } finally {
      Object.defineProperty(process, 'platform', { value: platform });
    }
  });

  it.skipIf(process.platform === 'win32')('lists a broken record file as a note and skips it', async () => {
    writeFileSync(recordPath(home, randomUUID()), '{ not json');

    const code = await doctorProcessesCommand({ json: true });

    expect(code).toBe(0);
    const list = JSON.parse(logged[0]) as { processes: unknown[]; notes: string[] };
    expect(list.processes).toEqual([]);
    expect(list.notes).toHaveLength(1);
  });
});
