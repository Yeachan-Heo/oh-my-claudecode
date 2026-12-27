/**
 * Local performance diagnosis: recipe planning and profile inspection.
 *
 * The library (scripts/lib/perf-profile.mjs) is exercised directly; the CLI
 * (scripts/perf-profile.mjs) is exercised as a child process so the exit codes
 * and the stdout/stderr split are checked as a caller sees them.
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

import { planRecipe, summarizeProfile } from '../../scripts/lib/perf-profile.mjs';

const SCRIPT = fileURLToPath(new URL('../../scripts/perf-profile.mjs', import.meta.url));
const SPEEDSCOPE_SCHEMA = 'https://www.speedscope.app/file-format-schema.json';
const SIXTEEN_MIB = 16 * 1024 * 1024;

const root = mkdtempSync(join(tmpdir(), 'omc-perf-profile-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

let fileCount = 0;
function writeInput(content) {
  mkdirSync(root, { recursive: true });
  const path = join(root, `input-${fileCount++}.json`);
  writeFileSync(path, content);
  return path;
}

function runCli(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
}

function speedscopeSampled(overrides = {}) {
  return {
    $schema: SPEEDSCOPE_SCHEMA,
    shared: { frames: [{ name: 'main' }, { name: 'parse' }, { name: 'hash' }] },
    profiles: [
      {
        type: 'sampled',
        name: 'main thread',
        unit: 'milliseconds',
        startValue: 0,
        endValue: 25,
        samples: [[0, 1], [0, 1], [0, 2]],
        weights: [10, 10, 5],
        ...overrides,
      },
    ],
  };
}

describe('summarizeProfile: speedscope sampled', () => {
  it('reports self and inclusive hotspots separately with the fixture values', () => {
    const result = summarizeProfile(speedscopeSampled(), { top: 15 });
    const [profile] = result.profiles;

    expect(result.format).toBe('speedscope');
    expect(profile.observed_weight_ms).toBe(25);
    expect(profile.self_hotspots).toEqual([
      { name: 'parse', self_ms: 20, inclusive_ms: 20 },
      { name: 'hash', self_ms: 5, inclusive_ms: 5 },
    ]);
    expect(profile.inclusive_hotspots).toEqual([
      { name: 'main', self_ms: 0, inclusive_ms: 25 },
      { name: 'parse', self_ms: 20, inclusive_ms: 20 },
      { name: 'hash', self_ms: 5, inclusive_ms: 5 },
    ]);
  });

  it('treats omitted sampled weights as one per sample', () => {
    const fixture = speedscopeSampled({ samples: [[0, 1], [0, 1]], endValue: 2 });
    delete fixture.profiles[0].weights;
    const result = summarizeProfile(fixture, { top: 15 });
    expect(result.profiles[0].observed_weight_ms).toBe(2);
    expect(result.profiles[0].self_hotspots[0]).toMatchObject({ name: 'parse', self_ms: 2 });
  });

  it('counts a recursive frame once per stack observation', () => {
    // Stack [main, main, parse]: main appears twice but is one observation.
    const result = summarizeProfile(
      speedscopeSampled({ samples: [[0, 0, 1]], weights: [10], endValue: 10 }),
      { top: 15 },
    );
    const main = result.profiles[0].inclusive_hotspots.find((row) => row.name === 'main');
    expect(main.inclusive_ms).toBe(10);
  });

  it('rejects a profile whose samples exceed its declared duration', () => {
    expect(() => summarizeProfile(speedscopeSampled({ endValue: 5 }), { top: 15 }))
      .toThrow(/exceed declared duration/);
  });

  it('rejects a profile with no positive-duration observations', () => {
    expect(() => summarizeProfile(speedscopeSampled({ samples: [], weights: [], endValue: 0 }), { top: 15 }))
      .toThrow(/no positive-duration observations/);
  });

  it('rejects an unsupported time unit instead of guessing a scale', () => {
    expect(() => summarizeProfile(speedscopeSampled({ unit: 'ticks' }), { top: 15 }))
      .toThrow(/unsupported time unit/);
  });

  it('reads evented profiles, keeping self and inclusive time distinct', () => {
    const profile = {
      $schema: SPEEDSCOPE_SCHEMA,
      shared: { frames: [{ name: 'a' }, { name: 'b' }] },
      profiles: [
        {
          type: 'evented',
          name: 'evented',
          unit: 'milliseconds',
          startValue: 0,
          endValue: 10,
          events: [
            { type: 'O', at: 2, frame: 0 },
            { type: 'O', at: 2, frame: 1 },
            { type: 'C', at: 5, frame: 1 },
            { type: 'C', at: 8, frame: 0 },
          ],
        },
      ],
    };
    const [observed] = summarizeProfile(profile, { top: 15 }).profiles;
    const a = observed.inclusive_hotspots.find((row) => row.name === 'a');
    const b = observed.self_hotspots.find((row) => row.name === 'b');
    expect(a).toEqual({ name: 'a', self_ms: 3, inclusive_ms: 6 });
    expect(b).toEqual({ name: 'b', self_ms: 3, inclusive_ms: 3 });
  });
});

describe('summarizeProfile: V8 CPU profile', () => {
  const cpuprofile = {
    nodes: [
      { id: 1, callFrame: { functionName: '(root)', url: '', lineNumber: -1 }, children: [2] },
      { id: 2, callFrame: { functionName: 'work', url: 'file:///app.js', lineNumber: 4 }, children: [] },
    ],
    startTime: 0,
    endTime: 15000,
    samples: [2, 2],
    timeDeltas: [10000, 5000],
  };

  it('converts microsecond time deltas to milliseconds, charging each sample the time to the next one', () => {
    const result = summarizeProfile(cpuprofile, { top: 15 });
    const [profile] = result.profiles;

    expect(result.format).toBe('v8-cpu');
    // The sample at 10 ms runs to the sample at 15 ms (5 ms). The interval from startTime to the first sample is not a stack.
    expect(profile.observed_weight_ms).toBe(5);
    expect(profile.self_hotspots).toEqual([
      { name: 'work', file: 'file:///app.js', line: 5, self_ms: 5, inclusive_ms: 5 },
    ]);
  });

  it('accepts a negative time delta and never moves a timestamp backwards', () => {
    const profile = { ...cpuprofile, samples: [2, 2, 2], timeDeltas: [10000, -3000, 5000], endTime: 20000 };
    const [observed] = summarizeProfile(profile, { top: 15 }).profiles;
    // Timestamps: 10 ms, 10 ms (the backward step is floored), 15 ms; the last sample runs to endTime (5 ms).
    expect(observed.observed_weight_ms).toBe(10);
    expect(observed.self_hotspots[0].self_ms).toBe(10);
  });

  it('accepts negative gaps whose raw timestamps fit the declared duration', () => {
    const profile = { ...cpuprofile, samples: [2, 2, 2], timeDeltas: [10000, -3000, 5000], endTime: 12000 };
    const [observed] = summarizeProfile(profile, { top: 15 }).profiles;
    // Raw times: 10 ms, 7 ms, 12 ms; projected times never move back: 10 ms, 10 ms, 12 ms.
    expect(observed.observed_weight_ms).toBe(2);
    expect(observed.self_hotspots[0].self_ms).toBe(2);
  });

  it('interns identical V8 call frames across call-tree nodes before ranking hotspots', () => {
    const sharedFrame = { functionName: 'sharedWork', url: 'file:///app.js', lineNumber: 9 };
    const profile = {
      nodes: [
        { id: 1, callFrame: { functionName: '(root)', url: '', lineNumber: -1 }, children: [2, 4, 6] },
        { id: 2, callFrame: { functionName: 'callerA', url: 'file:///app.js', lineNumber: 1 }, children: [3] },
        { id: 3, callFrame: sharedFrame, children: [] },
        { id: 4, callFrame: { functionName: 'callerB', url: 'file:///app.js', lineNumber: 2 }, children: [5] },
        { id: 5, callFrame: sharedFrame, children: [] },
        { id: 6, callFrame: { functionName: 'unrelatedHot', url: 'file:///app.js', lineNumber: 3 }, children: [] },
      ],
      startTime: 0,
      endTime: 72000,
      samples: [6, 3, 5, 1, 1],
      timeDeltas: [1000, 30000, 20000, 20000, 1000],
    };
    const [observed] = summarizeProfile(profile, { top: 1 }).profiles;
    expect(observed.self_hotspots).toEqual([
      { name: 'sharedWork', file: 'file:///app.js', line: 10, self_ms: 40, inclusive_ms: 40 },
    ]);
  });

  it('keeps V8 call frames from different scripts separate when interning', () => {
    const profile = {
      nodes: [
        { id: 1, callFrame: { functionName: '(root)', url: '', lineNumber: -1 }, children: [2, 4, 6] },
        { id: 2, callFrame: { functionName: 'callerA', url: '', lineNumber: 1 }, children: [3] },
        { id: 3, callFrame: { functionName: 'run', url: '', lineNumber: 9, columnNumber: 11, scriptId: '11' }, children: [] },
        { id: 4, callFrame: { functionName: 'callerB', url: '', lineNumber: 2 }, children: [5] },
        { id: 5, callFrame: { functionName: 'run', url: '', lineNumber: 9, columnNumber: 11, scriptId: '12' }, children: [] },
        { id: 6, callFrame: { functionName: 'otherHot', url: '', lineNumber: 3 }, children: [] },
      ],
      startTime: 0,
      endTime: 36000,
      samples: [6, 3, 5, 1, 1],
      timeDeltas: [1000, 15000, 10000, 9000, 1000],
    };
    const [observed] = summarizeProfile(profile, { top: 1 }).profiles;
    expect(observed.self_hotspots.map((row) => row.name)).toEqual(['otherHot']);
    const [all] = summarizeProfile(profile, { top: 3 }).profiles;
    expect(all.self_hotspots.map((row) => row.name)).toEqual(['otherHot', 'run', 'run']);
    expect(all.self_hotspots[1]).toMatchObject({ name: 'run', scriptId: '11', self_ms: 10 });
    expect(all.self_hotspots[2]).toMatchObject({ name: 'run', scriptId: '12', self_ms: 9 });
  });

  it('keeps V8 call frames at different columns separate when interning', () => {
    const profile = {
      nodes: [
        { id: 1, callFrame: { functionName: '(root)', url: '', lineNumber: -1 }, children: [2, 4, 6] },
        { id: 2, callFrame: { functionName: 'callerA', url: 'file:///app.js', lineNumber: 1 }, children: [3] },
        { id: 3, callFrame: { functionName: 'run', url: 'file:///app.js', lineNumber: 9, columnNumber: 11 }, children: [] },
        { id: 4, callFrame: { functionName: 'callerB', url: 'file:///app.js', lineNumber: 2 }, children: [5] },
        { id: 5, callFrame: { functionName: 'run', url: 'file:///app.js', lineNumber: 9, columnNumber: 131 }, children: [] },
        { id: 6, callFrame: { functionName: 'otherHot', url: 'file:///app.js', lineNumber: 3 }, children: [] },
      ],
      startTime: 0,
      endTime: 36000,
      samples: [6, 3, 5, 1, 1],
      timeDeltas: [1000, 15000, 10000, 9000, 1000],
    };
    const [observed] = summarizeProfile(profile, { top: 3 }).profiles;
    expect(observed.self_hotspots.map((row) => row.name)).toEqual(['otherHot', 'run', 'run']);
    expect(observed.self_hotspots[1]).toMatchObject({ name: 'run', line: 10, column: 12, self_ms: 10 });
    expect(observed.self_hotspots[2]).toMatchObject({ name: 'run', line: 10, column: 132, self_ms: 9 });
  });

  it('charges a long gap to the sample before it, as Chrome DevTools does', () => {
    const profile = {
      nodes: [
        { id: 1, callFrame: { functionName: '(root)', url: '', lineNumber: -1 }, children: [2, 3] },
        { id: 2, callFrame: { functionName: 'before-gap', url: '', lineNumber: -1 }, children: [] },
        { id: 3, callFrame: { functionName: 'after-gap', url: '', lineNumber: -1 }, children: [] },
      ],
      startTime: 0,
      endTime: 50110,
      samples: [2, 3],
      timeDeltas: [100, 50000],
    };
    const [observed] = summarizeProfile(profile, { top: 15 }).profiles;
    expect(observed.self_hotspots[0].name).toBe('before-gap');
    expect(observed.self_hotspots[0].self_ms).toBeCloseTo(50, 9);
    expect(observed.self_hotspots[1].name).toBe('after-gap');
    expect(observed.self_hotspots[1].self_ms).toBeCloseTo(0.01, 9);
  });

  it('rejects an object that is neither Speedscope nor V8 CPU JSON', () => {
    expect(() => summarizeProfile({}, { top: 15 })).toThrow(/unsupported profile/);
  });
});

describe('summarizeProfile: bounds and refused shapes', () => {
  it('refuses a V8 node that is its own ancestor', () => {
    const cyclic = {
      nodes: [{ id: 1, callFrame: { functionName: 'loop', url: '', lineNumber: -1 }, children: [1] }],
      startTime: 0,
      endTime: 1000,
      samples: [1],
      timeDeltas: [1000],
    };
    expect(() => summarizeProfile(cyclic, { top: 15 })).toThrow(/cyclic or overdeep/);
  });

  it('refuses a speedscope stack deeper than 1024 frames', () => {
    const deep = speedscopeSampled({ samples: [Array(1025).fill(0)], weights: [1], endValue: 1 });
    expect(() => summarizeProfile(deep, { top: 15 })).toThrow(/profile stack exceeds 1024 frames/);
  });

  it('refuses a V8 profile whose samples exceed the work limit before it walks them', () => {
    const huge = {
      nodes: [{ id: 1, callFrame: { functionName: 'f', url: '', lineNumber: -1 }, children: [] }],
      startTime: 0,
      endTime: 1e12,
      samples: Array(2_000_000).fill(1),
      timeDeltas: Array(2_000_000).fill(1),
    };
    expect(() => summarizeProfile(huge, { top: 15 })).toThrow(/work limit exceeded/);
  });

  it('refuses an evented close event that does not match the open frame as unbalanced', () => {
    const unbalanced = {
      $schema: SPEEDSCOPE_SCHEMA,
      shared: { frames: [{ name: 'a' }] },
      profiles: [{ type: 'evented', name: 'x', unit: 'milliseconds', startValue: 0, endValue: 10, events: [{ type: 'C', at: 5, frame: 0 }] }],
    };
    expect(() => summarizeProfile(unbalanced, { top: 15 })).toThrow(/unbalanced/);
  });

  it('refuses a speedscope file with more frames than 100000', () => {
    const many = { ...speedscopeSampled(), shared: { frames: Array.from({ length: 100_001 }, () => ({ name: 'f' })) } };
    expect(() => summarizeProfile(many, { top: 15 })).toThrow(/requires 1\.\.100000 frames/);
  });

  it('refuses more than 256 speedscope profiles in one file', () => {
    const many = { ...speedscopeSampled(), profiles: Array.from({ length: 257 }, () => speedscopeSampled().profiles[0]) };
    expect(() => summarizeProfile(many, { top: 15 })).toThrow(/independent profiles/);
  });

  it('inspect refuses a .heapprofile, which has head and samples but no nodes, as an unsupported profile', () => {
    const heap = { head: { callFrame: { functionName: '(root)' }, children: [] }, samples: [{ nodeId: 1, size: 8, ordinal: 1 }] };
    const result = runCli(['inspect', '--profile-json', writeInput(JSON.stringify(heap))]);
    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(/unsupported profile/);
  });
});

describe('planRecipe', () => {
  it('plans a node CPU profile without executing it', () => {
    const plan = planRecipe({
      tool: 'node-cpu',
      command: ['node', 'app.js', '--x'],
      outputDirectory: 'out',
      platform: 'linux',
    });

    expect(plan.profile_argv).toEqual([
      'node',
      '--cpu-prof',
      '--cpu-prof-dir=out',
      '--cpu-prof-name=profile.cpuprofile',
      'app.js',
      '--x',
    ]);
    expect(plan.baseline_argv).toEqual(['node', 'app.js', '--x']);
    expect(plan.execution_performed).toBe(false);
    expect(plan.shell).toBe(false);
  });

  it('plans a pyinstrument run for a -m module target', () => {
    const plan = planRecipe({
      tool: 'pyinstrument',
      command: ['python', '-m', 'mod'],
      outputDirectory: 'out',
      platform: 'linux',
    });
    expect(plan.profile_argv).toEqual([
      'python', '-m', 'pyinstrument', '-r', 'speedscope', '-o', join('out', 'profile.speedscope.json'), '-m', 'mod',
    ]);
  });

  it('refuses interpreter flags before a pyinstrument script', () => {
    expect(() => planRecipe({
      tool: 'pyinstrument',
      command: ['python', '-X', 'dev', 'a.py'],
      outputDirectory: 'out',
      platform: 'linux',
    })).toThrow(/interpreter flags/);
  });

  it('refuses a node target that already enables profiling', () => {
    expect(() => planRecipe({
      tool: 'node-cpu',
      command: ['node', '--cpu-prof', 'app.js'],
      outputDirectory: 'out',
      platform: 'linux',
    })).toThrow(/already contains profiling flags/);
  });

  it('refuses an unknown tool', () => {
    expect(() => planRecipe({
      tool: 'strace',
      command: ['ls'],
      outputDirectory: 'out',
      platform: 'linux',
    })).toThrow(/tool must be one of/);
  });
});

describe('perf-profile CLI', () => {
  it('plan prints the plan as JSON and exits 0', () => {
    const result = runCli(['plan', '--tool', 'node-cpu', '--command-json', '["node","app.js","--x"]', '--output-directory', 'out']);

    expect(result.status).toBe(0);
    const plan = JSON.parse(result.stdout);
    expect(plan.profile_argv).toEqual([
      'node', '--cpu-prof', '--cpu-prof-dir=out', '--cpu-prof-name=profile.cpuprofile', 'app.js', '--x',
    ]);
    expect(plan.execution_performed).toBe(false);
  });

  it('plan exits 2 with a message for interpreter flags', () => {
    const result = runCli([
      'plan', '--tool', 'pyinstrument', '--command-json', '["python","-X","dev","a.py"]', '--output-directory', 'out',
    ]);

    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(/interpreter flags/);
  });

  it('inspect prints the observation for a Speedscope file', () => {
    const path = writeInput(JSON.stringify(speedscopeSampled()));
    const result = runCli(['inspect', '--profile-json', path, '--top', '2']);

    expect(result.status).toBe(0);
    const observed = JSON.parse(result.stdout);
    expect(observed.profiles[0].self_hotspots).toEqual([
      { name: 'parse', self_ms: 20, inclusive_ms: 20 },
      { name: 'hash', self_ms: 5, inclusive_ms: 5 },
    ]);
  });

  it('inspect exits 2 for an unsupported JSON object and prints nothing on stdout', () => {
    const result = runCli(['inspect', '--profile-json', writeInput('{}')]);

    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(/unsupported profile/);
  });

  it('inspect exits 2 for an empty file instead of reporting success', () => {
    const result = runCli(['inspect', '--profile-json', writeInput('  \n')]);

    expect(result.status).toBe(2);
    expect(result.stdout).toBe('');
    expect(result.stderr).toMatch(/empty/);
  });

  it('inspect exits 2 for malformed JSON', () => {
    const result = runCli(['inspect', '--profile-json', writeInput('{"nodes":')]);

    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/not valid JSON/);
  });

  it('inspect refuses a file above 16 MiB before reading it', () => {
    const path = writeInput('');
    truncateSync(path, SIXTEEN_MIB + 1);
    const result = runCli(['inspect', '--profile-json', path]);

    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/16 MiB/);
  });

  it('rejects an out-of-range --top', () => {
    const path = writeInput(JSON.stringify(speedscopeSampled()));
    const result = runCli(['inspect', '--profile-json', path, '--top', '0']);

    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/top must be an integer from 1 to 50/);
  });

  it('exits 2 with usage for a missing or unknown command', () => {
    for (const args of [[], ['heap-dump']]) {
      const result = runCli(args);
      expect(result.status, args.join(' ')).toBe(2);
      expect(result.stderr, args.join(' ')).toMatch(/Usage: perf-profile\.mjs/);
    }
  });
});
