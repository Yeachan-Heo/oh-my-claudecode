import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { backupDir, bashBlocks, blockOf, CACHE_VERSIONS, CLAUDE_MD_OPTOUT, CLAUDE_MD_VERSION, commands, digitVersions, GUIDE_CALL, GUIDE_GUARD, guideSection, guideText, locatorLine, makeCache, movedAside, PLUGIN_ID, read, ROOT, runnable, SECRET_GATE, skillText, STEP1, writeRegistry } from './helpers/omc-doctor-cache-fixture.js';

// The skill leaves the details of the rarer cases to a guide file beside the script (scripts/omc-doctor-guide.md), which
// `node "$S" guide <section>` prints. These tests keep the two halves of that split together: every reference of the skill
// names a section that exists, every section is named by a rule, what makes a cache repair safe stays in the skill itself,
// a cache repair does not start without the guide, and the steps that do not need the guide do not notice its absence.
const posix = process.platform !== 'win32';
const sectionNames = guideText
  .split(/^(?=## )/m)
  .filter((part) => part.startsWith('## '))
  .map((part) => part.slice(3, part.indexOf('\n')).trim());

// The paragraph of the skill that introduces the Guide block, and the skill without it.
const guideStart = skillText.indexOf('### Guide: the details on request');
const guideEnd = skillText.indexOf('### Step 1');
const guideParagraph = skillText.slice(guideStart, guideEnd);
const skillOutsideGuide = skillText.slice(0, guideStart) + skillText.slice(guideEnd);
const heading = (name: string): string => {
  const start = skillText.indexOf(`### ${name}`);
  expect(start, name).toBeGreaterThanOrEqual(0);
  const from = skillText.indexOf('\n', start);
  const end = skillText.slice(from).search(/\n(### |## |---\n)/);
  return skillText.slice(start, end < 0 ? undefined : from + end);
};

describe('omc-doctor: the skill and its guide point at each other', () => {
  test('the guide file has the sections the skill is written for, and the Guide paragraph lists exactly them', () => {
    expect(sectionNames).toEqual([
      'channel-unknown', 'channel-plugin-dir', 'latest-grammar',
      'versions-order', 'cache-guard', 'paths-and-locator',
      'step-7', 'step-8', 'step-9',
      'fix-legacy-hooks', 'fix-legacy-script-files', 'fix-stale-cache',
      'fix-missing-claude-md', 'fix-legacy-curl-content', 'step-10',
      'step-5', 'report-issue',
    ]);
    expect(guideStart).toBeGreaterThan(0);
    expect(guideEnd).toBeGreaterThan(guideStart);
    const listed = [...guideParagraph.split('Print a section')[0].matchAll(/`([a-z][a-z0-9-]*)`/g)].map((match) => match[1]);
    expect([...listed].sort()).toEqual([...sectionNames].sort());
  });

  test('every place of the skill that names a section of the guide names one that exists', () => {
    const named = [...skillText.matchAll(/guide section `([a-z0-9-]+)`/g)].map((match) => match[1]);
    expect(named.length).toBeGreaterThanOrEqual(sectionNames.length);
    for (const name of named) expect({ name, exists: sectionNames.includes(name) }).toEqual({ name, exists: true });
    // The guide names sections of itself the same way.
    for (const name of [...guideText.matchAll(/\(section `([a-z0-9-]+)`\)/g)].map((match) => match[1])) {
      expect({ name, exists: sectionNames.includes(name) }).toEqual({ name, exists: true });
    }
  });

  test('every section of the guide is named by a rule of the skill outside the Guide paragraph', () => {
    for (const name of sectionNames) {
      expect({ name, named: skillOutsideGuide.includes(`guide section \`${name}\``) }).toEqual({ name, named: true });
    }
  });

  test('Step 9 keeps no shell block in the skill: guide section step-9 holds the locator and the secret-scan-hint call', () => {
    const step9 = heading('Step 9: Check for a Secret Scanner');
    expect(step9).not.toContain('```');
    expect(step9).toContain('Print guide section `step-9` with the Guide block above');
    const section = guideSection('step-9');
    expect(section).toContain(locatorLine);
    expect(section).toContain('node "$S" secret-scan-hint');
  });

  test('the guide does not point at a place of the skill by its position', () => {
    expect(guideText).not.toMatch(/\b(next item|previous item|rule below|command below|line below|block above)\b/);
  });

  test('what makes a cache repair safe stays in the skill: the no-prune rule, the protection sources, the fail-closed exit code and the backup place', () => {
    const guard = heading('Fix: Outdated Plugin');
    for (const rule of [
      'Diagnostics do not authorize removal or setup changes',
      'Do not prune cache versions by age, lexical/version order, or presence of a newer version',
      'A cache version is protected and must never be moved aside when it is pinned in',
      'the `installPath` of any other plugin or `OMC_PLUGIN_ROOT` or `CLAUDE_PLUGIN_ROOT` points into it',
      'or when a running session occupies it',
      '.omc/cache-occupancy/',
      'an old date alone never ignores a local record, and this command never deletes one',
      'Every refusal',
      'ends the command with exit code 1, so that it cannot be taken for a success',
      'If every cached version is protected, move nothing and report the protection instead of running the command below.',
      'plugins/backups/oh-my-claudecode/',
      'outside `plugins/cache/`',
    ]) {
      expect({ rule, kept: guard.includes(rule) }).toEqual({ rule, kept: true });
    }
    const stale = guideSection('fix-stale-cache');
    for (const rule of ['Diagnostics do not authorize removal or setup changes', 'Do not prune cache versions by age', 'Everything the **Cache guard** of "Fix: Outdated Plugin" in the skill says applies to the command of this section unchanged', 'Move aside only unprotected versions, and report the protected versions kept.']) {
      expect({ rule, kept: stale.includes(rule) }).toEqual({ rule, kept: true });
    }
  });

  test('every verdict of Step 1 stays in the skill: the severity of each channel and version case does not depend on the guide', () => {
    const step1 = heading('Step 1: Check Plugin Version');
    for (const verdict of [
      'CRITICAL - plugin files missing',
      'CRITICAL - plugin not installed',
      'WARN - an install is there',
      'not a missing install and never CRITICAL',
      'If `Channel: unknown`: CRITICAL - the install channel cannot be established',
      'name no updater and do not compare versions',
      'If `Channel: plugin-dir`',
      'the Plugin Version check is OK with the detail `plugin-dir checkout, version unknown`',
      'WARN - registry and loaded code disagree',
      'WARN - outdated plugin',
      'If `Latest: (unavailable)` on a marketplace channel or `npm latest: (unavailable)` on the npm channel: report that the latest version could not be checked, not a WARN',
      'WARN - stale cache',
    ]) {
      expect({ verdict, kept: step1.includes(verdict) }).toEqual({ verdict, kept: true });
    }
  });

  test('each cache repair command is preceded by the order to read the cache-guard section, and not to run the command when that fails', () => {
    const cases: Array<[string, string, string, RegExp, string]> = [
      ['Fix: Outdated Plugin', heading('Fix: Outdated Plugin'), 'run the Guide block above with `cache-guard` in place of `SECTION`', /do not run the command below/, commands[0]],
      ['fix-stale-cache', guideSection('fix-stale-cache'), 'print guide section `cache-guard` with the Guide block of the skill', /do not run the command of this section/, commands[1]],
    ];
    for (const [name, text, order, stopRule, command] of cases) {
      expect({ name, ordered: text.includes(order) }).toEqual({ name, ordered: true });
      expect({ name, stops: stopRule.test(text.slice(text.indexOf(order))) }).toEqual({ name, stops: true });
      expect(text.indexOf(order), name).toBeLessThan(text.indexOf('```bash'));
      const lines = blockOf(command).split('\n');
      expect(lines[2]).toBe(GUIDE_GUARD);
    }
  });

  test('the Guide block is the locator line and one call that prints the named section', () => {
    const blocks = bashBlocks().filter((block) => block.split('\n').includes(GUIDE_CALL));
    expect(blocks).toHaveLength(1);
    expect(blocks[0].split('\n')).toEqual(['# Print one section of the guide (cross-platform)', locatorLine, GUIDE_CALL]);
    expect(guideParagraph).toContain('exit code 1 and a message when the file is missing');
    expect(guideParagraph).toContain('exit code 2 for a name that is no section');
  });
});

// A plugin root of its own (the script, and the guide when asked), so that the locator line of a block finds it first.
const pluginRoot = (base: string, withGuide: boolean) => {
  const root = path.join(base, 'plugin');
  mkdirSync(path.join(root, 'scripts'), { recursive: true });
  copyFileSync(path.join(ROOT, 'scripts', 'omc-doctor.mjs'), path.join(root, 'scripts', 'omc-doctor.mjs'));
  if (withGuide) copyFileSync(path.join(ROOT, 'scripts', 'omc-doctor-guide.md'), path.join(root, 'scripts', 'omc-doctor-guide.md'));
  // The blocks source the helpers from the plugin root, as the shipped plugin has them.
  mkdirSync(path.join(root, 'skills', 'omc-doctor'), { recursive: true });
  for (const file of ['locate.sh', 'config-dir.sh']) copyFileSync(path.join(ROOT, 'skills', 'omc-doctor', file), path.join(root, 'skills', 'omc-doctor', file));
  return root;
};
const bash = (block: string, configDir: string, root: string) =>
  spawnSync('bash', ['-c', runnable(block)], {
    encoding: 'utf8',
    timeout: 30_000,
    env: { ...process.env, CLAUDE_CONFIG_DIR: configDir, HOME: configDir, USERPROFILE: configDir, OMC_PLUGIN_ROOT: '', CLAUDE_PLUGIN_ROOT: root },
  });
// The first lines of the Step 1 block up to the call of the step1 command: the npm line after it needs the network.
const step1Block = () => {
  const lines = blockOf(STEP1).split('\n');
  return lines.slice(0, lines.indexOf(`node "$S" ${STEP1}`) + 1).join('\n');
};
const guideBlock = (section: string) => {
  const lines = bashBlocks().find((block) => block.split('\n').includes(GUIDE_CALL))!.split('\n');
  return [...lines.slice(0, -1), `node "$S" guide ${section}`].join('\n');
};

// POSIX only: the blocks run through bash and the fixtures are plain files.
describe.skipIf(!posix)('omc-doctor: a payload without the guide file', { timeout: 180_000 }, () => {
  const withBase = (body: (base: string, dir: string, cache: string) => void) => {
    const base = mkdtempSync(path.join(tmpdir(), 'omc-doctor-no-guide-'));
    const { dir, cache } = makeCache(['5.8.0', '5.9.0']);
    try {
      writeRegistry(dir, { [PLUGIN_ID]: [{ scope: 'user', version: '5.9.0' }] });
      body(base, dir, cache);
    } finally {
      rmSync(base, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test('the cache repair blocks end with exit code 1 and a message before anything is moved, and run when the guide is there', () => {
    for (const command of commands) {
      withBase((base, dir, cache) => {
        const result = bash(blockOf(command), dir, pluginRoot(base, false));
        expect({ command, status: result.status, stdout: result.stdout }).toEqual({ command, status: 1, stdout: '' });
        expect(result.stderr).toContain('omc-doctor: guide not found');
        expect(result.stderr).toContain(path.join(base, 'plugin', 'scripts', 'omc-doctor-guide.md'));
        expect({ command, versions: digitVersions(cache), moved: movedAside(dir), backups: existsSync(backupDir(dir)) }).toEqual({ command, versions: '5.8.0,5.9.0', moved: 0, backups: false });
      });
      withBase((base, dir, cache) => {
        const result = bash(blockOf(command), dir, pluginRoot(base, true));
        expect({ command, status: result.status, versions: digitVersions(cache), moved: movedAside(dir) }).toEqual({ command, status: 0, versions: '5.9.0', moved: 1 });
      });
    }
  });

  test('the Guide block prints the section with the guide, ends with 1 and a message without it, and with 2 for a name that is no section', () => {
    withBase((base, dir) => {
      const printed = bash(guideBlock('cache-guard'), dir, pluginRoot(base, true));
      expect({ status: printed.status, stderr: printed.stderr }).toEqual({ status: 0, stderr: '' });
      expect(printed.stdout).toBe(guideSection('cache-guard') + '\n');
      const unknown = bash(blockOf(commands[0]).split('\n').slice(0, 2).join('\n') + '\n' + GUIDE_CALL, dir, pluginRoot(base, true));
      expect({ status: unknown.status, stdout: unknown.stdout }).toEqual({ status: 2, stdout: '' });
      rmSync(path.join(base, 'plugin', 'scripts', 'omc-doctor-guide.md'));
      const missing = bash(guideBlock('cache-guard'), dir, path.join(base, 'plugin'));
      expect({ status: missing.status, stdout: missing.stdout }).toEqual({ status: 1, stdout: '' });
      expect(missing.stderr).toContain('omc-doctor: guide not found');
    });
  });

  test('the steps that do not need the guide give the same output with and without it', () => {
    withBase((base, dir) => {
      const blocks = [step1Block(), blockOf(CLAUDE_MD_OPTOUT), blockOf(CLAUDE_MD_VERSION), blockOf(CACHE_VERSIONS)];
      for (const block of blocks) {
        const without = bash(block, dir, pluginRoot(base, false));
        const guideRoot = pluginRoot(path.join(base, 'with'), true);
        const withGuide = bash(block, dir, guideRoot);
        expect({ block: block.split('\n').pop(), status: without.status, stderr: without.stderr }).toEqual({ block: block.split('\n').pop(), status: 0, stderr: '' });
        expect({ status: without.status, stdout: without.stdout }).toEqual({ status: withGuide.status, stdout: withGuide.stdout });
        expect(without.stdout.length).toBeGreaterThan(0);
      }
    });
  });
});

// The secret scanner hint is opt-in: each block that runs it begins with the gate, so with the switch unset it makes no call (a
// `node` on the PATH that records its call would show one), and the skill steps say when to run it.
describe.skipIf(!posix)('omc-doctor: the secret scanner hint runs only with OMC_SECRET_HINT=1', { timeout: 60_000 }, () => {
  const hintBlocks: Array<[string, string]> = [
    ['deepinit Step 6', bashBlocks(read('skills/deepinit/SKILL.md')).find((block) => block.includes('secret-scan-hint'))!],
    ['omc-doctor Step 9', bashBlocks(guideSection('step-9')).find((block) => block.includes('secret-scan-hint'))!],
  ];
  // The environment of a block: this checkout is the plugin root, and OMC_SECRET_HINT is set only as a test says.
  const blockEnv = (extra: Record<string, string>): Record<string, string> => {
    const env: Record<string, string> = { ...(process.env as Record<string, string>), CLAUDE_PLUGIN_ROOT: ROOT, GIT_CONFIG_GLOBAL: '/dev/null' };
    delete env.OMC_SECRET_HINT;
    return { ...env, ...extra };
  };
  const runHintBlock = (block: string, cwd: string, env: Record<string, string>) =>
    spawnSync('bash', ['-c', runnable(block)], { encoding: 'utf8', cwd, timeout: 30_000, env });

  test('the skill steps say to run the hint only when OMC_SECRET_HINT is 1, and each block begins with the gate', () => {
    expect(heading('Step 9: Check for a Secret Scanner')).toContain('Run this step only when `OMC_SECRET_HINT` is `1`');
    expect(read('skills/deepinit/SKILL.md')).toContain('Run this step only when `OMC_SECRET_HINT` is `1`');
    for (const [label, block] of hintBlocks) {
      expect({ label, first: block.split('\n')[0] }).toEqual({ label, first: SECRET_GATE });
    }
  });

  test('the skill reads the switch before it prints the guide section, and a silent run is not a skipped step', () => {
    expect(heading('Step 9: Check for a Secret Scanner')).toContain('printenv OMC_SECRET_HINT');
    expect(heading('Step 9: Check for a Secret Scanner')).toContain('print no guide section');
    expect(read('skills/deepinit/SKILL.md')).toContain('ends at its first line, without a hint and without a node call');
  });

  test('with the switch unset or 0, each block exits 0, prints nothing and makes no node call', () => {
    for (const [label, block] of hintBlocks) {
      for (const value of [undefined, '0']) {
        const base = mkdtempSync(path.join(tmpdir(), 'omc-secret-hint-off-'));
        try {
          const bin = path.join(base, 'bin');
          mkdirSync(bin);
          const marker = path.join(base, 'node-ran');
          // A node that records its call and fails, first on the PATH: any call the block makes shows up as the marker and status 97.
          writeFileSync(path.join(bin, 'node'), `#!/bin/sh\ntouch '${marker}'\nexit 97\n`, { mode: 0o755 });
          const env = blockEnv(value === undefined ? {} : { OMC_SECRET_HINT: value });
          env.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ''}`;
          const run = runHintBlock(block, base, env);
          expect({ label, value, status: run.status, stdout: run.stdout, stderr: run.stderr, ran: existsSync(marker) })
            .toEqual({ label, value, status: 0, stdout: '', stderr: '', ran: false });
        } finally {
          rmSync(base, { recursive: true, force: true });
        }
      }
    }
  });

  test('with the switch set to 1, each block prints the recommendation for a repository without a scanner', () => {
    const repo = mkdtempSync(path.join(tmpdir(), 'omc-secret-hint-repo-'));
    try {
      expect(spawnSync('git', ['init', '-q'], { cwd: repo, encoding: 'utf8' }).status).toBe(0);
      for (const [label, block] of hintBlocks) {
        const run = runHintBlock(block, repo, blockEnv({ OMC_SECRET_HINT: '1' }));
        expect({ label, status: run.status, stderr: run.stderr }).toEqual({ label, status: 0, stderr: '' });
        expect({ label, names: run.stdout.includes('gitleaks') }).toEqual({ label, names: true });
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
