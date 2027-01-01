import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as esbuild from 'esbuild';
import { provisionStandaloneStateLockBridge } from '../installer/index.js';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

const SCRIPT_PATH = join(process.cwd(), 'scripts', 'skill-injector.mjs');
const PACKAGE_ROOT = process.cwd();
const NODE = process.execPath;
const tempDirs: string[] = [];

function makeTempDir(prefix: string) {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(directory);
  return directory;
}

function runSkillInjector(env: NodeJS.ProcessEnv = {}, payload: Record<string, unknown> = {}) {
  const cwd = typeof payload.cwd === 'string' ? payload.cwd : makeTempDir('skill-injector-guard-');
  const raw = execFileSync(NODE, [SCRIPT_PATH], {
    cwd,
    encoding: 'utf-8',
    input: JSON.stringify({
      hook_event_name: 'UserPromptSubmit',
      cwd,
      session_id: 'skill-injector-guard',
      prompt: 'ordinary prompt',
      ...payload,
    }),
    env: {
      ...process.env,
      NODE_ENV: 'test',
      DISABLE_OMC: '',
      OMC_SKIP_HOOKS: '',
      ...env,
    },
    timeout: 15000,
  });
  return JSON.parse(raw.trim()) as { continue: boolean; suppressOutput?: boolean; hookSpecificOutput?: { additionalContext: string } };
}

// Makes the bridge bundle fail to load (R1: no dist/ bundle). The bundle is never loaded, so a stale
// dist/hooks/skill-bridge.cjs cannot change the result.
function bundleUnavailableEnv(): NodeJS.ProcessEnv {
  const directory = makeTempDir('skill-injector-no-bundle-');
  const preload = join(directory, 'no-bundle.cjs');
  writeFileSync(preload, `
const Module = require('module');
const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request.includes('skill-bridge.cjs')) throw new Error('bridge bundle disabled for this test');
  return originalLoad.apply(this, arguments);
};
`);
  return { NODE_OPTIONS: `--require="${preload.replaceAll('\\', '/')}"` };
}

afterEach(() => {
  for (const directory of tempDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('skill-injector.mjs early disable guard', () => {
  it.each([
    ['DISABLE_OMC=1', { DISABLE_OMC: '1' }],
    ['DISABLE_OMC=true', { DISABLE_OMC: 'true' }],
    ['a trimmed skill-injector skip token', { OMC_SKIP_HOOKS: ' keyword-detector , skill-injector ' }],
  ])('does not load the bridge for %s', (_label, guardEnv) => {
    const projectDir = makeTempDir('skill-injector-guard-project-');
    const poisonDir = makeTempDir('skill-injector-poison-');
    const sentinel = join(poisonDir, 'bridge-loaded');
    const poisonPath = join(poisonDir, 'poison-bridge.cjs');
    writeFileSync(poisonPath, `
const Module = require('module');
const fs = require('fs');
const originalLoad = Module._load;
const originalReaddirSync = fs.readdirSync;
const projectDir = ${JSON.stringify(projectDir)}.replaceAll('\\\\', '/');
function normalizedPath(value) { return typeof value === 'string' ? value.replaceAll('\\\\', '/') : ''; }
function isSkillDiscoveryPath(value) {
  const path = normalizedPath(value);
  return path === projectDir + '/.omc/skills' || path.includes('/.omc/skills/') || path.endsWith('/skills/omc-learned');
}
function mark(name) { require('fs').writeFileSync(${JSON.stringify(sentinel)} + '-' + name, 'called'); }
fs.readdirSync = function(...args) { if (isSkillDiscoveryPath(args[0])) mark('discovery'); return originalReaddirSync.apply(this, args); };
Module._load = function(request, parent, isMain) {
  if (request.includes('skill-bridge.cjs')) mark('bridge');
  return originalLoad.apply(this, arguments);
};
`);

    const output = runSkillInjector({
      ...guardEnv,
      NODE_OPTIONS: `--require=${poisonPath}`,
    });

    expect(output).toEqual({ continue: true });
    expect(existsSync(`${sentinel}-bridge`)).toBe(false);
    expect(existsSync(`${sentinel}-discovery`)).toBe(false);
  });

  it('does not treat unrelated skip tokens or non-exact global values as disabled', () => {
    const output = runSkillInjector({
      DISABLE_OMC: 'TRUE',
      OMC_SKIP_HOOKS: 'keyword-detector',
    });

    expect(output.continue).toBe(true);
    expect(output.suppressOutput).toBe(true);
  });
});

describe('skill-injector.mjs learned skill injection', () => {
  function writeLearnedSkill(projectDir: string, withBom = false) {
    mkdirSync(join(projectDir, '.omc', 'skills'), { recursive: true });
    writeFileSync(join(projectDir, '.omc', 'skills', 'release-notes.md'), `${withBom ? '\uFEFF' : ''}---
name: Release Notes
triggers:
  - release notes
---
Write concise release notes.`);
  }

  it('injects a matching learned skill when invoked directly', () => {
    const projectDir = makeTempDir('skill-injector-learned-');
    writeLearnedSkill(projectDir);

    const output = runSkillInjector({}, {
      cwd: projectDir,
      session_id: 'direct-learned-skill',
      prompt: 'Please prepare release notes.',
    });

    expect(output.hookSpecificOutput?.additionalContext).toContain('### Release Notes (project)');
  });

  it('answers continue without injection and reports the missing bundle on stderr when dist/ does not load', () => {
    const projectDir = makeTempDir('skill-injector-no-bundle-project-');
    writeLearnedSkill(projectDir);

    const result = spawnSync(NODE, [SCRIPT_PATH], {
      cwd: projectDir,
      encoding: 'utf-8',
      input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: projectDir, session_id: 'no-bundle', prompt: 'Please prepare release notes.' }),
      env: { ...process.env, DISABLE_OMC: '', OMC_SKIP_HOOKS: '', ...bundleUnavailableEnv() },
      timeout: 15000,
    });

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout.trim())).toEqual({ continue: true });
    expect(result.stderr).toContain('[omc skill-injector] dist/ unavailable:');
    expect(existsSync(join(projectDir, '.omc', 'state'))).toBe(false);
  });

  it('marks only skill descriptors emitted within the context budget', () => {
    const pluginRoot = makeTempDir('skill-injector-budget-plugin-');
    const projectDir = makeTempDir('skill-injector-budget-');
    const scriptsDir = join(pluginRoot, 'scripts');
    const libDir = join(scriptsDir, 'lib');
    mkdirSync(libDir, { recursive: true });
    mkdirSync(join(pluginRoot, 'dist', 'hooks'), { recursive: true });
    writeFileSync(join(scriptsDir, 'skill-injector.mjs'), readFileSync(SCRIPT_PATH));
    provisionStandaloneStateLockBridge(PACKAGE_ROOT, join(libDir, 'state-lock.mjs'));
    for (const file of ['stdin.mjs', 'context-text-loader.mjs', 'hook-context-dedup.mjs', 'code-pointers.mjs', 'windows-search.mjs', 'memory-switch.cjs', 'off-record-gate.mjs', 'atomic-write.mjs']) {
      writeFileSync(join(libDir, file), readFileSync(join(PACKAGE_ROOT, 'scripts', 'lib', file)));
    }
    const longTrigger = `budget-trigger-${'x'.repeat(850)}`;
    const skills = Array.from({ length: 5 }, (_, index) => ({
      path: join(projectDir, '.omc', 'skills', `budget-${index}.md`),
      name: `Budget ${index}`,
      content: `Long body ${index}`,
      description: `Summary ${'y'.repeat(240)}`,
      summary: `Summary ${'y'.repeat(240)}`,
      score: 10,
      scope: 'project',
      triggers: [longTrigger],
    }));
    const marksFile = join(projectDir, 'marks.json');
    writeFileSync(
      join(pluginRoot, 'dist', 'hooks', 'skill-bridge.cjs'),
      `const fs = require('fs');\nconst SKILLS = ${JSON.stringify(skills)};\nmodule.exports = { matchSkillsForInjection() { return SKILLS; }, markSkillsInjected(sessionId, paths, directory) { fs.writeFileSync(${JSON.stringify(marksFile)}, JSON.stringify({ sessionId, paths, directory })); } };\n`,
    );
    const raw = execFileSync(NODE, [join(scriptsDir, 'skill-injector.mjs')], {
      cwd: projectDir,
      encoding: 'utf-8',
      input: JSON.stringify({
        hook_event_name: 'UserPromptSubmit',
        cwd: projectDir,
        session_id: 'budget-session',
        prompt: `Please apply ${longTrigger}.`,
      }),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        DISABLE_OMC: '',
        OMC_SKIP_HOOKS: '',
        OMC_HOME: makeTempDir('skill-injector-budget-home-'),
      },
      timeout: 15000,
    });
    const output = JSON.parse(raw.trim()) as { hookSpecificOutput?: { additionalContext: string } };
    const context = output.hookSpecificOutput?.additionalContext ?? '';
    const emitted = [...context.matchAll(/^### Budget (\d+) /gm)].map((match) => Number(match[1]));
    expect(emitted.length).toBeGreaterThan(0);
    expect(emitted.length).toBeLessThan(5);
    expect(existsSync(marksFile)).toBe(true);
    const marks = JSON.parse(readFileSync(marksFile, 'utf8')) as { paths: string[] };
    const expected = emitted.map((index) => join(projectDir, '.omc', 'skills', `budget-${index}.md`)).sort();
    expect(marks.paths.slice().sort()).toEqual(expected);
  });

  it('injects a BOM-prefixed learned skill through the bridge bundle via the standalone Worker path', () => {
    const projectDir = makeTempDir('skill-injector-worker-project-');
    const pluginRoot = makeTempDir('skill-injector-worker-plugin-');
    const scriptsDir = join(pluginRoot, 'scripts');
    const libDir = join(scriptsDir, 'lib');
    mkdirSync(libDir, { recursive: true });
    mkdirSync(join(pluginRoot, 'hooks'), { recursive: true });
    mkdirSync(join(pluginRoot, 'dist', 'hooks'), { recursive: true });
    writeFileSync(join(pluginRoot, 'dist', 'hooks', 'skill-bridge.cjs'), readFileSync(join(PACKAGE_ROOT, 'dist', 'hooks', 'skill-bridge.cjs')));
    provisionStandaloneStateLockBridge(PACKAGE_ROOT, join(libDir, 'state-lock.mjs'));
    for (const file of ['config-dir.mjs', 'stdin.mjs', 'atomic-write.mjs', 'utf8-bom.mjs', 'context-text-loader.mjs', 'hook-context-dedup.mjs', 'windows-search.mjs', 'windows-search.cjs', 'hook-timeout.cjs', 'memory-switch.cjs', 'off-record-gate.mjs', 'code-pointers.mjs']) {
      writeFileSync(join(libDir, file), readFileSync(join(process.cwd(), 'scripts', 'lib', file)));
    }
    writeFileSync(join(scriptsDir, 'run.cjs'), readFileSync(join(process.cwd(), 'scripts', 'run.cjs')));
    writeFileSync(join(scriptsDir, 'skill-injector.mjs'), readFileSync(SCRIPT_PATH));
    writeFileSync(join(pluginRoot, 'hooks', 'hooks.json'), JSON.stringify({
      hooks: {
        UserPromptSubmit: [{ matcher: '', hooks: [{
          type: 'command',
          command: 'node "$CLAUDE_PLUGIN_ROOT"/scripts/run.cjs "$CLAUDE_PLUGIN_ROOT"/scripts/skill-injector.mjs',
          timeout: 15,
        }] }],
      },
    }));
    writeLearnedSkill(projectDir, true);

    const result = spawnSync(NODE, [join(scriptsDir, 'run.cjs'), join(scriptsDir, 'skill-injector.mjs')], {
      cwd: projectDir,
      encoding: 'utf-8',
      input: JSON.stringify({
        hook_event_name: 'UserPromptSubmit',
        cwd: projectDir,
        session_id: 'worker-learned-skill',
        prompt: 'Please prepare release notes.',
      }),
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: pluginRoot, DISABLE_OMC: '', OMC_SKIP_HOOKS: '' },
      timeout: 15000,
    });

    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout).hookSpecificOutput.additionalContext).toContain('### Release Notes (project)');
  });
});

describe('skill-injector.mjs OMC_TRUST_PROJECT_SKILLS', () => {
  // The repository tracks dist/hooks/skill-bridge.cjs as a release build that may lack the current switches. The test
  // bundles the current source into its own temp directory and loads that bundle through a preload, so the tracked file
  // stays unchanged. The options match scripts/build-skill-bridge.mjs.
  let trustEnv: NodeJS.ProcessEnv = {};
  let bundleDir = '';

  beforeAll(async () => {
    bundleDir = mkdtempSync(join(tmpdir(), 'skill-trust-bundle-'));
    const bundle = join(bundleDir, 'skill-bridge.cjs');
    await esbuild.build({
      entryPoints: [join(PACKAGE_ROOT, 'src', 'hooks', 'learner', 'bridge.ts')],
      bundle: true,
      preserveSymlinks: true,
      platform: 'node',
      target: 'node18',
      format: 'cjs',
      outfile: bundle,
      external: ['fs', 'path', 'os', 'util', 'stream', 'events', 'buffer', 'crypto', 'http', 'https', 'url', 'child_process', 'assert', 'module'],
      logLevel: 'silent',
    });
    const preload = join(bundleDir, 'redirect-bridge.cjs');
    writeFileSync(preload, `
const Module = require('module');
const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request.includes('skill-bridge.cjs')) return originalLoad.call(this, ${JSON.stringify(bundle)}, parent, isMain);
  return originalLoad.apply(this, arguments);
};
`);
    trustEnv = { NODE_OPTIONS: `--require=${preload}` };
  }, 120000);

  afterAll(() => {
    rmSync(bundleDir, { recursive: true, force: true });
  });

  function writeSkill(file: string, name: string, trigger: string) {
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, `---\nname: ${name}\ntriggers:\n  - ${trigger}\n---\nWrite ${name}.`);
  }

  function injectedContext(projectSubdir: string, trust: string | undefined): string {
    const projectDir = makeTempDir('skill-trust-project-');
    const home = makeTempDir('skill-trust-home-');
    writeSkill(join(projectDir, projectSubdir, 'project-skill.md'), 'Project Skill', 'zzz-trigger');
    writeSkill(join(home, '.claude', 'skills', 'omc-learned', 'user-skill.md'), 'User Skill', 'yyy-trigger');
    const output = runSkillInjector({
      ...trustEnv,
      HOME: home,
      ...(trust === undefined ? {} : { OMC_TRUST_PROJECT_SKILLS: trust }),
    }, {
      cwd: projectDir,
      session_id: `trust-${projectSubdir.replaceAll('/', '-')}-${trust ?? 'unset'}`,
      prompt: 'zzz-trigger yyy-trigger',
    });
    return output.hookSpecificOutput?.additionalContext ?? '';
  }

  it.each(['.omc/skills', '.agents/skills'])('injects project skills from %s when the switch is unset', (projectSubdir) => {
    const context = injectedContext(projectSubdir, undefined);

    expect(context).toContain('Project Skill');
    expect(context).toContain('User Skill');
  });

  it.each(['.omc/skills', '.agents/skills'])('injects only the user skill from %s when the switch is 0', (projectSubdir) => {
    const context = injectedContext(projectSubdir, '0');

    expect(context).not.toContain('Project Skill');
    expect(context).toContain('User Skill');
  });

  it('injects only the user skill when the switch is false', () => {
    const context = injectedContext('.omc/skills', 'false');

    expect(context).not.toContain('Project Skill');
    expect(context).toContain('User Skill');
  });
});

describe('skill-injector.mjs message-ref module load failure', () => {
  function runWithoutMessageRef(prompt: string) {
    const pluginRoot = makeTempDir('skill-injector-message-ref-missing-');
    cpSync(join(PACKAGE_ROOT, 'scripts'), join(pluginRoot, 'scripts'), { recursive: true });
    rmSync(join(pluginRoot, 'scripts', 'lib', 'message-ref.mjs'));
    const projectDir = makeTempDir('skill-injector-message-ref-project-');
    const configDir = makeTempDir('skill-injector-message-ref-config-');
    const raw = execFileSync(NODE, [join(pluginRoot, 'scripts', 'skill-injector.mjs')], {
      cwd: projectDir,
      encoding: 'utf-8',
      input: JSON.stringify({ hook_event_name: 'UserPromptSubmit', cwd: projectDir, session_id: 'message-ref-missing', prompt }),
      env: {
        ...process.env,
        NODE_ENV: 'test',
        DISABLE_OMC: '',
        OMC_SKIP_HOOKS: '',
        OMC_MESSAGE_REF: '1',
        OMC_TOP_OF_MIND_TEXT: 'Fallback context stays',
        OMC_TOP_OF_MIND_FILE: '',
        OMC_TOP_OF_MIND_DIRECTIVES: '',
        HOME: configDir,
        USERPROFILE: configDir,
        CLAUDE_CONFIG_DIR: configDir,
      },
      timeout: 15000,
    });
    return JSON.parse(raw.trim());
  }

  it('blocks #? with the fallback reason when the message-ref import rejects', () => {
    expect(runWithoutMessageRef('#?')).toEqual({ decision: 'block', reason: 'The reply list is not available.' });
  });

  it('keeps another context source on an ordinary prompt when the message-ref import rejects', () => {
    const output = runWithoutMessageRef('ordinary prompt');
    expect(output.continue).toBe(true);
    expect(output.hookSpecificOutput?.additionalContext).toContain('<top-of-mind>\nFallback context stays');
  });
});
