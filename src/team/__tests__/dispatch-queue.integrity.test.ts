import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const readHold = vi.hoisted(() => ({
  current: null as null | { path: string; entered: () => void; release: Promise<void> },
}));
const rmFailure = vi.hoisted(() => ({ path: null as string | null }));

vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  const readFileGated = (async (...args: Parameters<typeof actual.readFile>) => {
    const result = await actual.readFile(...args);
    const hold = readHold.current;
    if (hold && String(args[0]) === hold.path) {
      readHold.current = null;
      hold.entered();
      await hold.release;
    }
    return result;
  }) as typeof actual.readFile;
  const rmFailing = (async (...args: Parameters<typeof actual.rm>) => {
    if (rmFailure.path && String(args[0]) === rmFailure.path) {
      rmFailure.path = null;
      throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
    }
    return actual.rm(...args);
  }) as typeof actual.rm;
  const overrides = { readFile: readFileGated, rm: rmFailing };
  return { ...actual, default: { ...actual, ...overrides }, ...overrides };
});

import {
  DispatchLockTimeoutError,
  enqueueDispatchRequest,
  readDispatchRequestStrict,
  retargetPendingMailboxRequest,
  transitionDispatchRequest,
  type TeamDispatchRequest,
} from '../dispatch-queue.js';

const teamName = 'integrity-team';
const timestamp = '2026-07-13T00:00:00.000Z';
const deadProcessStart = process.platform === 'darwin' ? 'darwin:1:0' : process.platform === 'win32' ? 'win32:1' : 'linux:1';

function pending(overrides: Partial<TeamDispatchRequest> = {}): TeamDispatchRequest {
  return {
    request_id: 'request-1',
    kind: 'nudge',
    team_name: teamName,
    to_worker: 'worker-1',
    trigger_message: 'Check your inbox.',
    transport_preference: 'hook_preferred_with_fallback',
    fallback_allowed: true,
    status: 'pending',
    attempt_count: 0,
    created_at: timestamp,
    updated_at: timestamp,
    ...overrides,
  };
}

const futureRow = {
  request_id: 'future-1',
  kind: 'webhook',
  team_name: teamName,
  to_worker: 'worker-2',
  endpoint: 'https://example.invalid/hook',
  status: 'pending',
};

function pendingMailbox(overrides: Partial<TeamDispatchRequest> = {}): TeamDispatchRequest {
  return pending({
    kind: 'mailbox',
    message_id: 'msg-1',
    trigger_message: 'Check your mailbox.',
    pane_id: '%1',
    last_reason: 'trust_prompt_pending',
    ...overrides,
  });
}

describe('dispatch queue store integrity', () => {
  let cwd: string;
  let dispatchDir: string;
  let storePath: string;
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), 'omc-dispatch-integrity-'));
    for (const key of ['HOME', 'USERPROFILE', 'OMC_STATE_DIR', 'OMC_TEAM_DISPATCH_LOCK_TIMEOUT_MS']) {
      savedEnv[key] = process.env[key];
    }
    process.env.HOME = cwd;
    process.env.USERPROFILE = cwd;
    delete process.env.OMC_STATE_DIR;
    process.env.OMC_TEAM_DISPATCH_LOCK_TIMEOUT_MS = '1000';
    dispatchDir = join(cwd, '.omc', 'state', 'team', teamName, 'dispatch');
    storePath = join(dispatchDir, 'requests.json');
    await mkdir(dispatchDir, { recursive: true });
  });

  afterEach(async () => {
    readHold.current = null;
    rmFailure.path = null;
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await chmod(storePath, 0o600).catch(() => {});
    await rm(cwd, { recursive: true, force: true });
  });

  async function storedRows(): Promise<Record<string, unknown>[]> {
    return JSON.parse(await readFile(storePath, 'utf8')) as Record<string, unknown>[];
  }

  describe('corrupt store', () => {
    it.each([
      ['malformed JSON', `[${JSON.stringify(pending())},`],
      ['a non-array document', JSON.stringify({ requests: [pending()] })],
    ])('enqueue refuses to overwrite %s', async (_label, bytes) => {
      await writeFile(storePath, bytes, 'utf8');

      await expect(enqueueDispatchRequest(teamName, {
        kind: 'nudge', to_worker: 'worker-1', trigger_message: 'New work.',
      }, cwd)).rejects.toThrow(/invalid dispatch store/);

      await expect(readFile(storePath, 'utf8')).resolves.toBe(bytes);
    });

    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      'enqueue refuses to overwrite a store it cannot read',
      async () => {
        const bytes = JSON.stringify([pending()]);
        await writeFile(storePath, bytes, 'utf8');
        await chmod(storePath, 0o000);

        await expect(enqueueDispatchRequest(teamName, {
          kind: 'nudge', to_worker: 'worker-1', trigger_message: 'New work.',
        }, cwd)).rejects.toThrow(/invalid dispatch store/);

        await chmod(storePath, 0o600);
        await expect(readFile(storePath, 'utf8')).resolves.toBe(bytes);
      },
    );
  });

  describe('rows this version does not recognize', () => {
    it('enqueue preserves them verbatim', async () => {
      await writeFile(storePath, JSON.stringify([futureRow]), 'utf8');

      const { request } = await enqueueDispatchRequest(teamName, {
        kind: 'nudge', to_worker: 'worker-1', trigger_message: 'New work.',
      }, cwd);

      const rows = await storedRows();
      expect(rows).toContainEqual(futureRow);
      expect(rows.map((row) => row.request_id)).toEqual(['future-1', request.request_id]);
    });

    it('transition preserves them verbatim', async () => {
      await writeFile(storePath, JSON.stringify([futureRow, pending()]), 'utf8');

      await expect(transitionDispatchRequest(teamName, 'request-1', 'pending', 'notified', {}, cwd))
        .resolves.toMatchObject({ request_id: 'request-1', status: 'notified' });

      const rows = await storedRows();
      expect(rows[0]).toEqual(futureRow);
      expect(rows[1]).toMatchObject({ request_id: 'request-1', status: 'notified' });
    });

    it('enqueue preserves non-object rows verbatim (null, number, array)', async () => {
      await writeFile(storePath, JSON.stringify([null, 42, [1, 2, 3], pending()]), 'utf8');
      const originalBytes = await readFile(storePath, 'utf8');

      const { request } = await enqueueDispatchRequest(teamName, {
        kind: 'nudge', to_worker: 'worker-1', trigger_message: 'New work.',
      }, cwd);

      const rows = await storedRows();
      // Non-object rows must be preserved verbatim
      expect(rows[0]).toBeNull();
      expect(rows[1]).toBe(42);
      expect(rows[2]).toEqual([1, 2, 3]);
      // Original object request is preserved and new request is appended
      expect(rows[3].request_id).toBe('request-1');
      expect(rows[4].request_id).toBe(request.request_id);
    });

    it('transition preserves non-object rows verbatim (null, number, array)', async () => {
      await writeFile(storePath, JSON.stringify([null, 42, [1, 2, 3], pending()]), 'utf8');
      const originalBytes = await readFile(storePath, 'utf8');

      await expect(transitionDispatchRequest(teamName, 'request-1', 'pending', 'notified', {}, cwd))
        .resolves.toMatchObject({ request_id: 'request-1', status: 'notified' });

      const rows = await storedRows();
      // Non-object rows must be preserved verbatim at same positions
      expect(rows[0]).toBeNull();
      expect(rows[1]).toBe(42);
      expect(rows[2]).toEqual([1, 2, 3]);
      // The request should have been transitioned
      expect(rows[3].request_id).toBe('request-1');
      expect(rows[3].status).toBe('notified');
    });
  });

  describe('lock', () => {
    it('does not steal the lock from a live holder, however old the lock is', async () => {
      process.env.OMC_TEAM_DISPATCH_LOCK_TIMEOUT_MS = '10000';
      await enqueueDispatchRequest(teamName, { kind: 'nudge', to_worker: 'worker-1', trigger_message: 'seed' }, cwd);

      let releaseHolder!: () => void;
      const holderInside = new Promise<void>((entered) => {
        readHold.current = {
          path: storePath,
          entered,
          release: new Promise<void>((resolve) => { releaseHolder = resolve; }),
        };
      });
      const holder = enqueueDispatchRequest(teamName, { kind: 'nudge', to_worker: 'worker-1', trigger_message: 'holder' }, cwd);
      await holderInside;

      const tenMinutesAgo = new Date(Date.now() - 10 * 60 * 1000);
      for (const entry of await readdir(dispatchDir)) {
        if (entry !== 'requests.json') await utimes(join(dispatchDir, entry), tenMinutesAgo, tenMinutesAgo);
      }

      let contenderSettled = false;
      const contender = enqueueDispatchRequest(teamName, { kind: 'nudge', to_worker: 'worker-1', trigger_message: 'contender' }, cwd)
        .finally(() => { contenderSettled = true; });
      await new Promise((resolve) => setTimeout(resolve, 300));
      const contenderSettledWhileHeld = contenderSettled;
      releaseHolder();
      await Promise.all([holder, contender]);

      expect(contenderSettledWhileHeld).toBe(false);
      expect((await storedRows()).map((row) => row.trigger_message)).toEqual(['seed', 'holder', 'contender']);
    });

    it('reclaims both locks a dead writer of this version left behind', async () => {
      const lockPath = join(dispatchDir, 'requests.lock');
      const legacyLockDir = join(dispatchDir, '.lock');
      const deadHolder = { pid: 2_147_483_647, process_started_at: deadProcessStart, nonce: 'dead-holder' };
      await writeFile(lockPath, JSON.stringify({
        schema_version: 1, ...deadHolder, created_at: new Date().toISOString(),
      }), 'utf8');
      await mkdir(legacyLockDir);
      await writeFile(join(legacyLockDir, 'owner'), JSON.stringify(deadHolder), 'utf8');

      await enqueueDispatchRequest(teamName, { kind: 'nudge', to_worker: 'worker-1', trigger_message: 'after crash' }, cwd);

      expect((await storedRows()).map((row) => row.trigger_message)).toEqual(['after crash']);
      expect(existsSync(lockPath)).toBe(false);
      expect(existsSync(legacyLockDir)).toBe(false);
    });

    it('waits for a directory lock held by an older version instead of losing its update', async () => {
      process.env.OMC_TEAM_DISPATCH_LOCK_TIMEOUT_MS = '10000';
      await enqueueDispatchRequest(teamName, { kind: 'nudge', to_worker: 'worker-1', trigger_message: 'seed' }, cwd);
      const legacyLockDir = join(dispatchDir, '.lock');
      await mkdir(legacyLockDir);
      await writeFile(join(legacyLockDir, 'owner'), '12345.1.abc', 'utf8');
      const oldWriterSnapshot = await storedRows();

      let newWriterSettled = false;
      const newWriter = enqueueDispatchRequest(teamName, { kind: 'nudge', to_worker: 'worker-1', trigger_message: 'new writer' }, cwd)
        .finally(() => { newWriterSettled = true; });
      await new Promise((resolve) => setTimeout(resolve, 300));
      const settledWhileOldWriterHeld = newWriterSettled;
      await writeFile(storePath, JSON.stringify([
        ...oldWriterSnapshot,
        pending({ request_id: 'old-writer', trigger_message: 'old writer' }),
      ]), 'utf8');
      await rm(legacyLockDir, { recursive: true, force: true });
      await newWriter;

      expect((await storedRows()).map((row) => row.trigger_message)).toEqual(['seed', 'old writer', 'new writer']);
      expect(settledWhileOldWriterHeld).toBe(false);
    });

    it('reclaims a directory lock an older version abandoned past its stale window', async () => {
      const legacyLockDir = join(dispatchDir, '.lock');
      await mkdir(legacyLockDir);
      await writeFile(join(legacyLockDir, 'owner'), '12345.1.abc', 'utf8');
      const sixMinutesAgo = new Date(Date.now() - 6 * 60 * 1000);
      await utimes(legacyLockDir, sixMinutesAgo, sixMinutesAgo);

      await enqueueDispatchRequest(teamName, { kind: 'nudge', to_worker: 'worker-1', trigger_message: 'after upgrade' }, cwd);

      expect((await storedRows()).map((row) => row.trigger_message)).toEqual(['after upgrade']);
      expect(existsSync(legacyLockDir)).toBe(false);
    });

    it('reports a committed enqueue as committed when releasing the directory lock fails', async () => {
      rmFailure.path = join(dispatchDir, '.lock');

      const result = await enqueueDispatchRequest(teamName, { kind: 'nudge', to_worker: 'worker-1', trigger_message: 'committed' }, cwd);

      expect(result.deduped).toBe(false);
      expect((await storedRows()).map((row) => row.trigger_message)).toEqual(['committed']);
    });

    it('times out on requests.lock held by a live writer and leaves the holder and the store alone', async () => {
      await enqueueDispatchRequest(teamName, { kind: 'nudge', to_worker: 'worker-1', trigger_message: 'seed' }, cwd);
      let releaseHolder!: () => void;
      const holderInside = new Promise<void>((entered) => {
        readHold.current = {
          path: storePath,
          entered,
          release: new Promise<void>((resolve) => { releaseHolder = resolve; }),
        };
      });
      const holder = enqueueDispatchRequest(teamName, { kind: 'nudge', to_worker: 'worker-1', trigger_message: 'holder' }, cwd);
      await holderInside;
      const holderLock = await readFile(join(dispatchDir, 'requests.lock'), 'utf8');

      const contender = enqueueDispatchRequest(teamName, { kind: 'nudge', to_worker: 'worker-1', trigger_message: 'contender' }, cwd);
      await expect(contender).rejects.toBeInstanceOf(DispatchLockTimeoutError);
      await expect(contender).rejects.toThrow(/Timed out acquiring dispatch lock for integrity-team after 1000ms/);

      await expect(readFile(join(dispatchDir, 'requests.lock'), 'utf8')).resolves.toBe(holderLock);
      expect(existsSync(join(dispatchDir, '.lock'))).toBe(true);
      releaseHolder();
      await holder;
      expect((await storedRows()).map((row) => row.trigger_message)).toEqual(['seed', 'holder']);
    });

    it('times out on a directory lock an older version holds and releases requests.lock it acquired', async () => {
      await enqueueDispatchRequest(teamName, { kind: 'nudge', to_worker: 'worker-1', trigger_message: 'seed' }, cwd);
      const seeded = await readFile(storePath, 'utf8');
      const legacyLockDir = join(dispatchDir, '.lock');
      await mkdir(legacyLockDir);
      await writeFile(join(legacyLockDir, 'owner'), '12345.1.abc', 'utf8');

      const contender = enqueueDispatchRequest(teamName, { kind: 'nudge', to_worker: 'worker-1', trigger_message: 'contender' }, cwd);
      await expect(contender).rejects.toBeInstanceOf(DispatchLockTimeoutError);
      await expect(contender).rejects.toThrow(/Timed out acquiring dispatch lock for integrity-team after 1000ms/);

      await expect(readFile(storePath, 'utf8')).resolves.toBe(seeded);
      await expect(readFile(join(legacyLockDir, 'owner'), 'utf8')).resolves.toBe('12345.1.abc');
      expect(existsSync(join(dispatchDir, 'requests.lock'))).toBe(false);
    });
  });

  describe('writes leave the rows they do not modify as stored', () => {
    it('enqueue and transition do not rewrite other rows', async () => {
      const foreignRow: Record<string, unknown> = { ...pending({ request_id: 'foreign-1' }), team_name: 'foreign-team' };
      const unknownStatusRow: Record<string, unknown> = { ...pending({ request_id: 'status-1' }), status: 'delivered_v2' };
      await writeFile(storePath, JSON.stringify([foreignRow, unknownStatusRow, pending()]), 'utf8');

      await enqueueDispatchRequest(teamName, { kind: 'nudge', to_worker: 'worker-2', trigger_message: 'ping' }, cwd);
      await transitionDispatchRequest(teamName, 'request-1', 'pending', 'notified', {}, cwd);

      const rows = await storedRows();
      expect(rows).toHaveLength(4);
      expect(rows[0]).toEqual(foreignRow);
      expect(rows[1]).toEqual(unknownStatusRow);
      expect(rows[2]).toMatchObject({ request_id: 'request-1', status: 'notified' });
    });

    it('enqueue stores mailbox text trimmed, so the strict reader accepts the row', async () => {
      const { request } = await enqueueDispatchRequest(teamName, {
        kind: 'mailbox', to_worker: 'worker-1', message_id: ' msg-1 ', trigger_message: 'Check your mailbox\n',
      }, cwd);

      await expect(readDispatchRequestStrict(teamName, request.request_id, cwd)).resolves.toMatchObject({
        kind: 'valid',
        request: { message_id: 'msg-1', trigger_message: 'Check your mailbox' },
      });
    });

    it('enqueue refuses a worker_index that the strict reader rejects', async () => {
      await expect(enqueueDispatchRequest(teamName, {
        kind: 'mailbox', to_worker: 'worker-1', worker_index: -1, message_id: 'msg-1', trigger_message: 'Check your mailbox.',
      }, cwd)).rejects.toThrow(/worker_index/);

      expect(existsSync(storePath)).toBe(false);
    });

    it('a repeated transition keeps the first notified and failed timestamps', async () => {
      await writeFile(storePath, JSON.stringify([
        pending({ request_id: 'notified-1', status: 'notified', notified_at: '2026-07-13T00:01:00.000Z' }),
        pending({ request_id: 'failed-1', status: 'failed', failed_at: '2026-07-13T00:03:00.000Z' }),
      ]), 'utf8');

      await transitionDispatchRequest(teamName, 'notified-1', 'notified', 'notified', {}, cwd);
      await transitionDispatchRequest(teamName, 'failed-1', 'failed', 'failed', {}, cwd);

      const rows = await storedRows();
      expect(rows[0]).toMatchObject({ status: 'notified', notified_at: '2026-07-13T00:01:00.000Z' });
      expect(rows[1]).toMatchObject({ status: 'failed', failed_at: '2026-07-13T00:03:00.000Z' });
    });

    it('a transition whose from-status does not match returns null and leaves the store unchanged', async () => {
      await writeFile(storePath, JSON.stringify([
        pending({ request_id: 'delivered-1', status: 'delivered', delivered_at: '2026-07-13T00:02:00.000Z' }),
      ]), 'utf8');
      const before = await readFile(storePath, 'utf8');

      await expect(transitionDispatchRequest(teamName, 'delivered-1', 'pending', 'delivered', {}, cwd)).resolves.toBeNull();
      await expect(readFile(storePath, 'utf8')).resolves.toBe(before);
    });

    it('a transition refuses a foreign-team or unknown-status row and leaves it as stored', async () => {
      const foreignRow: Record<string, unknown> = { ...pending({ request_id: 'foreign-1' }), team_name: 'foreign-team' };
      const unknownStatusRow: Record<string, unknown> = { ...pending({ request_id: 'status-1' }), status: 'delivered_v2' };
      await writeFile(storePath, JSON.stringify([foreignRow, unknownStatusRow, pending()]), 'utf8');

      await expect(transitionDispatchRequest(teamName, 'foreign-1', 'pending', 'notified', {}, cwd)).resolves.toBeNull();
      await expect(transitionDispatchRequest(teamName, 'status-1', 'pending', 'notified', {}, cwd)).resolves.toBeNull();

      const rows = await storedRows();
      expect(rows[0]).toEqual(foreignRow);
      expect(rows[1]).toEqual(unknownStatusRow);
      await expect(transitionDispatchRequest(teamName, 'request-1', 'pending', 'notified', {}, cwd))
        .resolves.toMatchObject({ request_id: 'request-1', status: 'notified' });
    });

    it('a stored row without request_id gets a stable id once a write persists the store', async () => {
      const legacyRow = { kind: 'nudge', team_name: teamName, to_worker: 'worker-1', trigger_message: 'Legacy work.' };
      await writeFile(storePath, JSON.stringify([legacyRow]), 'utf8');

      await enqueueDispatchRequest(teamName, { kind: 'nudge', to_worker: 'worker-2', trigger_message: 'ping' }, cwd);

      const rows = await storedRows();
      expect(typeof rows[0].request_id).toBe('string');
      expect(rows[0].request_id).not.toBe('');
      // A nudge row is never strict-valid (the strict reader accepts only mailbox rows), so the stable id is checked by a transition.
      await expect(transitionDispatchRequest(teamName, rows[0].request_id as string, 'pending', 'notified', {}, cwd))
        .resolves.toMatchObject({ request_id: rows[0].request_id, status: 'notified' });
    });
  });

  describe('retargetPendingMailboxRequest', () => {
    const expected = {
      request_id: 'request-1',
      last_reason: 'trust_prompt_pending',
      updated_at: timestamp,
      pane_id: '%1',
    };

    it('moves an unchanged pending mailbox request to the new pane and keeps its reason and time', async () => {
      const other = pending({ request_id: 'other-1' });
      await writeFile(storePath, JSON.stringify([pendingMailbox(), other]), 'utf8');

      await expect(retargetPendingMailboxRequest(teamName, expected, '%2', cwd)).resolves.toBe(true);

      const rows = await storedRows();
      expect(rows[0]).toMatchObject({
        request_id: 'request-1',
        status: 'pending',
        pane_id: '%2',
        last_reason: 'trust_prompt_pending',
        updated_at: timestamp,
      });
      expect(rows[1]).toEqual(other);
      await expect(readDispatchRequestStrict(teamName, 'request-1', cwd)).resolves.toMatchObject({
        kind: 'valid',
        request: { pane_id: '%2' },
      });
    });

    it.each([
      ['the status is notified', { status: 'notified' as const }],
      ['the last_reason changed', { last_reason: 'choice_dialog_open' }],
      ['the updated_at changed', { updated_at: '2026-07-13T00:05:00.000Z' }],
      ['the pane_id changed', { pane_id: '%9' }],
      ['the kind is not mailbox', { kind: 'nudge' as const }],
    ])('leaves the store unchanged when %s', async (_label, change) => {
      await writeFile(storePath, JSON.stringify([pendingMailbox(change)]), 'utf8');
      const before = await readFile(storePath, 'utf8');

      await expect(retargetPendingMailboxRequest(teamName, expected, '%2', cwd)).resolves.toBe(false);

      await expect(readFile(storePath, 'utf8')).resolves.toBe(before);
    });

    it('returns false when the request already points at that pane', async () => {
      await writeFile(storePath, JSON.stringify([pendingMailbox()]), 'utf8');
      const before = await readFile(storePath, 'utf8');

      await expect(retargetPendingMailboxRequest(teamName, expected, '%1', cwd)).resolves.toBe(false);

      await expect(readFile(storePath, 'utf8')).resolves.toBe(before);
    });

    it('returns false for a blank pane id or a missing store', async () => {
      await expect(retargetPendingMailboxRequest(teamName, expected, '  ', cwd)).resolves.toBe(false);
      await expect(retargetPendingMailboxRequest(teamName, expected, '%2', cwd)).resolves.toBe(false);
      expect(existsSync(storePath)).toBe(false);
    });
  });
});
