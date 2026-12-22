/**
 * Tests for scripts/rubric-score.mjs and its skills/refine/references/rubrics.json.
 *
 * The profiles, the 0-4 scale, the criterion minimum of 3 and the aggregate target of 95 come from the
 * claude-octopus refinement rubrics. A null score is an unverified criterion and can never give a pass.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  existsSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RubricChangedError,
  freezeRubric,
  loadRubrics,
  profileRubric,
  scoreRubric,
} from '../../scripts/rubric-score.mjs';

const REPO = join(fileURLToPath(import.meta.url), '..', '..', '..');
const SCRIPT = join(REPO, 'scripts', 'rubric-score.mjs');

const PLAN_NAMES = [
  'Outcome and scope',
  'Dependency and sequence correctness',
  'Feasibility and ownership',
  'Acceptance and verification',
  'Risks and recovery',
];

let runDir: string;

beforeEach(() => {
  runDir = mkdtempSync(join(tmpdir(), 'rubric-score-test-'));
});

afterEach(() => {
  rmSync(runDir, { recursive: true, force: true });
});

function cli(args: string[]) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
}

// A copy of the script whose rubrics.json is the given text, so the real profile file is never touched.
function scriptWithRubricFile(content: string): string {
  const root = mkdtempSync(join(tmpdir(), 'rubric-score-config-'));
  mkdirSync(join(root, 'scripts', 'lib'), { recursive: true });
  copyFileSync(SCRIPT, join(root, 'scripts', 'rubric-score.mjs'));
  copyFileSync(join(REPO, 'scripts', 'lib', 'windows-search.mjs'), join(root, 'scripts', 'lib', 'windows-search.mjs'));
  mkdirSync(join(root, 'skills', 'refine', 'references'), { recursive: true });
  writeFileSync(join(root, 'skills', 'refine', 'references', 'rubrics.json'), content);
  return root;
}

function cliScore(profile: string, scores: unknown, dir = runDir) {
  const result = cli(['--run-dir', dir, '--profile', profile, '--scores', JSON.stringify(scores)]);
  return { status: result.status, stderr: result.stderr, json: result.status === 0 ? JSON.parse(result.stdout) : undefined };
}

describe('skills/refine/references/rubrics.json', () => {
  it('defines the six profiles with the common 0-4 scale, minimum 3 and target 95', () => {
    const rubrics = loadRubrics();
    expect(Object.keys(rubrics.profiles).sort()).toEqual(
      ['code-change', 'general-artifact', 'plan', 'prd', 'prose-proposal', 'visual-artifact'],
    );
    expect(rubrics.scale).toEqual({ min: 0, max: 4 });
    expect(rubrics.criterionMinimum).toBe(3);
    expect(rubrics.aggregateTarget).toBe(95);
  });

  it('gives every profile weights that sum to 100', () => {
    const rubrics = loadRubrics();
    for (const [name, profile] of Object.entries(rubrics.profiles) as [string, { criteria: { weight: number }[] }][]) {
      const sum = profile.criteria.reduce((total, criterion) => total + criterion.weight, 0);
      expect(sum, `weights of ${name}`).toBe(100);
    }
  });

  it('keeps the PRD category weights 25/25/30/20 of the octopus PRD score', () => {
    const prd = profileRubric('prd');
    expect(prd.criteria.map((criterion) => criterion.weight)).toEqual([25, 25, 30, 20]);
  });

  it('gives each criterion only the fields the script scores: name and weight', () => {
    for (const [profile, data] of Object.entries(loadRubrics().profiles) as [string, { criteria: object[] }][]) {
      for (const criterion of data.criteria) {
        expect(Object.keys(criterion).sort(), `${profile}: ${(criterion as { name: string }).name}`).toEqual(['name', 'weight']);
      }
    }
  });
});

describe('scoreRubric', () => {
  it('computes the weighted aggregate for [4,4,3,3,3] on the plan profile', () => {
    const result = scoreRubric(profileRubric('plan'), [4, 4, 3, 3, 3]);
    expect(result.aggregate).toBe(86.25);
    expect(result.failingCriteria).toEqual([]);
    expect(result.verdict).toBe('fail');
  });

  it('fails a criterion below the minimum even when the aggregate reaches the target', () => {
    const result = scoreRubric(profileRubric('plan'), [4, 4, 4, 4, 2]);
    expect(result.aggregate).toBe(95);
    expect(result.failingCriteria).toEqual([PLAN_NAMES[4]]);
    expect(result.verdict).toBe('fail');
  });

  it('passes when every criterion is 4', () => {
    const result = scoreRubric(profileRubric('plan'), [4, 4, 4, 4, 4]);
    expect(result.aggregate).toBe(100);
    expect(result.verdict).toBe('pass');
  });

  it('returns unverified, never pass, when a criterion is null', () => {
    const result = scoreRubric(profileRubric('plan'), [4, 4, null, 4, 4]);
    expect(result.verdict).toBe('unverified');
    expect(result.unverifiedCriteria).toEqual([PLAN_NAMES[2]]);
    expect(result.failingCriteria).toEqual([]);
  });

  it('rejects scores of the wrong length or outside 0-4', () => {
    expect(() => scoreRubric(profileRubric('plan'), [4, 4, 4])).toThrow(/one score per criterion \(5\)/);
    expect(() => scoreRubric(profileRubric('plan'), [4, 4, 4, 4, 5])).toThrow(/null or a number from 0 to 4/);
    expect(() => scoreRubric(profileRubric('plan'), [4, 4, 4, 4, '3'])).toThrow(/null or a number from 0 to 4/);
  });
});

describe('freezeRubric', () => {
  it('writes rubric.json and its sha256 on the first call, and accepts the same rubric again', () => {
    const first = freezeRubric(runDir, profileRubric('plan'));
    expect(existsSync(join(runDir, 'rubric.json'))).toBe(true);
    expect(JSON.parse(readFileSync(join(runDir, 'rubric.lock'), 'utf8')).sha256).toBe(first.sha256);
    expect(freezeRubric(runDir, profileRubric('plan'))).toEqual({ sha256: first.sha256, created: false });
  });

  it('writes no rubric.json unless the call wins the lock, even when a dangling link holds the lock path', () => {
    symlinkSync(join(runDir, 'missing-target'), join(runDir, 'rubric.lock'));
    expect(() => freezeRubric(runDir, profileRubric('plan'))).toThrow();
    expect(existsSync(join(runDir, 'rubric.json'))).toBe(false);
  });

  it('throws RubricChangedError without writing rubric.json when the lock holds another rubric', () => {
    writeFileSync(join(runDir, 'rubric.lock'), `${JSON.stringify({ sha256: '0'.repeat(64) })}\n`);
    expect(() => freezeRubric(runDir, profileRubric('plan'))).toThrow(RubricChangedError);
    expect(existsSync(join(runDir, 'rubric.json'))).toBe(false);
  });

  it('restores rubric.json when a matching lock has no rubric file left by an interrupted first call', () => {
    const { sha256 } = freezeRubric(runDir, profileRubric('plan'));
    rmSync(join(runDir, 'rubric.json'));
    expect(freezeRubric(runDir, profileRubric('plan'))).toEqual({ sha256, created: false });
    expect(existsSync(join(runDir, 'rubric.json'))).toBe(true);
  });

  it('throws RubricChangedError when a criterion weight differs from the baseline', () => {
    freezeRubric(runDir, profileRubric('plan'));
    const changed = profileRubric('plan');
    changed.criteria[0] = { ...changed.criteria[0], weight: 30 };
    expect(() => freezeRubric(runDir, changed)).toThrow(RubricChangedError);
  });
});

describe('scripts/rubric-score.mjs CLI', () => {
  it('prints the same result as scoreRubric for [4,4,3,3,3]', () => {
    const { status, json } = cliScore('plan', [4, 4, 3, 3, 3]);
    expect(status).toBe(0);
    const direct = scoreRubric(profileRubric('plan'), [4, 4, 3, 3, 3]);
    expect(json).toMatchObject({
      profile: 'plan',
      aggregate: direct.aggregate,
      failingCriteria: direct.failingCriteria,
      verdict: direct.verdict,
    });
  });

  it('prints unverified criteria by name', () => {
    const { json } = cliScore('plan', [4, 4, null, 4, 4]);
    expect(json.verdict).toBe('unverified');
    expect(json.unverifiedCriteria).toEqual([PLAN_NAMES[2]]);
  });

  it('exits 4 when a second call in the same run dir uses another profile', () => {
    expect(cliScore('plan', [4, 4, 4, 4, 4]).status).toBe(0);
    const second = cliScore('prose-proposal', [4, 4, 4, 4]);
    expect(second.status).toBe(4);
    expect(second.stderr).toContain('rubric changed after baseline');
  });

  it('accepts a repeated call with the same profile in the same run dir', () => {
    expect(cliScore('plan', [4, 4, 4, 4, 4]).status).toBe(0);
    expect(cliScore('plan', [3, 3, 3, 3, 3]).status).toBe(0);
  });

  it('exits 1, not 2, when rubrics.json is truncated or lacks its profile fields', () => {
    for (const content of ['{"profiles": {', '{"profiles": {}}']) {
      const root = scriptWithRubricFile(content);
      try {
        const result = spawnSync(
          process.execPath,
          [join(root, 'scripts', 'rubric-score.mjs'), '--run-dir', runDir, '--profile', 'plan', '--scores', '[4,4,4,4,4]'],
          { encoding: 'utf8' },
        );
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('rubric config');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  });

  it('exits 2 on an unknown profile, bad JSON or a wrong number of scores', () => {
    expect(cliScore('nope', [4]).status).toBe(2);
    expect(cli(['--run-dir', runDir, '--profile', 'plan', '--scores', '[4,4,']).status).toBe(2);
    expect(cliScore('plan', [4, 4, 4]).status).toBe(2);
  });

  it('writes no baseline when the scores are invalid', () => {
    cliScore('plan', [4, 4, 4]);
    expect(existsSync(join(runDir, 'rubric.lock'))).toBe(false);
  });

  it('runs when the script is reached through a symlink, as when the plugin root is a symlinked cache version', () => {
    const linkDir = mkdtempSync(join(tmpdir(), 'rubric-score-link-'));
    try {
      const link = join(linkDir, 'rubric-score.mjs');
      symlinkSync(SCRIPT, link);
      const result = spawnSync(
        process.execPath,
        [link, '--run-dir', runDir, '--profile', 'plan', '--scores', '[4,4,4,4,4]'],
        { encoding: 'utf8' },
      );
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout).verdict).toBe('pass');
      expect(existsSync(join(runDir, 'rubric.lock'))).toBe(true);
    } finally {
      rmSync(linkDir, { recursive: true, force: true });
    }
  });
});

describe('skills/refine/SKILL.md against scripts/rubric-score.mjs', () => {
  const skill = readFileSync(join(REPO, 'skills', 'refine', 'SKILL.md'), 'utf8');
  const stepStart = (n: number) => skill.indexOf(`**${n}.`);
  const step0 = skill.slice(stepStart(0), stepStart(1));
  const step2 = skill.slice(stepStart(2), stepStart(3));
  const step3 = skill.slice(stepStart(3), stepStart(4));
  const step4 = skill.slice(stepStart(4), skill.indexOf('## Stop rules'));

  it('documents exit 1 for an unreadable or malformed rubrics.json', () => {
    expect(step2).toMatch(/unreadable or malformed/);
  });

  it('runs the guards on each round copy and never gives pass on a failed or unverified guard', () => {
    expect(step4).toMatch(/Run the guards from step 1 on the `round-N\/` copy/);
    expect(skill).toMatch(/any guard failed/);
    expect(skill).toMatch(/A failed or unverified guard never gives `pass`/);
  });

  it('makes round-N a copy of the previous round and keeps run state under getOmcRoot()', () => {
    expect(step3).toMatch(/copy of `round-\(N-1\)\/`/);
    expect(skill).toContain('<getOmcRoot()>/artifacts/refine/');
    expect(skill).not.toContain('.omc/artifacts/refine/');
  });

  it('documents every non-zero exit code the CLI returns', () => {
    const source = readFileSync(SCRIPT, 'utf8');
    const codes = [...new Set([...source.matchAll(/fail\((\d+),/g)].map((match) => match[1]))];
    expect(codes.sort()).toEqual(['1', '2', '4']);
    for (const code of codes) {
      expect(skill, `exit code ${code}`).toMatch(new RegExp(`Exit ${code}\\b`));
    }
  });

  it('states in step 0 that the criteria cannot be changed, and step 0 is present', () => {
    expect(stepStart(0)).toBeGreaterThanOrEqual(0);
    expect(stepStart(1)).toBeGreaterThan(stepStart(0));
    expect(step0).toMatch(/cannot take a new, renamed, removed or reordered criterion/);
    expect(step0).not.toMatch(/add a new criterion|criteria may change|match .{0,40}criterion names/i);
  });

  it('keeps the anchors in anchors.md and passes that file to every critic', () => {
    expect(skill).toMatch(/`anchors\.md`/);
    expect(step0).toMatch(/anchors\.md/);
    expect(step2).toMatch(/anchors\.md/);
    expect(step4).toMatch(/anchors\.md/);
  });

  it('tells the model where the ordered criterion names come from before it builds --scores', () => {
    expect(step2).toMatch(/criterion names[^.]*in order[^.]*references\/rubrics\.json/);
  });

  it('describes the prd profile as the four PRD categories only', () => {
    expect(skill).toMatch(/prd[^\n]*four PRD categories/);
  });

  it('marks the refine, api-design and string-review map rows as manual routes', () => {
    const map = readFileSync(join(REPO, 'skills', 'map', 'SKILL.md'), 'utf8');
    for (const name of ['refine', 'api-design', 'string-review']) {
      expect(map).toContain(`run \`/oh-my-claudecode:${name}\` manually`);
    }
  });

  it('describes the map route row without a frozen rubric', () => {
    const map = readFileSync(join(REPO, 'skills', 'map', 'SKILL.md'), 'utf8');
    expect(map).not.toMatch(/frozen rubric/);
    expect(map).toContain('point-and-fix rounds scored per criterion against a rubric profile');
  });
});
