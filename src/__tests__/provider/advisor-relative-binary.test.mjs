/* global process */
// provider-advisor with a relative claude path: the path is chosen in the caller's working directory, so it must be
// resolved there before the consultation runs in its temporary directory. A fake `claude` (no network, no real key).
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { fakeAdvisorClaude, runAdvisor } from './_advisor-helpers.mjs';
import { makeTmp } from './_helpers.mjs';

describe.skipIf(process.platform === 'win32')('provider advisor with a relative claude binary', () => {
  let tmp;
  let TMP;
  let JOURNAL;
  let PROJECT;
  let n = 0;

  beforeAll(() => {
    tmp = makeTmp('provider-advisor-relbin-');
    TMP = tmp.dir;
    JOURNAL = join(TMP, 'data', 'advisor.jsonl');
    PROJECT = join(TMP, 'project');
    mkdirSync(join(PROJECT, 'bin'), { recursive: true });
    const bin = join(PROJECT, 'bin', 'claude');
    writeFileSync(bin, readFileSync(fakeAdvisorClaude(TMP)), { mode: 0o755 });
    chmodSync(bin, 0o755);
  });
  afterAll(() => tmp.cleanup());

  const run = (env) => runAdvisor({
    env: { HOME: TMP, PATH: process.env.PATH, OMC_PROVIDER_ADVISOR_LOG_FILE: JOURNAL, ...env },
    argv: ['Why does the test fail? context: a.go:12'],
    fakeOut: join(TMP, `w${++n}`),
    cwd: PROJECT,
  });

  it('OMC_PROVIDER_ADVISOR_CLAUDE_BIN=bin/claude is found in the caller directory and the consultation runs it', () => {
    const r = run({ OMC_PROVIDER_ADVISOR_CLAUDE_BIN: 'bin/claude' });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/STUB-ANSWER: confirm/);
    expect(r.called).toBe(true);
  });

  it('a relative PATH entry (bin) with no variable: the claude in the caller directory runs', () => {
    const r = run({ PATH: `bin:${process.env.PATH}` });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/STUB-ANSWER: confirm/);
    expect(r.called).toBe(true);
  });
});
