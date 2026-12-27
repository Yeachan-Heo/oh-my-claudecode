/**
 * classifyWithRtk in scripts/lib/rtk-rewrite.mjs: the classification core of the rtk rewrite, without the OMC_RTK gate and without the
 * version probe. The rtk run is injected, so no rtk binary is needed.
 */

import { describe, expect, it } from 'vitest';
import { classifyWithRtk } from '../../scripts/lib/rtk-rewrite.mjs';

function fakeRun(result) {
  const calls = [];
  const run = (args, env) => {
    calls.push({ args, env });
    return result;
  };
  return { run, calls };
}

describe('classifyWithRtk', () => {
  it('returns the exit code and the printed rewrite of a rewritable command', () => {
    const { run, calls } = fakeRun({ status: 3, stdout: 'rtk git status\n' });
    expect(classifyWithRtk('git status', { run, env: {} })).toEqual({ code: 3, rewritten: 'rtk git status' });
    expect(calls).toHaveLength(1);
    expect(calls[0].args).toEqual(['rewrite', '--', 'git status']);
  });

  it('classifies without OMC_RTK in the environment', () => {
    const { run } = fakeRun({ status: 0, stdout: 'rtk ls -la\n' });
    expect(classifyWithRtk('ls -la', { run, env: {} }).code).toBe(0);
  });

  it('runs rtk once and never probes its version', () => {
    const { run, calls } = fakeRun({ status: 3, stdout: 'rtk git status\n' });
    classifyWithRtk('git status', { run, env: {} });
    expect(calls.map((call) => call.args[0])).toEqual(['rewrite']);
  });

  it('reports no rewrite for exit code 1 with empty output', () => {
    const { run } = fakeRun({ status: 1, stdout: '' });
    expect(classifyWithRtk('echo hi', { run, env: {} })).toEqual({ code: 1, rewritten: null });
  });

  it('reports no rewrite for exit code 3 with empty output', () => {
    const { run } = fakeRun({ status: 3, stdout: '\n' });
    expect(classifyWithRtk('git status', { run, env: {} })).toEqual({ code: 3, rewritten: null });
  });

  it('reports no code and no rewrite when rtk cannot run', () => {
    const { run } = fakeRun(null);
    expect(classifyWithRtk('git status', { run, env: {} })).toEqual({ code: null, rewritten: null });
  });
});
