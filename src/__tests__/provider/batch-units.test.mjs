/* global process */
// Batch engine units without the network: the plan's target rules and the write of one target when the filesystem has no
// hard links. The CLI tests in batch-anthropic.test.mjs cover the same engine end to end.
import { afterEach, describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const plan = require('../../../scripts/provider/lib/batch-plan.cjs');
const engine = require('../../../scripts/provider/lib/batch-engine.cjs');

const planOf = (targets) => ({
  version: 1,
  model: 'claude-test-model',
  maxOutputTokens: 1024,
  maxCostUsd: 1,
  items: targets.map((target, index) => ({ id: `i${index}`, source: 'a.md', target })),
});

// Runs fn with process.platform replaced, so the platform-dependent rules are checked on any CI runner.
function onPlatform(platform, fn) {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform });
  try {
    return fn();
  } finally {
    Object.defineProperty(process, 'platform', original);
  }
}

describe('batch plan: targets that the file system would collide', () => {
  it('refuses a target that is a directory of another target, in either order', () => {
    expect(() => plan.validatePlan(planOf(['out/api', 'out/api/index.md']))).toThrow(/one inside the other/);
    expect(() => plan.validatePlan(planOf(['out/api/index.md', 'out/api']))).toThrow(/one inside the other/);
  });

  it('keeps targets that only share a name prefix', () => {
    expect(() => plan.validatePlan(planOf(['out/api', 'out/api-docs.md']))).not.toThrow();
  });

  it('still refuses an exact duplicate', () => {
    expect(() => plan.validatePlan(planOf(['out/a.md', 'out/a.md']))).toThrow(/used by another item/);
  });

  it('refuses targets that differ only in case on darwin and win32', () => {
    for (const platform of ['darwin', 'win32']) {
      onPlatform(platform, () => {
        expect(() => plan.validatePlan(planOf(['Out/A.md', 'out/a.md'])), platform).toThrow(/only in case/);
      });
    }
  });

  it('keeps case-distinct targets on linux, where the file system tells them apart', () => {
    onPlatform('linux', () => {
      expect(() => plan.validatePlan(planOf(['Out/A.md', 'out/a.md']))).not.toThrow();
    });
  });
});

describe('batch engine: writing one target without hard links', () => {
  let dir;
  const realLink = fs.linkSync;

  afterEach(() => {
    fs.linkSync = realLink;
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it.each(['EPERM', 'EISDIR'])('writes the answer once through an exclusive create when linkSync fails with %s, never overwrites it, and leaves no temporary file', (code) => {
    dir = mkdtempSync(join(tmpdir(), 'batch-link-fallback-'));
    fs.linkSync = () => {
      const error = new Error(`${code}: operation not permitted`);
      error.code = code;
      throw error;
    };
    expect(engine.writeTarget(dir, 'out/f.md', 'FIRST')).toBeNull();
    expect(readFileSync(join(dir, 'out/f.md'), 'utf8')).toBe('FIRST');

    const second = engine.writeTarget(dir, 'out/f.md', 'SECOND');
    expect(second).toMatchObject({ holdReason: 'target-conflict' });
    expect(readFileSync(join(dir, 'out/f.md'), 'utf8')).toBe('FIRST');
    expect(readdirSync(join(dir, 'out'))).toEqual(['f.md']);
  });
});
