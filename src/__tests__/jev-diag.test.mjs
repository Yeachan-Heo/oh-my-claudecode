/* global process */
/**
 * Tests for the opt-in diagnostic log (OMC_JEV_DIAG=1): diag() and
 * diagEnabled() in scripts/lib/jev-breaker.mjs write one JSON row to
 * diag.jsonl in the Jev log directory, and scripts/jev-resolve.mjs writes its
 * rows for held-back, failed and sent requests. With the switch unset nothing
 * is written and the rest of the log is unchanged.
 *
 * .mjs so vitest picks it up without tsc typechecking the untyped scripts.
 */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import { diag, diagEnabled } from '../../scripts/lib/jev-breaker.mjs';
import { resolveRequest } from '../../scripts/jev-resolve.mjs';

const tmp = mkdtempSync(join(tmpdir(), 'jev-diag-test-'));
afterAll(() => {
  rmSync(tmp, { recursive: true, force: true, maxRetries: 60, retryDelay: 250 });
});

let caseCount = 0;
function freshDir() {
  caseCount += 1;
  const dir = join(tmp, 'case-' + caseCount);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function rowsOf(path) {
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

const QUESTIONS = { route: { type: 'choice', criteria: { haiku: 'simple', sonnet: 'standard', opus: 'complex' } } };
const REQUEST = { point: 'model-routing', state: { prompt: 'hi' }, questions: QUESTIONS, heuristic: 'sonnet' };
const okFetch = async () => ({ ok: true, status: 200, json: async () => ({ answers: { route: { type: 'choice', choice: 'opus' } } }) });
const serverErrorFetch = async () => ({ ok: false, status: 500, headers: new Map() });

function envFor(dir, overrides = {}) {
  return { TYPESAFE_API_KEY: 'test-key', OMC_JEV: 'model-routing', OMC_JEV_LOG_DIR: dir, ...overrides };
}

describe('diagEnabled', () => {
  it.each([
    [{ OMC_JEV_DIAG: '1' }, true],
    [{ OMC_JEV_DIAG: ' 1 ' }, true],
    [{}, false],
    [{ OMC_JEV_DIAG: '' }, false],
    [{ OMC_JEV_DIAG: '0' }, false],
    [{ OMC_JEV_DIAG: 'true' }, false],
    [{ OMC_JEV_DIAG: '2' }, false],
  ])('is true only for the value 1: %j', (env, expected) => {
    expect(diagEnabled(env)).toBe(expected);
  });
});

describe('diag writer', () => {
  it('writes nothing and creates no directory without the switch', () => {
    const logs = join(freshDir(), 'logs');
    diag({}, logs, { point: 'model-routing', event: 'sent' });
    diag({ OMC_JEV_DIAG: '0' }, logs, { point: 'model-routing', event: 'sent' });
    expect(existsSync(logs)).toBe(false);
  });

  it('appends one JSON row with a timestamp per call with the switch', () => {
    const logs = freshDir();
    diag({ OMC_JEV_DIAG: '1' }, logs, { point: 'model-routing', event: 'sent' });
    diag({ OMC_JEV_DIAG: '1' }, logs, { point: 'model-routing', event: 'failure' });
    expect(readdirSync(logs)).toEqual(['diag.jsonl']);
    const rows = rowsOf(join(logs, 'diag.jsonl'));
    expect(rows.map((row) => row.event)).toEqual(['sent', 'failure']);
    expect(rows[0].point).toBe('model-routing');
    expect(new Date(rows[0].ts).toISOString()).toBe(rows[0].ts);
  });

  it('creates a missing log directory with the switch', () => {
    const logs = join(freshDir(), 'a', 'b');
    diag({ OMC_JEV_DIAG: '1' }, logs, { event: 'sent' });
    expect(rowsOf(join(logs, 'diag.jsonl'))).toHaveLength(1);
  });

  it.skipIf(process.platform === 'win32')('creates diag.jsonl with mode 0600', () => {
    const logs = freshDir();
    diag({ OMC_JEV_DIAG: '1' }, logs, { event: 'sent' });
    expect(statSync(join(logs, 'diag.jsonl')).mode & 0o777).toBe(0o600);
  });

  it('calls the rotation callback with the diag.jsonl path before the append', () => {
    const logs = freshDir();
    const rotated = [];
    diag({ OMC_JEV_DIAG: '1' }, logs, { event: 'sent' }, (path) => rotated.push(path));
    expect(rotated).toEqual([join(logs, 'diag.jsonl')]);
    expect(rowsOf(join(logs, 'diag.jsonl'))).toHaveLength(1);
  });

  it('does not call the rotation callback without the switch', () => {
    const rotated = [];
    diag({}, freshDir(), { event: 'sent' }, (path) => rotated.push(path));
    expect(rotated).toEqual([]);
  });

  it('never throws, whatever the failure', () => {
    const dir = freshDir();
    const on = { OMC_JEV_DIAG: '1' };
    const asFile = join(dir, 'a-file');
    writeFileSync(asFile, 'x');
    const asDir = join(dir, 'a-dir');
    mkdirSync(join(asDir, 'diag.jsonl'), { recursive: true });

    expect(() => diag(on, undefined, { event: 'sent' })).not.toThrow();
    expect(() => diag(on, asFile, { event: 'sent' })).not.toThrow();
    expect(() => diag(on, asDir, { event: 'sent' })).not.toThrow();
    expect(() => diag(on, dir, { event: 'sent', n: 1n })).not.toThrow();
    expect(() => diag(on, dir, { event: 'sent' }, () => {
      throw new Error('rotation failed');
    })).not.toThrow();
    expect(existsSync(join(dir, 'diag.jsonl'))).toBe(false);
  });
});

describe('resolveRequest diagnostic rows', () => {
  it('writes a sent row to diag.jsonl with the switch and leaves the shadow log as before', async () => {
    const dir = freshDir();
    const result = await resolveRequest(REQUEST, envFor(dir, { OMC_JEV_DIAG: '1' }), okFetch);
    expect(result.answer).not.toBeNull();
    const rows = rowsOf(join(dir, 'diag.jsonl'));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ point: 'model-routing', event: 'sent' });
    expect(typeof rows[0].durationMs).toBe('number');
    expect(rowsOf(join(dir, 'shadow.jsonl'))).toHaveLength(1);
  });

  it('writes no diag.jsonl without the switch', async () => {
    const dir = freshDir();
    await resolveRequest(REQUEST, envFor(dir), okFetch);
    await resolveRequest(REQUEST, envFor(dir, { OMC_JEV_DIAG: '0' }), serverErrorFetch);
    expect(readdirSync(dir).sort()).toEqual(['shadow.jsonl']);
  });

  it('writes a failure row with the HTTP status and the breaker end, then a skip row while it is open', async () => {
    const dir = freshDir();
    const env = envFor(dir, { OMC_JEV_DIAG: '1', OMC_JEV_BREAKER: '1', OMC_JEV_BREAKER_DIR: freshDir() });
    await resolveRequest(REQUEST, env, serverErrorFetch);
    await resolveRequest(REQUEST, env, okFetch);
    const [failure, skip] = rowsOf(join(dir, 'diag.jsonl'));
    expect(failure).toMatchObject({ point: 'model-routing', event: 'failure', error: { status: 500, kind: 'http-500' } });
    expect(typeof failure.breaker_until).toBe('string');
    expect(skip).toMatchObject({ point: 'model-routing', event: 'skip-circuit-open' });
  });

  it('never affects the request when the diagnostic row cannot be written', async () => {
    const dir = freshDir();
    mkdirSync(join(dir, 'diag.jsonl'));
    const result = await resolveRequest(REQUEST, envFor(dir, { OMC_JEV_DIAG: '1' }), okFetch);
    expect(result.answer).not.toBeNull();
    expect(rowsOf(join(dir, 'shadow.jsonl'))).toHaveLength(1);
  });
});
