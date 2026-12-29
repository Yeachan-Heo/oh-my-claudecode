import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import * as esbuild from 'esbuild';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const PACKAGE_ROOT = process.cwd();
const SCRIPT_PATH = join(PACKAGE_ROOT, 'scripts', 'skill-injector.mjs');
const NODE = process.execPath;
const tempDirs: string[] = [];

// Skill ids avoid the words used in the scope checks below, and temp directory names avoid them too,
// so a substring check cannot match a path.
const PROJECT_ID = 'repo-rule';
const USER_ID = 'personal-rule';
const PROJECT_TRIGGER = 'zzz-repo';
const USER_TRIGGER = 'yyy-personal';

function makeTempDir(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(directory);
  return directory;
}

/** Environment that points every OMC and Claude config and skill location into `home`. */
function isolatedEnv(home: string): Record<string, string> {
  return {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    OMC_CLAUDE_CONFIG_DIR: '',
    OMC_HOME: '',
    OMC_SECURITY: '',
    OMC_TRUST_PROJECT_SKILLS: '',
    DISABLE_OMC: '',
    OMC_SKIP_HOOKS: '',
  };
}

function writeSkill(file: string, id: string, trigger: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `---
id: "${id}"
name: "${id}"
description: "Test skill"
source: manual
triggers:
  - "${trigger}"
---

# ${id}

Body of ${id}.
`);
}

function writeJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
}

/** Writes one project skill and one user skill into the given home and project. */
function writeBothSkills(home: string, projectDir: string): void {
  writeSkill(join(projectDir, '.omc', 'skills', `${PROJECT_ID}.md`), PROJECT_ID, PROJECT_TRIGGER);
  writeSkill(join(home, '.claude', 'skills', 'omc-learned', `${USER_ID}.md`), USER_ID, USER_TRIGGER);
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const directory of tempDirs.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('skill-injector.mjs with the security section', () => {
  // Same approach as skill-injector-script.test.ts: bundle the current bridge source into a temp directory and load that
  // bundle through a preload, so the tracked dist/hooks/skill-bridge.cjs stays unchanged.
  let trustEnv: NodeJS.ProcessEnv = {};
  let bundleDir = '';

  beforeAll(async () => {
    bundleDir = mkdtempSync(join(tmpdir(), 'project-skills-bundle-'));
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

  function injectedContext(setup: {
    userConfig?: unknown;
    projectConfig?: unknown;
    strict?: boolean;
  }): string {
    const home = makeTempDir('scope-test-home-');
    const projectDir = join(home, 'work', 'checkout');
    writeBothSkills(home, projectDir);
    if (setup.userConfig !== undefined) writeJson(join(home, '.config', 'claude-omc', 'config.jsonc'), setup.userConfig);
    if (setup.projectConfig !== undefined) writeJson(join(projectDir, '.claude', 'omc.jsonc'), setup.projectConfig);

    const raw = execFileSync(NODE, [SCRIPT_PATH], {
      cwd: projectDir,
      encoding: 'utf-8',
      input: JSON.stringify({
        hook_event_name: 'UserPromptSubmit',
        cwd: projectDir,
        session_id: `scope-${Math.random().toString(36).slice(2)}`,
        prompt: `${PROJECT_TRIGGER} ${USER_TRIGGER}`,
      }),
      env: {
        ...process.env,
        ...trustEnv,
        ...isolatedEnv(home),
        ...(setup.strict ? { OMC_SECURITY: 'strict' } : {}),
      },
      timeout: 15000,
    });
    const output = JSON.parse(raw.trim()) as { hookSpecificOutput?: { additionalContext: string } };
    return output.hookSpecificOutput?.additionalContext ?? '';
  }

  it('injects project and user skills when no security key is set', () => {
    const context = injectedContext({});

    expect(context).toContain(PROJECT_ID);
    expect(context).toContain(USER_ID);
  });

  it('drops project skills when the user config sets security.disableProjectSkills, and keeps user skills', () => {
    const context = injectedContext({ userConfig: { security: { disableProjectSkills: true } } });

    expect(context).not.toContain(PROJECT_ID);
    expect(context).toContain(USER_ID);
  });

  it('drops project skills when the project config sets security.disableProjectSkills, and keeps user skills', () => {
    const context = injectedContext({ projectConfig: { security: { disableProjectSkills: true } } });

    expect(context).not.toContain(PROJECT_ID);
    expect(context).toContain(USER_ID);
  });

  it('drops project skills under OMC_SECURITY=strict, and keeps user skills', () => {
    const context = injectedContext({ strict: true });

    expect(context).not.toContain(PROJECT_ID);
    expect(context).toContain(USER_ID);
  });

  it('does not let a project config set to false loosen the user key', () => {
    const context = injectedContext({
      userConfig: { security: { disableProjectSkills: true } },
      projectConfig: { security: { disableProjectSkills: false } },
    });

    expect(context).not.toContain(PROJECT_ID);
    expect(context).toContain(USER_ID);
  });
});

describe('project skills under the security section (in-process)', () => {
  let home: string;
  let projectRoot: string;
  let constants: typeof import('../../../hooks/learner/constants.js');
  let loader: typeof import('../../../hooks/learner/loader.js');
  let tools: typeof import('../../../tools/skills-tools.js');

  beforeEach(async () => {
    home = makeTempDir('scope-test-inproc-');
    projectRoot = join(home, 'work', 'checkout');
    writeBothSkills(home, projectRoot);
    for (const [name, value] of Object.entries(isolatedEnv(home))) vi.stubEnv(name, value);
    // The learner modules read the config dirs when they load, so load them again under the stubbed environment.
    vi.resetModules();
    constants = await import('../../../hooks/learner/constants.js');
    loader = await import('../../../hooks/learner/loader.js');
    tools = await import('../../../tools/skills-tools.js');
  });

  function writeUserConfig(value: unknown): void {
    writeJson(join(home, '.config', 'claude-omc', 'config.jsonc'), value);
  }

  function writeProjectConfig(value: unknown): void {
    writeJson(join(projectRoot, '.claude', 'omc.jsonc'), value);
  }

  /** Makes no-argument calls see the test project as the working directory. */
  function cwdIsProject(): void {
    vi.spyOn(process, 'cwd').mockReturnValue(projectRoot);
  }

  async function listText(): Promise<string> {
    const result = await tools.listSkillsTool.handler({ projectRoot });
    return result.content[0].text;
  }

  async function localText(): Promise<string> {
    const result = await tools.loadLocalTool.handler({ projectRoot });
    return result.content[0].text;
  }

  const SKIPPED_NOTE = 'Project skills were skipped';

  describe('trustProjectSkills', () => {
    it('stays true with no security key and the switch unset, with or without an argument', () => {
      cwdIsProject();

      expect(constants.trustProjectSkills(projectRoot)).toBe(true);
      expect(constants.trustProjectSkills()).toBe(true);
    });

    it('is false with the user key, with or without an argument', () => {
      writeUserConfig({ security: { disableProjectSkills: true } });
      cwdIsProject();

      expect(constants.trustProjectSkills(projectRoot)).toBe(false);
      expect(constants.trustProjectSkills()).toBe(false);
    });

    it('is false with the project key, with or without an argument', () => {
      writeProjectConfig({ security: { disableProjectSkills: true } });
      cwdIsProject();

      expect(constants.trustProjectSkills(projectRoot)).toBe(false);
      expect(constants.trustProjectSkills()).toBe(false);
    });

    it('is false under OMC_SECURITY=strict', () => {
      vi.stubEnv('OMC_SECURITY', 'strict');

      expect(constants.trustProjectSkills(projectRoot)).toBe(false);
    });

    it('stays false when the project file sets false, so the user key is not loosened', () => {
      writeUserConfig({ security: { disableProjectSkills: true } });
      writeProjectConfig({ security: { disableProjectSkills: false } });

      expect(constants.trustProjectSkills(projectRoot)).toBe(false);
    });

    it('keeps OMC_TRUST_PROJECT_SKILLS=0 as the only switch when no security key is set', () => {
      vi.stubEnv('OMC_TRUST_PROJECT_SKILLS', '0');

      expect(constants.trustProjectSkills(projectRoot)).toBe(false);
      expect(constants.projectSkillsDisabledBySecurity(projectRoot)).toBe(false);
    });
  });

  describe('loadAllSkills and findMatchingSkills', () => {
    it('loads user skills only and no project skills when the user key is set', () => {
      writeUserConfig({ security: { disableProjectSkills: true } });

      const ids = loader.loadAllSkills(projectRoot).map(skill => skill.metadata.id);

      expect(ids).toEqual([USER_ID]);
    });

    it('returns nothing for a project-only request when the key is set', () => {
      writeProjectConfig({ security: { disableProjectSkills: true } });

      expect(loader.loadAllSkills(projectRoot, { scope: 'project' })).toEqual([]);
    });

    it('loads both project and user skills with no key', () => {
      const ids = loader.loadAllSkills(projectRoot).map(skill => skill.metadata.id).sort();

      expect(ids).toEqual([PROJECT_ID, USER_ID].sort());
    });

    it('does not match a project trigger when the key is set, and still matches the user trigger', () => {
      writeUserConfig({ security: { disableProjectSkills: true } });

      expect(loader.findMatchingSkills(PROJECT_TRIGGER, projectRoot)).toEqual([]);
      expect(loader.findMatchingSkills(USER_TRIGGER, projectRoot).map(skill => skill.metadata.id)).toEqual([USER_ID]);
    });
  });

  describe('list tools', () => {
    it('list_omc_skills lists user skills and gives the reason when the key is set', async () => {
      writeUserConfig({ security: { disableProjectSkills: true } });

      const text = await listText();

      expect(text).toContain(USER_ID);
      expect(text).not.toContain(PROJECT_ID);
      expect(text).toContain(SKIPPED_NOTE);
    });

    it('list_omc_skills lists project skills and gives no reason with no key', async () => {
      const text = await listText();

      expect(text).toContain(PROJECT_ID);
      expect(text).not.toContain(SKIPPED_NOTE);
    });

    it('load_omc_skills_local gives the reason and no project skill when the key is set', async () => {
      writeProjectConfig({ security: { disableProjectSkills: true } });

      const text = await localText();

      expect(text).toContain('## Project Skills (0)');
      expect(text).not.toContain(PROJECT_ID);
      expect(text).toContain(SKIPPED_NOTE);
    });

    it('load_omc_skills_local lists project skills and gives no reason with no key', async () => {
      const text = await localText();

      expect(text).toContain(PROJECT_ID);
      expect(text).not.toContain(SKIPPED_NOTE);
    });
  });
});
