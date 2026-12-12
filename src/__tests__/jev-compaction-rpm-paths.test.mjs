/**
 * Tests of the exits of the request admission at the call sites in hooks/jev-compaction.mjs: a request
 * admitted under OMC_JEV_MAX_RPM that does not go out (its deadline has passed, its timeout is under 500 ms,
 * or a failure came before the fetch) gives its slot of the process cap and of the minute back, and a request
 * that goes out keeps it, also one that got an HTTP 500 or an answer that shows a redirect after it was sent. The minute files are the in-memory
 * files of the harness (`run.files`).
 *
 * The exits are reached with an injected statement in a copy of the module (moduleCopy). The statement waits
 * until the clock has passed the point the exit needs, and reads the clock again after every timer: a timer may
 * fire a little before the clock reads its time, so an exit must not depend on one timer alone. Or the statement
 * throws where the body of one kind of request is built. The count of the admissions a statement holds back is
 * kept in globalThis, as the exception tests of the usage switch do. The admission and its give-back as such are
 * tested in jev-compaction-rpm-release.test.mjs.
 */

import { describe, expect, it } from 'vitest';

import { ACTIVE_ENV, assistantRow, compactOnce, compactRecord, filler, frozen, hostUsage, jev, moduleCopy, ownerRow, pastedTag, until, withRows } from './jev-compaction-tail-harness.mjs';

const MAX_RPM = { OMC_JEV_MAX_RPM: '100' };
// The shared breaker is on, so a request without a response would write its noresp- line: the check of that line means something then.
const BREAKER = { OMC_JEV_BREAKER: '1' };
const SECOND_ROUND = { ...ACTIVE_ENV, ...MAX_RPM, OMC_JEV_COMPACT_BLOCKS: 'active', OMC_JEV_COMPACT_TARGET_PERCENT: '55' };
const high = hostUsage(190000);
const RUN_MS = 60_000;
// Source of a wait for an injected statement: the clock is read after every timer, so the wait ends only once the clock has passed `at`.
const waitPast = (at) => `while (Date.now() <= ${at}) await new Promise((resolve) => setTimeout(resolve, 5));`;

// Forty steps, each with a block of level 1, 2 or 3 in its text, and a request of the user before every eighth step: a compaction with blocks
// and with a tie among the blocks of level 2 (the second round).
const session = () => {
  const rows = [{ role: 'user', text: 'Task: look at the notes and report.' }];
  for (let i = 1; i <= 40; i++) {
    if (i % 8 === 0) rows.push(ownerRow(`Request ${i} (LV2) ${filler(`ask${i}`, 900)}`), assistantRow(`Answer to the message ${i}.`));
    rows.push({ role: 'assistant', text: `Step ${i} note (${['', 'LV1', 'LV2', 'LV3'][i % 4]}) ${filler(`detail${i}`, 900)}`, toolUses: [{ tool_use_id: `t${i}`, tool: 'Bash', input: { command: `cat notes-${i}.txt` } }] });
    rows.push({ role: 'user', text: '', toolResults: [{ tool_use_id: `t${i}`, text: `RESULT-${i} ${'x'.repeat(5000)}`, isError: false }] });
  }
  rows.push(ownerRow('Good, now sum up the results.'), assistantRow('Summary: done.'));
  return frozen(rows);
};

const pastesConversation = () => withRows([ownerRow(`Please check the report below.\n\n${pastedTag(filler('alpha', 3000))}\n\nThanks.`), ownerRow('Next.')]);

/** The lines of the minute files of a run: a grant is `<token> <threshold>`, a give-back is `-<token> 0`. */
const rpmLines = (run) => [...run.files.entries()]
  .filter(([path]) => /\/rpm-\d+$/.test(path))
  .flatMap(([, text]) => String(text).split('\n').filter(Boolean));
const grantsOf = (run) => rpmLines(run).filter((line) => !line.startsWith('-'));
const releasesOf = (run) => rpmLines(run).filter((line) => line.startsWith('-'));
const tokensOf = (lines) => lines.map((line) => line.replace(/^-/, '').split(' ')[0]).sort();

describe('the exits of the call sites of the request admission', () => {
  it('a request that goes out keeps its slot: one grant per request sent, and no give-back', async () => {
    const run = await compactOnce(session(), { env: SECOND_ROUND, usage: high });
    expect(run.calls.fetch.length).toBeGreaterThan(1);
    expect(run.blockRequests().length).toBeGreaterThan(0);
    expect(releasesOf(run)).toEqual([]);
    expect(grantsOf(run)).toHaveLength(run.calls.fetch.length);
    expect(compactRecord(run)).not.toHaveProperty('local_error');
  }, RUN_MS);

  // A failure before the fetch: the body of the request is not built, so the request does not go out. The copy throws where the body is built,
  // for the requests of one kind (the state of the request names it). Every admission of that kind is given back, the error is recorded, and it
  // is no failure of the endpoint: the breaker is on, so a failure counted as one would write a noresp- line, and none is written.
  it.each([
    ['scoring', 'results', { ...ACTIVE_ENV, ...MAX_RPM, ...BREAKER }, session],
    ['pastes', 'fragment', { ...ACTIVE_ENV, ...MAX_RPM, OMC_JEV_COMPACT_PASTES: 'active', ...BREAKER }, pastesConversation],
    ['blocks', 'blocks', { ...SECOND_ROUND, ...BREAKER }, session],
    ['second round', 'items', { ...SECOND_ROUND, ...BREAKER }, session],
  ])('a failure before the fetch gives the admission back, with no endpoint failure (%s)', async (_kind, key, env, messages) => {
    globalThis.jevRpmBodyFailed = 0;
    const mod = await moduleCopy(
      'const requestBody = wellFormedBody({ model: cfg.model, state, questions });',
      `\n  if (state.${key}) { globalThis.jevRpmBodyFailed = (globalThis.jevRpmBodyFailed ?? 0) + 1; throw new Error('injected: the body is not built'); }`,
      true,
    );
    const run = await compactOnce(messages(), { env, mod, usage: high });
    const failed = globalThis.jevRpmBodyFailed;
    expect(failed).toBeGreaterThan(0);
    expect(run.calls.fetch.filter((c) => c.body.state?.[key])).toHaveLength(0);
    await until(() => releasesOf(run).length === failed);
    expect(releasesOf(run)).toHaveLength(failed);
    expect(grantsOf(run)).toHaveLength(run.calls.fetch.length + failed);
    expect(tokensOf(grantsOf(run))).toEqual(expect.arrayContaining(tokensOf(releasesOf(run))));
    const record = compactRecord(run);
    expect(record.local_error).toContain('injected: the body is not built');
    expect(record.failure).toBeUndefined();
    expect(mod.failedInRowOf()).toBe(0);
    expect([...run.files.keys()].filter((path) => /noresp-/.test(path))).toEqual([]);
  }, RUN_MS);

  it('a paste request whose deadline has passed before its send gives its admission back', async () => {
    globalThis.jevRpmPastesAdmitted = 0;
    const mod = await moduleCopy(
      'if (admission.skip) return { held: true };',
      `\n  globalThis.jevRpmPastesAdmitted = (globalThis.jevRpmPastesAdmitted ?? 0) + 1;\n  ${waitPast('deadline + 20')}`,
    );
    const run = await compactOnce(pastesConversation(), { env: { ...ACTIVE_ENV, ...MAX_RPM, OMC_JEV_COMPACT_PASTES: 'active' }, mod, usage: high });
    const held = globalThis.jevRpmPastesAdmitted;
    expect(held).toBeGreaterThan(0);
    expect(run.calls.fetch.filter((c) => c.body.state?.fragment)).toHaveLength(0);
    await until(() => releasesOf(run).length === held);
    expect(releasesOf(run)).toHaveLength(held);
    expect(grantsOf(run)).toHaveLength(run.calls.fetch.length + held);
  }, RUN_MS);

  it('a series request whose deadline has passed before its send gives its admission back and sends nothing', async () => {
    globalThis.jevRpmSeriesAdmitted = 0;
    const mod = await moduleCopy(
      'if (admission.skip) { held = admission.skip; break; }',
      `\n    globalThis.jevRpmSeriesAdmitted = (globalThis.jevRpmSeriesAdmitted ?? 0) + 1;\n    ${waitPast('deadline + 20')}`,
    );
    const run = await compactOnce(session(), { env: { ...ACTIVE_ENV, ...MAX_RPM }, mod, usage: high });
    const held = globalThis.jevRpmSeriesAdmitted;
    expect(held).toBeGreaterThan(0);
    expect(run.calls.fetch).toHaveLength(0);
    expect(compactRecord(run)).toMatchObject({ held: 'deadline' });
    await until(() => releasesOf(run).length === held);
    expect(releasesOf(run)).toHaveLength(held);
    expect(grantsOf(run)).toHaveLength(held);
  }, RUN_MS);

  it('a block request with less than 500 ms of its timeout left gives its admission back and is not sent', async () => {
    globalThis.jevRpmBlocksAdmitted = 0;
    const mod = await moduleCopy(
      'const admission = await admitRequest($, cfg, opts.deadline);',
      `\n        if (!admission.skip) { globalThis.jevRpmBlocksAdmitted = (globalThis.jevRpmBlocksAdmitted ?? 0) + 1; ${waitPast('opts.deadline - 300')} }`,
    );
    const run = await compactOnce(session(), { env: SECOND_ROUND, mod, usage: high });
    const held = globalThis.jevRpmBlocksAdmitted;
    expect(held).toBeGreaterThan(0);
    expect(run.blockRequests()).toHaveLength(0);
    await until(() => releasesOf(run).length === held);
    expect(releasesOf(run)).toHaveLength(held);
    expect(grantsOf(run)).toHaveLength(run.calls.fetch.length + held);
  }, RUN_MS);

  it('a second-round request with less than 500 ms of its timeout left gives its admission back and is not sent', async () => {
    globalThis.jevRpmTiesAdmitted = 0;
    const mod = await moduleCopy(
      'const admission = await admitRequest($, cfg, ctx.deadline);',
      `\n      if (!admission.skip) { globalThis.jevRpmTiesAdmitted = (globalThis.jevRpmTiesAdmitted ?? 0) + 1; ${waitPast('ctx.deadline - 300')} }`,
    );
    const run = await compactOnce(session(), { env: SECOND_ROUND, mod, usage: high });
    const held = globalThis.jevRpmTiesAdmitted;
    expect(held).toBeGreaterThan(0);
    expect(run.calls.fetch.filter((c) => c.body.state?.items)).toHaveLength(0);
    await until(() => releasesOf(run).length === held);
    expect(releasesOf(run)).toHaveLength(held);
    expect(grantsOf(run)).toHaveLength(run.calls.fetch.length + held);
  }, RUN_MS);

  // An HTTP 500 or an answer that shows a redirect comes after the request was sent: the request keeps its slot, for a scoring request and for a paste
  // request. The blocks and the second round take the same branch in their workers, but no case here sends them these answers.
  const HTTP_500 = () => ({ ok: false, status: 500, headers: {}, text: '' });
  const REDIRECTED = (body) => ({ ...jev(body), redirected: true });
  it.each([
    ['scoring, HTTP 500', session, { ...ACTIVE_ENV, ...MAX_RPM }, 'results', HTTP_500, (record) => expect(record.failure).toBeDefined()],
    ['pastes, HTTP 500', pastesConversation, { ...ACTIVE_ENV, ...MAX_RPM, OMC_JEV_COMPACT_PASTES: 'active' }, 'fragment', HTTP_500, (record) => expect(record.pastes.unanswered).toBeGreaterThan(0)],
    ['scoring, redirect', session, { ...ACTIVE_ENV, ...MAX_RPM }, 'results', REDIRECTED, (record) => expect(record.failure).toMatch(/^redirect(,redirect)*$/)],
    ['pastes, redirect', pastesConversation, { ...ACTIVE_ENV, ...MAX_RPM, OMC_JEV_COMPACT_PASTES: 'active' }, 'fragment', REDIRECTED, (record) => expect(record.pastes.unanswered).toBeGreaterThan(0)],
  ])('a request that got an HTTP 500 or a redirect after it was sent keeps its slot (%s): no give-back, one grant per request sent', async (_kind, messages, env, key, respond, recorded) => {
    const run = await compactOnce(messages(), { env, respond, usage: high });
    expect(run.calls.fetch.filter((c) => c.body.state?.[key])).not.toHaveLength(0);
    expect(releasesOf(run)).toEqual([]);
    expect(grantsOf(run)).toHaveLength(run.calls.fetch.length);
    expect(compactRecord(run)).not.toHaveProperty('local_error');
    recorded(compactRecord(run));
  }, RUN_MS);

  it('a give-back does not hold its caller: a release line that lands after the shared step gave up returns the handler near the deadline', async () => {
    globalThis.jevRpmPastesAdmitted = 0;
    globalThis.jevRpmPastesDeadline = 0;
    const mod = await moduleCopy(
      'if (admission.skip) return { held: true };',
      `\n  globalThis.jevRpmPastesAdmitted = (globalThis.jevRpmPastesAdmitted ?? 0) + 1;\n  globalThis.jevRpmPastesDeadline = deadline;\n  ${waitPast('deadline + 20')}`,
    );
    // The release line lands 4 s after its write starts, longer than the 3 s of the shared step: the step gives up on it, and no caller may wait for it.
    const delayWrite = (path, text) => (/\/rpm-\d+$/.test(path) && /(^|\n)-[^\n]* 0\n$/.test(text) ? 4000 : 0);
    const run = await compactOnce(pastesConversation(), { env: { ...ACTIVE_ENV, ...MAX_RPM, OMC_JEV_COMPACT_PASTES: 'active' }, mod, usage: high, delayWrite });
    const returned = Date.now();
    const held = globalThis.jevRpmPastesAdmitted;
    expect(held).toBeGreaterThan(0);
    expect(returned - globalThis.jevRpmPastesDeadline).toBeLessThan(1500);
    await until(() => releasesOf(run).length === held, 8000);
    expect(releasesOf(run)).toHaveLength(held);
    expect(run.calls.fetch.filter((c) => c.body.state?.fragment)).toHaveLength(0);
  }, RUN_MS);

  // The shared step refuses the request (the breaker is open, or the minute is full) and its answer comes after the deadline has passed. The refusal
  // does not win over the deadline: no request goes out, the decision falls back to the timeout, and the admission is given back. The refusal is set
  // up before the step (a breaker file that is open, or a minute file that is full); the clock is waited past the deadline after the step has answered,
  // so the refusal is in hand when the clock passes the deadline.
  it.each([
    ['breaker', { ...ACTIVE_ENV, ...BREAKER }, "await $.fs.write(cfg.shared.dir + '/breaker.json', JSON.stringify({ until: Date.now() + 60000, since: Date.now(), reason: 'no-response' }));"],
    ['minute', { ...ACTIVE_ENV, OMC_JEV_MAX_RPM: '1' }, "await $.fs.write(cfg.shared.dir + '/rpm-' + minuteKey(Date.now()), 'seed 1\\n');"],
  ])('a refusal of the shared step that comes after the deadline gives the deadline (%s)', async (_kind, env, refusal) => {
    const mod = await moduleCopy(
      'const admission = {};',
      `\n  ${refusal}`,
      true,
      [['const outcome = cfg.shared ? await sharedStep($, () => admitNow($, cfg.shared, deadline, admission), {}, Math.min(SHARED_OP_MS, deadline - Date.now())) : {};', `\n  ${waitPast('deadline + 20')}`, false]],
    );
    const run = await compactOnce(session(), { env, mod, usage: high });
    expect(run.calls.fetch).toHaveLength(0);
    expect(compactRecord(run)).toMatchObject({ result: 'fallback', reason: 'timeout', held: 'deadline' });
    expect(releasesOf(run)).toEqual([]);
    expect(await mod.blockedReasonOf(run.$, { maxRequests: 1 })).toBeUndefined();
  }, RUN_MS);
});
