/**
 * collectMachines and renderMachinesText with a fake ssh on PATH. The fake reads the request line, then answers from a
 * fixture file of the target's events, or exits with a connection failure, or waits for the timeout to stop it. No real
 * ssh runs and no real host is reached.
 */
import { execFileSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { hostname, tmpdir } from 'os';
import { delimiter, join } from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { attentionCommand } from '../cli/commands/attention.js';
import { collectMachines, renderMachinesText } from '../features/attention/machines.js';
import type { Overview, OverviewRow } from '../features/attention/overview.js';
import { loadSshHosts } from '../lib/ssh-hosts.js';

const NOW = '2026-12-18T10:00:00.000Z';
const KEYS = ['PATH', 'HOME', 'USERPROFILE', 'OMC_HOME', 'FIXTURE_DIR'] as const;

// The target is the last argument of ssh. `b` refuses the connection, `h*` waits until the timeout stops it, and `e`
// is a login shell that prints a banner and no event. Every other target answers with its fixture file.
const FAKE_SSH = `#!/bin/sh
for arg in "$@"; do target="$arg"; done
echo "$target" >> "$FIXTURE_DIR/connections.log"
read -r _request
case "$target" in
  b) exit 255 ;;
  h*) exec sleep 30 ;;
  e) echo 'Welcome to the host'; exit 0 ;;
esac
cat "$FIXTURE_DIR/$target.ndjson"
`;

let root: string;
let repo: string;
let bin: string;
let home: string;
let fixtures: string;
let savedEnv: Record<string, string | undefined>;
let savedCwd: string;

function events(list: Array<Record<string, unknown>>): string {
  return list.map((event) => `${JSON.stringify(event)}\n`).join('');
}

/** The events of a runner that answers with one overview part and then settles. */
function answer(overview: Overview): string {
  return events([
    { event: 'overview', part: 0, parts: 1, text: JSON.stringify(overview) },
    { event: 'settled' },
  ]);
}

function serve(name: string, body: string): void {
  writeFileSync(join(fixtures, `${name}.ndjson`), body);
}

/** Writes the ssh registry: one entry per name, the host being the name itself. */
function registry(names: string[]): void {
  writeFileSync(join(home, 'ssh-hosts.json'), JSON.stringify(names.map((name) => ({ name, host: name }))));
}

function overview(rows: OverviewRow[] = []): Overview {
  return {
    schema_version: 1,
    generated_at: NOW,
    host: 'ok',
    rows,
    items: [],
    asks: [],
    unreadable_teams: [],
    hidden_finished: 0,
    hidden_off_record: 0,
    omitted: { rows: 0, items: 0, asks: 0, unreadable_teams: 0 },
  };
}

function row(overrides: Partial<OverviewRow> = {}): OverviewRow {
  return {
    kind: 'session',
    id: 'session-1',
    name: 'build',
    provider: 'claude',
    team: null,
    directory: '/work/app',
    group: '/work/app',
    state: 'waiting',
    since: NOW,
    waiting_on: 'a decision',
    note: null,
    last_answer: null,
    last_answer_source: null,
    refs: [],
    ...overrides,
  };
}

beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), 'omc-attention-machines-')));
  repo = join(root, 'repo');
  bin = join(root, 'bin');
  home = join(root, 'home');
  fixtures = join(root, 'fixtures');
  for (const dir of [repo, bin, home, fixtures]) mkdirSync(dir);
  execFileSync('git', ['init', '-q'], { cwd: repo });
  writeFileSync(join(bin, 'ssh'), FAKE_SSH);
  chmodSync(join(bin, 'ssh'), 0o755);
  savedEnv = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
  savedCwd = process.cwd();
  process.env.PATH = `${bin}${delimiter}${savedEnv.PATH ?? ''}`;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.OMC_HOME = home;
  process.env.FIXTURE_DIR = fixtures;
  process.chdir(repo);
});

afterEach(() => {
  process.chdir(savedCwd);
  for (const key of KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('collectMachines', () => {
  it('lists this computer first, then the named hosts; a host that refuses the connection is no contact', async () => {
    registry(['a', 'b']);
    serve('a', answer(overview([row()])));
    const machines = await collectMachines(['a', 'b'], overview(), loadSshHosts());
    expect(machines).toHaveLength(3);
    expect(machines[0]).toMatchObject({ machine: hostname(), status: 'ok' });
    expect(machines[1]).toMatchObject({ machine: 'a', status: 'ok' });
    expect(machines[1].overview?.rows).toHaveLength(1);
    expect(machines[2]).toMatchObject({ machine: 'b', status: 'unreachable', overview: null });
    expect(renderMachinesText(machines).split('\n')[0]).toBe('no contact: b (ssh could not connect)');
  });

  it('takes every registry host when names is null', async () => {
    registry(['a', 'b']);
    serve('a', answer(overview()));
    const machines = await collectMachines(null, overview(), loadSshHosts());
    expect(machines.map((machine) => machine.machine)).toEqual([hostname(), 'a', 'b']);
  });

  it('uses the registry it is given, without reading the registry file again', async () => {
    registry(['a']);
    const hosts = loadSshHosts();
    registry([]);
    serve('a', answer(overview([row()])));
    const machines = await collectMachines(['a'], overview(), hosts);
    expect(machines[1]).toMatchObject({ machine: 'a', status: 'ok' });
    const everyHost = await collectMachines(null, overview(), hosts);
    expect(everyHost.map((machine) => machine.machine)).toEqual([hostname(), 'a']);
  });

  it('marks two hanging hosts as timeout within the limit, and says so in the text', async () => {
    registry(['h1', 'h2']);
    const started = Date.now();
    const machines = await collectMachines(['h1', 'h2'], overview(), loadSshHosts(), { timeoutMs: 500 });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(machines.slice(1).map((machine) => machine.status)).toEqual(['timeout', 'timeout']);
    expect(renderMachinesText(machines)).toContain('no answer: h1 (nothing in 0.5 s;');
    expect(renderMachinesText(machines)).toContain('no answer:');
  });

  it('names the grant command for a host whose grant does not allow the overview', async () => {
    registry(['d']);
    serve('d', events([{ event: 'error', code: 'op_not_allowed', message: 'the grant does not allow overview' }]));
    const machines = await collectMachines(['d'], overview(), loadSshHosts());
    expect(machines[1].status).toBe('not_allowed');
    expect(renderMachinesText(machines)).toContain('omc remote allow');
  });

  it('marks a login shell that answers no event as not a runner', async () => {
    registry(['e']);
    const machines = await collectMachines(['e'], overview(), loadSshHosts());
    expect(machines[1].status).toBe('not_a_runner');
    expect(renderMachinesText(machines)).toContain('not shown: e (does not run the OMC remote runner)');
  });

  it('prints an escape character of a session name as text, never raw', async () => {
    registry(['a']);
    serve('a', answer(overview([row({ name: 'build\u001b[2J' })])));
    const machines = await collectMachines(['a'], overview(), loadSshHosts());
    const text = renderMachinesText(machines);
    expect(text).not.toContain('\u001b');
    expect(text).toContain('build\\x1b[2J');
  });

  it('keeps a host with a 600-character waiting_on as ok, and cuts the text to 500 characters', async () => {
    registry(['a']);
    serve('a', answer(overview([row({ waiting_on: 'w'.repeat(600) })])));
    const machines = await collectMachines(['a'], overview(), loadSshHosts());
    expect(machines[1].status).toBe('ok');
    const waiting = machines[1].overview?.rows[0].waiting_on ?? '';
    expect(waiting.length).toBeLessThanOrEqual(500);
    expect(renderMachinesText(machines)).not.toContain('w'.repeat(501));
  });

  it('says how to add a computer when the registry is empty', async () => {
    registry([]);
    const machines = await collectMachines(null, overview(), loadSshHosts());
    expect(machines).toHaveLength(1);
    expect(renderMachinesText(machines)).toContain('omc ssh add <name> <host>');
  });

  it('fails a host whose overview is larger than 4 MiB in total', async () => {
    registry(['big']);
    // 80 parts of 60000 characters each: each line stays under the line limit, the total is over 4 MiB.
    const part = 'x'.repeat(60_000);
    serve(
      'big',
      events(Array.from({ length: 80 }, (_, index) => ({ event: 'overview', part: index, parts: 80, text: part }))),
    );
    const machines = await collectMachines(['big'], overview(), loadSshHosts());
    expect(machines[1]).toMatchObject({ status: 'failed', overview: null });
    expect(machines[1].detail).toContain('larger than 4 MiB');
  });

  it('fails a host whose overview does not have the overview shape', async () => {
    registry(['g']);
    serve('g', events([{ event: 'overview', part: 0, parts: 1, text: '{"schema_version":2}' }, { event: 'settled' }]));
    const machines = await collectMachines(['g'], overview(), loadSshHosts());
    expect(machines[1]).toMatchObject({ status: 'failed', detail: 'the answer has an unexpected shape' });
  });

  it('lists a name that is not in the registry as failed', async () => {
    registry(['a']);
    const machines = await collectMachines(['nowhere'], overview(), loadSshHosts());
    expect(machines[1]).toMatchObject({ machine: 'nowhere', status: 'failed', overview: null });
  });
});

describe.skipIf(process.platform === 'win32')('attentionCommand with --hosts', () => {
  const connections = (): string => join(fixtures, 'connections.log');

  beforeEach(() => {
    // No Claude is running here: this computer's own overview reads as unavailable, and that is not under test.
    writeFileSync(join(bin, 'claude'), '#!/bin/sh\nexit 1\n');
    chmodSync(join(bin, 'claude'), 0o755);
  });

  it('refuses an unknown name with exit 1 before any connection, and names the known computers', async () => {
    registry(['a', 'b']);
    serve('a', answer(overview()));
    const result = await attentionCommand({ hosts: ['a', 'nowhere'] }, { cwd: repo });
    expect(result).toEqual({ code: 1, stdout: 'No ssh host named nowhere. Known: a, b' });
    expect(existsSync(connections())).toBe(false);
  });

  it('names no known computer when the registry is empty', async () => {
    registry([]);
    const result = await attentionCommand({ hosts: ['x'] }, { cwd: repo });
    expect(result).toEqual({ code: 1, stdout: 'No ssh host named x. Known: (none)' });
  });

  it('lists this computer first and the named computer after it, as JSON with schema_version 1', async () => {
    registry(['a']);
    serve('a', answer(overview([row()])));
    const result = await attentionCommand({ hosts: ['a'], json: true }, { cwd: repo });
    expect(result.code).toBe(0);
    const parsed = JSON.parse(result.stdout) as { schema_version: number; machines: Array<{ machine: string; status: string }> };
    expect(parsed.schema_version).toBe(1);
    expect(parsed.machines.map((machine) => [machine.machine, machine.status])).toEqual([
      [hostname(), 'ok'],
      ['a', 'ok'],
    ]);
  });

  it('asks every registered computer when given no names, and a silent one does not change the exit code', async () => {
    registry(['a', 'b']);
    serve('a', answer(overview()));
    const result = await attentionCommand({ hosts: null }, { cwd: repo });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('== a ==');
    expect(result.stdout).toContain('no contact: b (ssh could not connect)');
  });

  it('says how to add a computer when none is registered', async () => {
    registry([]);
    const result = await attentionCommand({ hosts: null }, { cwd: repo });
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('omc ssh add <name> <host>');
    expect(existsSync(connections())).toBe(false);
  });

  it('connects to no computer without --hosts', async () => {
    registry(['a']);
    serve('a', answer(overview()));
    const result = await attentionCommand({}, { cwd: repo });
    expect(result.code).toBe(0);
    expect(existsSync(connections())).toBe(false);
  });
});
