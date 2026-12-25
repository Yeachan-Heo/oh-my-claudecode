import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  accountPoolView,
  accountsStateDir,
  noticeCommandOf,
  renderAccountPool,
  type AccountPoolView,
} from '../accounts-pool.js';
import { formatTime } from '../../../scripts/lib/accounts-view.mjs';

const T0 = Date.parse('2026-12-16T10:00:00.000Z');
const DEAD_PID = 2147483646;

describe('accountsStateDir', () => {
  it('is null outside an account session and the directory inside one', () => {
    expect(accountsStateDir({})).toBeNull();
    expect(accountsStateDir({ OMC_ACCOUNTS_STATE_DIR: '   ' })).toBeNull();
    expect(accountsStateDir({ OMC_ACCOUNTS_STATE_DIR: ' /state/accounts ' })).toBe('/state/accounts');
  });
});

describe('accountPoolView and renderAccountPool', () => {
  let dir: string;
  let accounts: string;
  // A live process whose command line carries the gateway marker: the gateway as the client sees it.
  let gateway: ReturnType<typeof spawn>;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'omc-hud-accounts-'));
    accounts = join(dir, 'state', 'accounts');
    mkdirSync(accounts, { recursive: true });
    gateway = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', 'provider-proxy', '_serve'], { stdio: 'ignore' });
  });
  afterAll(() => {
    gateway.kill();
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const writeState = (value: unknown) => writeFileSync(join(accounts, 'state.json'), JSON.stringify(value));
  const writeJournal = (rows: unknown[]) => writeFileSync(join(accounts, 'journal.jsonl'), rows.map((row) => `${JSON.stringify(row)}\n`).join(''));
  const gatewayDir = () => join(dir, 'state', 'proxy');
  const writePid = (text: string) => {
    mkdirSync(gatewayDir(), { recursive: true });
    writeFileSync(join(gatewayDir(), 'proxy.pid'), text);
  };
  const writeNotice = (session: string, value: unknown) => {
    mkdirSync(join(accounts, 'notices'), { recursive: true });
    writeFileSync(join(accounts, 'notices', `${session}.json`), `${JSON.stringify(value)}\n`);
  };
  const row = (at: number, fields: Record<string, unknown>) => ({
    t: new Date(at).toISOString(),
    session: null,
    from: null,
    to: null,
    model: null,
    reason: null,
    reset: null,
    source: 'test',
    ...fields,
  });

  it('shows the account, its soft pin mode, the bench in force and the last change with its reset', () => {
    writePid(`${gateway.pid}\n`);
    writeState({
      sessions: { s1: { account: 'b', lastSeen: T0, pin: { account: 'b', strict: false } } },
      bench: { accounts: { b: { until: T0 + 3_600_000, reason: 'billing', reset: T0 + 3_600_000 } }, models: {} },
    });
    writeJournal([
      row(T0 + 60_000, { from: 'a', to: null, reason: 'retry_after', reset: T0 + 1_800_000 }),
      row(T0 + 60_001, { session: 's1', from: 'a', to: 'b', reason: 'benched' }),
    ]);
    const view = accountPoolView(accounts, 's1', T0 + 120_000, { PATH: '', OMC_ACCOUNT_POOL: 'anthropic' });
    expect(view).toEqual({
      accountId: 'b',
      mode: 'soft',
      benched: { reason: 'billing', reset: T0 + 3_600_000 },
      lastChange: expect.objectContaining({ from: 'a', to: 'b', cause: 'retry_after', reset: T0 + 1_800_000 }),
      notice: null,
      gatewayDown: false,
    });
    expect(renderAccountPool(view)).toBe(
      `pool: b · pinned (soft) · benched (billing) until ${formatTime(T0 + 3_600_000)} · last: a -> b (limit, reset ${formatTime(T0 + 1_800_000)})`,
    );
  });

  it('reports auto mode, no account yet and a dead gateway when the session is unknown', () => {
    writePid(`${DEAD_PID}\n`);
    writeState({ sessions: {}, bench: { accounts: {}, models: {} } });
    writeJournal([]);
    const view = accountPoolView(accounts, 'fresh', T0, { OMC_ACCOUNT_POOL: 'anthropic' });
    expect(view).toEqual({ accountId: null, mode: 'auto', benched: null, lastChange: null, notice: null, gatewayDown: true });
    expect(renderAccountPool(view)).toBe('pool: no account yet · auto · account gateway down');
  });

  it('shows the global pin for a session that has no pin of its own, soft or strict', () => {
    writePid(`${gateway.pid}\n`);
    writeJournal([]);
    writeState({ sessions: { fresh: { account: 'a', lastSeen: T0 } }, globalPin: { account: 'a', strict: false }, bench: { accounts: {}, models: {} } });
    expect(accountPoolView(accounts, 'fresh', T0, {}).mode).toBe('soft');
    writeState({ sessions: { fresh: { account: 'b', lastSeen: T0 } }, globalPin: { account: 'b', strict: true }, bench: { accounts: {}, models: {} } });
    expect(accountPoolView(accounts, 'fresh', T0, {}).mode).toBe('hard');
  });

  it('shows the session pin over the global pin', () => {
    writePid(`${gateway.pid}\n`);
    writeJournal([]);
    writeState({ sessions: { s1: { account: 'a', lastSeen: T0, pin: { account: 'a', strict: false } } }, globalPin: { account: 'b', strict: true }, bench: { accounts: {}, models: {} } });
    expect(accountPoolView(accounts, 's1', T0, {}).mode).toBe('soft');
  });

  it('treats a missing or invalid pid file as a dead gateway', () => {
    writeState({ sessions: {}, bench: { accounts: {}, models: {} } });
    writeJournal([]);
    rmSync(join(gatewayDir(), 'proxy.pid'), { force: true });
    expect(accountPoolView(accounts, null, T0, { OMC_ACCOUNT_POOL: 'anthropic' }).gatewayDown).toBe(true);
    writePid('not a pid\n');
    expect(accountPoolView(accounts, null, T0, { OMC_ACCOUNT_POOL: 'anthropic' }).gatewayDown).toBe(true);
  });

  it('reports no gateway state for a session without the gateway, whatever the pid file says', () => {
    writePid(`${DEAD_PID}\n`);
    writeState({ sessions: {}, bench: { accounts: {}, models: {} } });
    writeJournal([]);
    expect(accountPoolView(accounts, null, T0, {}).gatewayDown).toBe(false);
  });

  it('reports a live pid whose command line is not the gateway as down (a recycled pid is no gateway)', () => {
    writePid(`${process.pid}\n`);
    writeJournal([]);
    expect(accountPoolView(accounts, null, T0, { OMC_ACCOUNT_POOL: 'anthropic' }).gatewayDown).toBe(true);
  });

  it('reports a gateway pid that has exited as down', async () => {
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    await new Promise((done) => child.once('exit', done));
    writePid(`${child.pid}\n`);
    writeState({ sessions: {}, bench: { accounts: {}, models: {} } });
    writeJournal([]);
    expect(accountPoolView(accounts, null, T0, { OMC_ACCOUNT_POOL: 'anthropic' }).gatewayDown).toBe(true);
  });

  it('reads the gateway directory from OMC_PROVIDER_PROXY_DIR when it is set', () => {
    const elsewhere = join(dir, 'elsewhere');
    mkdirSync(elsewhere, { recursive: true });
    writeFileSync(join(elsewhere, 'proxy.pid'), `${gateway.pid}\n`);
    writeState({ sessions: {}, bench: { accounts: {}, models: {} } });
    writeJournal([]);
    expect(accountPoolView(accounts, null, T0, { OMC_ACCOUNT_POOL: 'anthropic', OMC_PROVIDER_PROXY_DIR: elsewhere }).gatewayDown).toBe(false);
  });

  it('shows the rate limit notice of this session with the resume command, ids only', () => {
    writePid(`${process.pid}\n`);
    writeState({ sessions: { s2: { account: 'a', lastSeen: T0 } }, bench: { accounts: {}, models: {} } });
    writeJournal([]);
    // The command the hook writes: the profile variable, the node binary, the launcher path, the resume arguments (no secret).
    const command = "OMC_PROVIDER_PROFILE='acme' '/usr/bin/node' '/opt/omc/scripts/provider/provider-accounts-launch.cjs' --resume-on b --session s2";
    writeNotice('s2', { t: new Date(T0).toISOString(), session_id: 's2', error: 'rate_limit', account: 'a', next: 'b', command });
    const view = accountPoolView(accounts, 's2', T0 + 60_000, {});
    const file = join(accounts, 'notices', 's2.json');
    expect(view.notice).toEqual({ session: 's2', account: 'a', next: 'b', command, file });
    // The line shows the command the notice carries, which runs as written (not a bare launcher name).
    expect(renderAccountPool(view)).toBe('pool: a · auto · limit on a, continue with the command printed below');
    expect(noticeCommandOf(view)).toBe(command);
    writeNotice('s2', { t: new Date(T0).toISOString(), session_id: 's2', error: 'rate_limit', account: 'a', next: 'b', command: 'node\u0007 --resume-on b' });
    expect(accountPoolView(accounts, 's2', T0 + 60_000, {}).notice).toEqual({ session: 's2', account: 'a', next: 'b', command: 'node --resume-on b', file });
  });

  it('shows the notice command without control characters', () => {
    writeState({ sessions: { s6: { account: 'a', lastSeen: T0 } }, bench: { accounts: {}, models: {} } });
    writeNotice('s6', { t: new Date(T0).toISOString(), session_id: 's6', error: 'rate_limit', account: 'a', next: 'b', command: `\x1b]2;evil\x07cmd ${'x'.repeat(400)}` });
    const view = accountPoolView(accounts, 's6', T0, {});
    expect(view.notice?.command).toMatch(/^\]2;evilcmd x+$/);
    expect(view.notice?.command?.length).toBe(']2;evilcmd '.length + 400);
  });

  it('keeps a realistic long resume command whole, so the session id at its end stays', () => {
    writeState({ sessions: { s6: { account: 'a', lastSeen: T0 } }, bench: { accounts: {}, models: {} } });
    const command = `OMC_PROVIDER_PROFILE='acme' OMC_PROVIDER_PROFILES_FILE='/home/user/${'p'.repeat(200)}/providers.jsonc' OMC_PROVIDER_STATE_DIR='/home/user/${'s'.repeat(200)}' '/usr/bin/node' '/home/user/.claude/plugins/cache/${'v'.repeat(120)}/scripts/provider/provider-accounts-launch.cjs' --resume-on 'b' --session '11111111-2222-4333-8444-555555555555'`;
    expect(command.length).toBeGreaterThan(300);
    writeNotice('s6', { t: new Date(T0).toISOString(), session_id: 's6', error: 'rate_limit', account: 'a', next: 'b', command });
    const view = accountPoolView(accounts, 's6', T0, {});
    expect(view.notice?.command).toBe(command);
    expect(noticeCommandOf(view)).toBe(command);
    expect(renderAccountPool(view)).toContain('continue with the command printed below');
  });

  it('a command longer than 4096 characters is no command: the line names the notice file instead', () => {
    writeState({ sessions: { s6: { account: 'a', lastSeen: T0 } }, bench: { accounts: {}, models: {} } });
    writeNotice('s6', { t: new Date(T0).toISOString(), session_id: 's6', error: 'rate_limit', account: 'a', next: 'b', command: `--resume-on 'b' --session ${'x'.repeat(4100)}` });
    const view = accountPoolView(accounts, 's6', T0, {});
    const file = join(accounts, 'notices', 's6.json');
    expect(view.notice?.command).toBeNull();
    expect(view.notice?.file).toBe(file);
    expect(renderAccountPool(view)).toContain(`command in ${file}`);
  });

  it('a notice file that holds null is no notice and the view still renders', () => {
    writeState({ sessions: { s7: { account: 'a', lastSeen: T0 } }, bench: { accounts: {}, models: {} } });
    writeNotice('s7', null);
    const view = accountPoolView(accounts, 's7', T0, {});
    expect(view.notice).toBeNull();
    expect(renderAccountPool(view)).toContain('pool: a');
  });

  it('says that no account is free when the notice names no next account', () => {
    writeState({ sessions: { s3: { account: 'a', lastSeen: T0 } }, bench: { accounts: {}, models: {} } });
    writeNotice('s3', { t: new Date(T0).toISOString(), session_id: 's3', error: 'rate_limit', account: 'a', next: null, command: null });
    const view = accountPoolView(accounts, 's3', T0, {});
    expect(renderAccountPool(view)).toBe('pool: a · auto · limit on a, no free account');
  });

  it('drops a notice older than an hour and one for another session', () => {
    writeState({ sessions: { s4: { account: 'a', lastSeen: T0 } }, bench: { accounts: {}, models: {} } });
    writeNotice('s4', { t: new Date(T0).toISOString(), session_id: 's4', error: 'rate_limit', account: 'a', next: 'b', command: null });
    expect(accountPoolView(accounts, 's4', T0 + 3_600_001, {}).notice).toBeNull();
    expect(accountPoolView(accounts, 's5', T0, {}).notice).toBeNull();
  });

  it('renders a hard pin and omits the parts that have no value', () => {
    const view: AccountPoolView = {
      accountId: 'c',
      mode: 'hard',
      benched: null,
      lastChange: null,
      notice: null,
      gatewayDown: false,
    };
    expect(renderAccountPool(view)).toBe('pool: c · pinned (hard)');
  });

  it('renders the last change without a cause as a plain move', () => {
    const view: AccountPoolView = {
      accountId: 'a',
      mode: 'auto',
      benched: null,
      lastChange: { t: '', from: 'b', to: 'a', reason: 'pinned', cause: null, reset: null },
      notice: null,
      gatewayDown: false,
    };
    expect(renderAccountPool(view)).toBe('pool: a · auto · last: b -> a');
  });
});
