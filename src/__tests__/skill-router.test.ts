import { describe, expect, it } from 'vitest';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { compactPluginSkillPayload } from '../installer/index.js';

const requireFromHere = createRequire(import.meta.url);
const yaml = requireFromHere('js-yaml') as { load: (source: string) => unknown };
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKILLS_DIR = join(REPO_ROOT, 'skills');
const SCRIPTS_LIB_DIR = join(REPO_ROOT, 'scripts', 'lib');
const ROUTER_DIR = join(SKILLS_DIR, 'skill-router');
const ROUTER_SCRIPT = join(ROUTER_DIR, 'resolve.mjs');

type ResolverModule = {
  resolveOnDemandSkill: (name: string, scriptDir?: string, options?: { cwd?: string }) => string;
};

function copyScriptLib(root: string): void {
  cpSync(SCRIPTS_LIB_DIR, join(root, 'scripts', 'lib'), { recursive: true });
}

function frontmatter(path: string): Record<string, unknown> {
  const content = readFileSync(path, 'utf8');
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
  if (!match) throw new Error(`${path} is missing frontmatter`);
  const parsed = yaml.load(match[1]);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${path} frontmatter must be a YAML mapping`);
  }
  return parsed as Record<string, unknown>;
}

function shippedSkills(): Array<{ name: string; metadata: Record<string, unknown> }> {
  return readdirSync(SKILLS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(SKILLS_DIR, entry.name, 'SKILL.md')))
    .map((entry) => ({ name: entry.name, metadata: frontmatter(join(SKILLS_DIR, entry.name, 'SKILL.md')) }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

function catalogNames(catalog: string): string[] {
  return [...catalog.matchAll(/^- `([a-z][a-z0-9-]+)` — /gm)].map((match) => match[1]);
}

function textFilesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...textFilesUnder(full));
    else if (/\.(?:md|json|mjs|js)$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe('skill-router on-demand catalog', () => {
  const skills = shippedSkills();
  const adaptive = skills.filter((entry) => entry.metadata['omc-on-demand'] === true);
  const deliberatelyManual = skills.filter(
    (entry) => entry.metadata['disable-model-invocation'] === true && entry.metadata['omc-on-demand'] !== true,
  );

  it('lists only the 59 adaptive skills and keeps the 116 deliberately manual skills out', () => {
    expect(adaptive).toHaveLength(59);
    expect(deliberatelyManual).toHaveLength(116);

    const catalog = readFileSync(join(ROUTER_DIR, 'catalog.md'), 'utf8');
    const expectedLines = [
      '# On-demand skill catalog',
      '',
      'Generated from `skills/*/SKILL.md` frontmatter entries with `omc-on-demand: true`. Do not edit by hand; the skill-router tests compare this file with the frontmatter.',
      '',
      ...adaptive
        .map((entry) => ({ name: entry.name, description: String(entry.metadata.description ?? '') }))
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .map((entry) => `- \`${entry.name}\` — ${entry.description}`),
    ];
    expect(catalog).toBe(`${expectedLines.join('\n')}\n`);

    expect(catalogNames(catalog)).toEqual(adaptive.map((entry) => entry.name));
    for (const entry of deliberatelyManual) {
      expect(catalog, `${entry.name} must not be offered`).not.toMatch(new RegExp(`^- \`${entry.name}\` — `, 'm'));
    }
  });

  it('keeps every adaptive skill user-invocable and safe to load on demand', () => {
    for (const entry of adaptive) {
      expect(entry.metadata['disable-model-invocation'], entry.name).toBe(true);
      expect(entry.metadata['user-invocable'], entry.name).not.toBe(false);
      expect(String(entry.metadata.description ?? '').length, entry.name).toBeGreaterThan(0);
    }
    const router = frontmatter(join(ROUTER_DIR, 'SKILL.md'));
    expect(router['disable-model-invocation']).not.toBe(true);
    expect(String(router.description ?? '').length).toBeLessThanOrEqual(240);
  });

  it('resolves the full body for every adaptive skill in source, npm/standalone, and compact plugin installs', async () => {
    const resolver = (await import(pathToFileURL(ROUTER_SCRIPT).href)) as ResolverModule;
    const names = adaptive.map((entry) => entry.name).sort();

    for (const name of names) {
      const resolved = resolver.resolveOnDemandSkill(name);
      expect(resolved, `${name} source body`).toBe(join(SKILLS_DIR, name, 'SKILL.md'));
      expect(readFileSync(resolved, 'utf8')).toBe(readFileSync(join(SKILLS_DIR, name, 'SKILL.md'), 'utf8'));
    }

    const standaloneRoot = mkdtempSync(join(tmpdir(), 'omc-skill-router-standalone-'));
    const pluginRoot = mkdtempSync(join(tmpdir(), 'omc-skill-router-plugin-'));
    try {
      mkdirSync(join(standaloneRoot, 'skills'), { recursive: true });
      copyScriptLib(standaloneRoot);
      cpSync(ROUTER_DIR, join(standaloneRoot, 'skills', 'skill-router'), { recursive: true });
      for (const name of names) {
        mkdirSync(join(standaloneRoot, 'skills', name), { recursive: true });
        writeFileSync(join(standaloneRoot, 'skills', name, 'SKILL.md'), readFileSync(join(SKILLS_DIR, name, 'SKILL.md')));
      }
      for (const name of names) {
        const resolved = resolver.resolveOnDemandSkill(name, join(standaloneRoot, 'skills', 'skill-router'));
        expect(resolved, `${name} standalone body`).toBe(join(standaloneRoot, 'skills', name, 'SKILL.md'));
        expect(existsSync(resolved)).toBe(true);
      }
      const standaloneCli = spawnSync(
        process.execPath,
        [join(standaloneRoot, 'skills', 'skill-router', 'resolve.mjs'), 'hud'],
        { encoding: 'utf8', env: { ...process.env, OMC_SKILL_STATES: '0' } },
      );
      expect(standaloneCli.status, standaloneCli.stderr).toBe(0);
      expect(standaloneCli.stdout.trim()).toBe(join(standaloneRoot, 'skills', 'hud', 'SKILL.md'));

      mkdirSync(join(pluginRoot, 'skills'), { recursive: true });
      copyScriptLib(pluginRoot);
      cpSync(ROUTER_DIR, join(pluginRoot, 'skills', 'skill-router'), { recursive: true });
      for (const name of names) {
        mkdirSync(join(pluginRoot, 'skills', name), { recursive: true });
        writeFileSync(join(pluginRoot, 'skills', name, 'SKILL.md'), readFileSync(join(SKILLS_DIR, name, 'SKILL.md')));
      }
      expect(compactPluginSkillPayload(pluginRoot).errors).toEqual([]);
      expect(existsSync(join(pluginRoot, 'skills', 'skill-router', 'catalog.md'))).toBe(true);
      expect(existsSync(join(pluginRoot, 'skills', 'skill-router', 'resolve.mjs'))).toBe(true);
      expect(existsSync(join(pluginRoot, 'skill-bodies', 'skill-router', 'SKILL.md'))).toBe(true);
      for (const name of names) {
        const shim = join(pluginRoot, 'skills', name, 'SKILL.md');
        expect(readFileSync(shim, 'utf8')).toContain(`../../skill-bodies/${name}/SKILL.md`);
        const resolved = resolver.resolveOnDemandSkill(name, join(pluginRoot, 'skills', 'skill-router'));
        expect(resolved, `${name} plugin archived body`).toBe(join(pluginRoot, 'skill-bodies', name, 'SKILL.md'));
        expect(readFileSync(resolved, 'utf8')).toBe(readFileSync(join(SKILLS_DIR, name, 'SKILL.md'), 'utf8'));
      }
      const pluginCli = spawnSync(
        process.execPath,
        [join(pluginRoot, 'skills', 'skill-router', 'resolve.mjs'), 'hud'],
        { encoding: 'utf8', env: { ...process.env, OMC_SKILL_STATES: '0' } },
      );
      expect(pluginCli.status, pluginCli.stderr).toBe(0);
      expect(pluginCli.stdout.trim()).toBe(join(pluginRoot, 'skill-bodies', 'hud', 'SKILL.md'));
    } finally {
      rmSync(standaloneRoot, { recursive: true, force: true });
      rmSync(pluginRoot, { recursive: true, force: true });
    }
  });

  it('routes the setup HUD handoff through skill-router in a compact plugin layout', async () => {
    const configurePhase = readFileSync(join(REPO_ROOT, 'skills', 'omc-setup', 'phases', '02-configure.md'), 'utf8');
    expect(configurePhase).toContain('`--load hud -- setup`');

    const resolver = (await import(pathToFileURL(ROUTER_SCRIPT).href)) as ResolverModule;
    const pluginRoot = mkdtempSync(join(tmpdir(), 'omc-skill-router-hud-handoff-'));
    try {
      mkdirSync(join(pluginRoot, 'skills'), { recursive: true });
      for (const name of ['skill-router', 'hud']) {
        cpSync(join(SKILLS_DIR, name), join(pluginRoot, 'skills', name), { recursive: true });
      }
      expect(compactPluginSkillPayload(pluginRoot).errors).toEqual([]);
      const resolved = resolver.resolveOnDemandSkill('hud', join(pluginRoot, 'skills', 'skill-router'));
      expect(resolved).toBe(join(pluginRoot, 'skill-bodies', 'hud', 'SKILL.md'));
      expect(readFileSync(resolved, 'utf8')).toBe(readFileSync(join(SKILLS_DIR, 'hud', 'SKILL.md'), 'utf8'));
    } finally {
      rmSync(pluginRoot, { recursive: true, force: true });
    }
  });

  it('does not invoke an adaptive skill through the Skill tool in shipped prompts', () => {
    const promptFiles = [
      ...['skills', 'agents', 'hooks', 'templates', 'commands'].flatMap((dir) => textFilesUnder(join(REPO_ROOT, dir))),
      join(REPO_ROOT, 'scripts', 'lib', 'discipline.mjs'),
      join(REPO_ROOT, 'scripts', 'post-tool-rules-injector.mjs'),
    ];
    const offenders: string[] = [];
    for (const file of promptFiles) {
      const lines = readFileSync(file, 'utf8').split('\n');
      lines.forEach((line, index) => {
        if (line.includes('skill-router')) return;
        for (const entry of adaptive) {
          const quoted = `["'\\x60]`;
          const directCall = new RegExp(`Skill\\s*\\(\\s*(?:skill\\s*=\\s*)?${quoted}(?:oh-my-claudecode:)?${entry.name}${quoted}`);
          const skillTool = new RegExp(`Skill tool\\s+(?:to\\s+)?(?:invoke|call|use|with|for)\\s*:?\\s*${quoted}(?:oh-my-claudecode:)?${entry.name}${quoted}`, 'i');
          if (directCall.test(line) || skillTool.test(line)) {
            offenders.push(`${file}:${index + 1}: ${entry.name}`);
          }
        }
      });
    }
    expect(offenders, offenders.join('\n')).toEqual([]);
  });

  it('rejects every deliberately manual skill and resolves through the CLI', async () => {
    const resolver = (await import(pathToFileURL(ROUTER_SCRIPT).href)) as ResolverModule;
    for (const entry of deliberatelyManual) {
      expect(() => resolver.resolveOnDemandSkill(entry.name), entry.name).toThrow('Unknown on-demand skill');
    }
    expect(() => resolver.resolveOnDemandSkill('../launch')).toThrow('Unknown on-demand skill');

    const ok = spawnSync(process.execPath, [ROUTER_SCRIPT, 'visual-verdict'], { encoding: 'utf8' });
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout.trim()).toBe(join(SKILLS_DIR, 'visual-verdict', 'SKILL.md'));

    const rejected = spawnSync(process.execPath, [ROUTER_SCRIPT, 'launch'], { encoding: 'utf8' });
    expect(rejected.status).toBe(1);
    expect(rejected.stderr).toContain('Unknown on-demand skill');
  });

  // Creating a symlink needs a privilege Windows runners do not grant by default.
  it.skipIf(process.platform === 'win32')('resolves a skill when started through a symlink to resolve.mjs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'omc-skill-router-link-'));
    try {
      const link = join(dir, 'resolve.mjs');
      symlinkSync(ROUTER_SCRIPT, link);

      const result = spawnSync(process.execPath, [link, 'visual-verdict'], { encoding: 'utf8' });

      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe(join(SKILLS_DIR, 'visual-verdict', 'SKILL.md'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('skill-router skill states', () => {
  type StateFixture = { root: string; project: string; home: string; configDir: string };

  function makeFixture(): StateFixture {
    const root = mkdtempSync(join(tmpdir(), 'omc-skill-router-states-'));
    const project = join(root, 'project');
    const home = join(root, 'home');
    const configDir = join(root, 'claude-config');
    mkdirSync(join(project, '.git'), { recursive: true });
    mkdirSync(home, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    return { root, project, home, configDir };
  }

  function writeConfig(path: string, value: unknown): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
  }

  function runRouter(
    fixture: StateFixture,
    args: string[] = ['hud'],
    options: { cwd?: string; states?: string | null; script?: string } = {},
  ) {
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: fixture.home, CLAUDE_CONFIG_DIR: fixture.configDir };
    delete env.OMC_SKILL_STATES;
    const states = options.states === undefined ? '1' : options.states;
    if (states !== null) env.OMC_SKILL_STATES = states;
    return spawnSync(process.execPath, [options.script ?? ROUTER_SCRIPT, ...args], {
      cwd: options.cwd ?? fixture.project,
      encoding: 'utf8',
      env,
    });
  }

  function restoreEnv(name: string, value: string | undefined): void {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }

  it('resolves an enabled skill, honors OMC_SKILL_STATES, and denies user-disabled skills with empty stdout', () => {
    const fixture = makeFixture();
    try {
      const enabled = runRouter(fixture);
      expect(enabled.status, enabled.stderr).toBe(0);
      expect(enabled.stdout.trim()).toBe(join(SKILLS_DIR, 'hud', 'SKILL.md'));

      writeConfig(join(fixture.configDir, '.omc-config.json'), { skills: { disabled: ['hud'] } });
      const switchOff = runRouter(fixture, ['hud'], { states: null });
      expect(switchOff.status, switchOff.stderr).toBe(0);
      expect(switchOff.stdout.trim()).toBe(join(SKILLS_DIR, 'hud', 'SKILL.md'));

      const denied = runRouter(fixture);
      expect(denied.status).toBe(1);
      expect(denied.stdout).toBe('');
      expect(denied.stderr).toContain('Skill hud is disabled (list: disabled in user scope)');
      expect(denied.stderr).toContain('omc skills enable hud --scope user');
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it('denies a project-disabled skill from the user project directory', () => {
    const fixture = makeFixture();
    try {
      writeConfig(join(fixture.project, '.omc', 'config.json'), { skills: { disabled: ['hud'] } });
      const denied = runRouter(fixture);
      expect(denied.status).toBe(1);
      expect(denied.stdout).toBe('');
      expect(denied.stderr).toContain('Skill hud is disabled (list: disabled in project scope)');
      expect(denied.stderr).toContain('omc skills enable hud --scope project');
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it('denies default-off skills and resolves default-off or disabled skills after enable overrides', () => {
    const fixture = makeFixture();
    try {
      const configPath = join(fixture.configDir, '.omc-config.json');
      writeConfig(configPath, { skills: { defaultDisabled: ['hud'] } });
      const defaultOff = runRouter(fixture);
      expect(defaultOff.status).toBe(1);
      expect(defaultOff.stdout).toBe('');
      expect(defaultOff.stderr).toContain('Skill hud is disabled (list: defaultDisabled in user scope)');

      writeConfig(configPath, { skills: { defaultDisabled: ['hud'], enabled: ['hud'] } });
      const enabledOverride = runRouter(fixture);
      expect(enabledOverride.status, enabledOverride.stderr).toBe(0);
      expect(enabledOverride.stdout.trim()).toBe(join(SKILLS_DIR, 'hud', 'SKILL.md'));

      writeConfig(configPath, { skills: { disabled: ['hud'] } });
      expect(runRouter(fixture).status).toBe(1);
      writeConfig(configPath, { skills: { enabled: ['hud'] } });
      const reenabled = runRouter(fixture);
      expect(reenabled.status, reenabled.stderr).toBe(0);
      expect(reenabled.stdout.trim()).toBe(join(SKILLS_DIR, 'hud', 'SKILL.md'));
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it('throws the denial reason before returning any body path', async () => {
    const fixture = makeFixture();
    const previous = {
      OMC_SKILL_STATES: process.env.OMC_SKILL_STATES,
      CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
      HOME: process.env.HOME,
    };
    try {
      writeConfig(join(fixture.configDir, '.omc-config.json'), { skills: { disabled: ['hud'] } });
      const resolver = (await import(pathToFileURL(ROUTER_SCRIPT).href)) as ResolverModule;
      process.env.OMC_SKILL_STATES = '1';
      process.env.CLAUDE_CONFIG_DIR = fixture.configDir;
      process.env.HOME = fixture.home;
      expect(() => resolver.resolveOnDemandSkill('hud', undefined, { cwd: fixture.project }))
        .toThrow(/Skill hud is disabled \(list: disabled in user scope\)/);
    } finally {
      restoreEnv('OMC_SKILL_STATES', previous.OMC_SKILL_STATES);
      restoreEnv('CLAUDE_CONFIG_DIR', previous.CLAUDE_CONFIG_DIR);
      restoreEnv('HOME', previous.HOME);
      rmSync(fixture.root, { recursive: true, force: true });
    }
  });

  it('enforces skill states in a compact plugin layout with skill-bodies and shims', () => {
    const fixture = makeFixture();
    const pluginRoot = mkdtempSync(join(tmpdir(), 'omc-skill-router-states-plugin-'));
    try {
      mkdirSync(join(pluginRoot, 'skills'), { recursive: true });
      copyScriptLib(pluginRoot);
      for (const name of ['skill-router', 'hud']) {
        cpSync(join(SKILLS_DIR, name), join(pluginRoot, 'skills', name), { recursive: true });
      }
      expect(compactPluginSkillPayload(pluginRoot).errors).toEqual([]);
      const script = join(pluginRoot, 'skills', 'skill-router', 'resolve.mjs');
      const configPath = join(fixture.configDir, '.omc-config.json');
      writeConfig(configPath, { skills: { disabled: ['hud'] } });
      const denied = runRouter(fixture, ['hud'], { script });
      expect(denied.status).toBe(1);
      expect(denied.stdout).toBe('');
      expect(denied.stderr).toContain('Skill hud is disabled (list: disabled in user scope)');

      writeConfig(configPath, { skills: { enabled: ['hud'] } });
      const enabled = runRouter(fixture, ['hud'], { script });
      expect(enabled.status, enabled.stderr).toBe(0);
      expect(enabled.stdout.trim()).toBe(join(pluginRoot, 'skill-bodies', 'hud', 'SKILL.md'));
    } finally {
      rmSync(fixture.root, { recursive: true, force: true });
      rmSync(pluginRoot, { recursive: true, force: true });
    }
  });
});

describe('skill-router lexical selection', () => {
  // A deterministic lexical proxy for ordinary user requests. This is not a live
  // model test; it checks that catalog wording carries the terms a user uses.
  const STOP_WORDS = new Set([
    'a', 'an', 'the', 'and', 'or', 'for', 'to', 'of', 'in', 'on', 'at', 'with', 'from', 'by', 'as',
    'is', 'are', 'was', 'were', 'be', 'been', 'being', 'it', 'its', 'this', 'that', 'these', 'those',
    'my', 'your', 'our', 'their', 'me', 'you', 'we', 'they', 'i', 'do', 'does', 'did', 'can', 'could',
    'should', 'would', 'will', 'what', 'which', 'who', 'when', 'where', 'why', 'not', 'no', 'if', 'then',
    'than', 'so', 'but', 'about', 'into', 'over', 'after', 'before', 'up', 'out', 'off', 'also', 'just',
    'some', 'any', 'all', 'more', 'most', 'very', 'use', 'using', 'need', 'want', 'help', 'get', 'have',
    'has', 'had',
  ]);

  function normalize(token: string): string {
    if (token.length > 4 && token.endsWith('ies')) return `${token.slice(0, -3)}y`;
    if (token.length > 3 && token.endsWith('s') && !token.endsWith('ss')) return token.slice(0, -1);
    if (token.length > 5 && token.endsWith('ing')) return token.slice(0, -3);
    return token;
  }

  function tokenSet(text: string): Set<string> {
    return new Set(
      text
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .split(/\s+/)
        .filter((token) => token.length >= 2 && !STOP_WORDS.has(token))
        .map(normalize),
    );
  }

  const catalog = readFileSync(join(ROUTER_DIR, 'catalog.md'), 'utf8');
  const entries = [...catalog.matchAll(/^- `([a-z][a-z0-9-]+)` — (.+)$/gm)].map((match) => ({
    name: match[1],
    description: match[2],
  }));
  const docs = entries.map((entry) => ({
    name: entry.name,
    nameTokens: tokenSet(entry.name.replace(/-/g, ' ')),
    descriptionTokens: tokenSet(entry.description),
  }));
  const documentFrequency = new Map<string, number>();
  for (const doc of docs) {
    for (const token of new Set([...doc.nameTokens, ...doc.descriptionTokens])) {
      documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
    }
  }
  const idf = (token: string) => Math.log((docs.length + 1) / ((documentFrequency.get(token) ?? 0) + 1)) + 1;

  function pick(prompt: string): string {
    const promptTokens = tokenSet(prompt);
    let best = { name: '', score: -1 };
    for (const doc of docs) {
      let score = 0;
      for (const token of promptTokens) {
        if (doc.nameTokens.has(token)) score += idf(token) * 2;
        if (doc.descriptionTokens.has(token)) score += idf(token);
      }
      if (score > best.score || (score === best.score && doc.name < best.name)) best = { name: doc.name, score };
    }
    return best.name;
  }

  const paraphrasePrompts: Array<[string, string]> = [
    ['recall', 'I lost my place after a crash, help me figure out where I left off'],
    ['bro', 'explain that last technical paragraph in plain English'],
    ['stacked-delivery', 'split this feature into a chain of dependent pull requests'],
    ['mem-search', 'did we decide something about this earlier in a previous conversation?'],
    ['technical-writing', 'help me write a clear README for this package'],
    ['benchmark-checklist', 'before I trust this benchmark number, what should I check?'],
    ['how', 'walk me through how the authentication flow works'],
    ['principles', 'what engineering principles should guide this design?'],
    ['diagram', 'draw a mermaid chart of the request flow'],
    ['ask', 'get a second opinion from another AI model'],
    ['fix-ci', 'GitHub checks are red, fix the failing tests'],
    ['get-pr-comments', 'address the reviewer comments on my pull request'],
    ['trace', 'hunt down where this bug is coming from'],
    ['hud', 'change my status bar layout'],
    ['fix-merge-conflicts', 'resolve the conflict on my branch'],
  ];

  const heldOutPrompts: Array<[string, string]> = [
    ['recall', 'resume where I stopped before the session broke and tell me what to do next'],
    ['bro', 'put that dense explanation into simple words without dropping details'],
    ['stacked-delivery', 'break this into sequential pull requests that depend on each other'],
    ['mem-search', 'find the command we ran in an earlier chat on this repo'],
    ['technical-writing', 'draft an RFC and commit message for this change'],
    ['benchmark-checklist', 'what must I check before reporting this performance measurement?'],
    ['how', 'help me understand how this module is implemented before I edit it'],
    ['principles', 'give me design guidelines for writing this delegation brief'],
    ['diagram', 'show the control flow as a tree or diff'],
    ['ask', 'consult Codex and Gemini for their answers'],
    ['fix-ci', 'the PR check is failing, read the logs and make it green'],
    ['get-pr-comments', 'fetch and triage the review threads before I reply'],
    ['trace', 'test competing hypotheses for the root cause of this failure'],
    ['hud', 'configure the statusline presets and display elements'],
    ['fix-merge-conflicts', 'resolve the merge conflict keeping both changes'],
    ['accounts', 'rank or select among provider accounts'],
    ['sdd', 'run a spec-driven development workflow with interview and plan'],
    ['ketchup', 'catch me up on what happened since I last spoke'],
    ['reframe', 'give me the expert name for what I am building'],
    ['task-list', 'show and edit my task list'],
  ];

  it('selects the expected entry for the paraphrase prompts', () => {
    for (const [expected, prompt] of paraphrasePrompts) {
      expect(pick(prompt), prompt).toBe(expected);
    }
  });

  it('selects the expected entry for fresh held-out paraphrases', () => {
    for (const [expected, prompt] of heldOutPrompts) {
      expect(pick(prompt), prompt).toBe(expected);
    }
  });
});
