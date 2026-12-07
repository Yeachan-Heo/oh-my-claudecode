/* global setTimeout */
/**
 * Tests of the exits of the request admission at the call sites in hooks/jev-compaction.mjs: a request
 * admitted under OMC_JEV_MAX_RPM that does not go out (its deadline has passed, its timeout is under 500 ms,
 * or a failure came before the fetch) gives its slot of the process cap and of the minute back, and a request
 * that goes out keeps it. The minute files are the in-memory files of the harness (`run.files`).
 *
 * The exits are reached with an injected statement in a copy of the module (moduleCopy), which waits for the
 * time the exit needs or throws where the body of one kind of request is built. The count of the admissions a
 * statement holds back is kept in globalThis, as the exception tests of the usage switch do. The admission and
 * its give-back as such are tested in jev-compaction-rpm-release.test.mjs.
 */

import { describe, expect, it } from 'vitest';

import { ACTIVE_ENV, assistantRow, compactOnce, compactRecord, filler, frozen, hostUsage, moduleCopy, ownerRow, pastedTag, until, withRows } from './jev-compaction-tail-harness.mjs';

const MAX_RPM = { OMC_JEV_MAX_RPM: '100' };
const SECOND_ROUND = { ...ACTIVE_ENV, ...MAX_RPM, OMC_JEV_COMPACT_BLOCKS: 'active', OMC_JEV_COMPACT_TARGET_PERCENT: '55' };
const high = hostUsage(190000);
const RUN_MS = 60_000;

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
  // is no failure of the endpoint.
  it.each([
    ['scoring', 'results', { ...ACTIVE_ENV, ...MAX_RPM }, session],
    ['pastes', 'fragment', { ...ACTIVE_ENV, ...MAX_RPM, OMC_JEV_COMPACT_PASTES: 'active' }, pastesConversation],
    ['blocks', 'blocks', SECOND_ROUND, session],
    ['second round', 'items', SECOND_ROUND, session],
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
      '\n  globalThis.jevRpmPastesAdmitted = (globalThis.jevRpmPastesAdmitted ?? 0) + 1;\n  await new Promise((resolve) => setTimeout(resolve, Math.max(0, deadline - Date.now())));',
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
      '\n    globalThis.jevRpmSeriesAdmitted = (globalThis.jevRpmSeriesAdmitted ?? 0) + 1;\n    await new Promise((resolve) => setTimeout(resolve, Math.max(0, deadline - Date.now())));',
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
      '\n        if (!admission.skip) { globalThis.jevRpmBlocksAdmitted = (globalThis.jevRpmBlocksAdmitted ?? 0) + 1; await new Promise((resolve) => setTimeout(resolve, Math.max(0, opts.deadline - Date.now() - 300))); }',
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
      '\n      if (!admission.skip) { globalThis.jevRpmTiesAdmitted = (globalThis.jevRpmTiesAdmitted ?? 0) + 1; await new Promise((resolve) => setTimeout(resolve, Math.max(0, ctx.deadline - Date.now() - 300))); }',
    );
    const run = await compactOnce(session(), { env: SECOND_ROUND, mod, usage: high });
    const held = globalThis.jevRpmTiesAdmitted;
    expect(held).toBeGreaterThan(0);
    expect(run.calls.fetch.filter((c) => c.body.state?.items)).toHaveLength(0);
    await until(() => releasesOf(run).length === held);
    expect(releasesOf(run)).toHaveLength(held);
    expect(grantsOf(run)).toHaveLength(run.calls.fetch.length + held);
  }, RUN_MS);
});
