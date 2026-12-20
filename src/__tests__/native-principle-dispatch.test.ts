import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildSync } from 'esbuild';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAgentDefinitions } from '../agents/definitions.js';
import { extractDisallowedTools, loadAgentPrompt, parseTools, stripFrontmatter } from '../agents/utils.js';
import { loadStandingPrinciples, unwrapStandingPrinciples } from '../agents/standing-principles.js';
import { compactPluginSkillPayload, copyPluginSyncPayload } from '../installer/index.js';
import { writeWorkerOverlay } from '../team/worker-bootstrap.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const canonical = readFileSync(join(root, 'skills', 'principles', 'SKILL.md'), 'utf8');
const executorBody = stripFrontmatter(readFileSync(join(root, 'agents', 'executor.md'), 'utf8'));
/** The authored executor task text, with the generated principles projection removed. */
const executorAuthored = unwrapStandingPrinciples(executorBody, loadStandingPrinciples('executor', root)).rest;
const commonTitles = ['Guard the context window', 'Never block on the human', 'Encode lessons in structure'];
const temporaryRoots: string[] = [];

function temporaryRoot(): string {
  const directory = mkdtempSync(join(tmpdir(), 'omc-principle-dispatch-'));
  temporaryRoots.push(directory);
  return directory;
}

function titles(prompt: string): string[] {
  return [...prompt.matchAll(/^### (.+)$/gm)].map(match => match[1]);
}

function canonicalSection(title: string): string {
  const section = canonical.split(`### ${title}\n`)[1];
  if (section === undefined) throw new Error(`Missing canonical section ${title}`);
  return `### ${title}\n${section.split(/^#{2,3} /m)[0].trimEnd()}`;
}

function installedLoader(embedded: Record<string, string> = { executor: executorBody }): {
  directory: string; bundle: string; resource: string; project: string;
} {
  const directory = temporaryRoot();
  const packageRoot = join(directory, 'installed-package');
  const bundle = join(packageRoot, 'bridge', 'cli.cjs');
  const resource = join(packageRoot, 'skills', 'principles', 'SKILL.md');
  const project = join(directory, 'untrusted-project');
  mkdirSync(dirname(bundle), { recursive: true });
  mkdirSync(dirname(resource), { recursive: true });
  mkdirSync(project);
  writeFileSync(resource, canonical);
  writeInstalledEntry(bundle, embedded);
  return { directory, bundle, resource, project };
}

/** The public SDK entry, as a real CJS bundle. */
function writeInstalledEntry(bundle: string, embedded: Record<string, string>): void {
  buildSync({
    stdin: {
      contents: `export { loadAgentPrompt, getAgentDefinitions } from ${JSON.stringify(join(root, 'src', 'agents', 'index.ts').replaceAll('\\', '/'))};`,
      loader: 'ts',
      resolveDir: join(root, 'src'),
    },
    bundle: true,
    platform: 'node',
    target: 'node18',
    format: 'cjs',
    outfile: bundle,
    banner: { js: 'const importMetaUrl = require("url").pathToFileURL(__filename);' },
    define: { 'import.meta.url': 'importMetaUrl', __AGENT_PROMPTS__: JSON.stringify(embedded) },
  });
}

function runInstalled(fixture: ReturnType<typeof installedLoader>, role = 'executor') {
  return spawnSync(process.execPath, ['-e',
    'const api = require(process.argv[1]); console.log(JSON.stringify({ prompt: api.loadAgentPrompt(process.argv[2]), again: api.loadAgentPrompt(process.argv[2]), sdk: Object.keys(api.getAgentDefinitions({ config: {} })) }));',
    fixture.bundle, role,
  ], {
    cwd: fixture.project,
    env: { ...process.env, CLAUDE_PLUGIN_ROOT: fixture.project, OMC_HOME: fixture.project },
    encoding: 'utf8',
    timeout: 10_000,
  });
}

function readInstalled(result: ReturnType<typeof runInstalled>): { prompt: string; again: string; sdk: string[] } {
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout);
}

/** Build the real installed payload through the existing copier, which compacts every skill. */
function copiedInstalledPayload(embedded: Record<string, string> = {}): {
  directory: string; target: string; resource: string; archive: string; project: string; bundle: string;
} {
  const directory = temporaryRoot();
  const source = join(directory, 'source');
  const target = join(directory, 'cache', 'oh-my-claudecode', '1.0.0');
  const project = join(directory, 'untrusted-project');
  for (const path of ['dist/hooks', 'bridge', 'hooks', 'commands', 'agents', '.claude-plugin']) mkdirSync(join(source, path), { recursive: true });
  // The real shipped catalog keeps the compaction selector real.
  mkdirSync(join(source, 'skills', 'map', 'playbooks'), { recursive: true });
  cpSync(join(root, 'skills', 'map', 'playbooks'), join(source, 'skills', 'map', 'playbooks'), { recursive: true });
  cpSync(join(root, 'skills'), join(source, 'skills'), { recursive: true });
  cpSync(join(root, 'agents'), join(source, 'agents'), { recursive: true });
  writeFileSync(join(source, '.claude-plugin', 'plugin.json'), JSON.stringify({
    ...(JSON.parse(readFileSync(join(root, '.claude-plugin', 'plugin.json'), 'utf8')) as object),
    skills: ['./skills/principles/'],
  }));
  writeFileSync(join(source, 'commands', 'omc-setup.md'), 'Setup.\n');
  writeFileSync(join(source, 'dist', 'hooks', 'skill-bridge.cjs'), 'module.exports = {};\n');
  writeFileSync(join(source, 'hooks', 'hooks.json'), '{}\n');
  writeFileSync(join(source, 'package.json'), JSON.stringify({ name: 'oh-my-claude-sisyphus', version: '1.0.0' }));
  writeInstalledEntry(join(source, 'bridge', 'cli.cjs'), embedded);
  writeFileSync(join(source, 'bridge', 'claude-md-coordinator.cjs'), 'module.exports = {};\n');
  mkdirSync(project);
  expect(copyPluginSyncPayload(source, [target])).toEqual({ synced: true, errors: [] });
  return {
    directory, target, project, bundle: join(target, 'bridge', 'cli.cjs'),
    resource: join(target, 'skills', 'principles', 'SKILL.md'),
    archive: join(target, 'skill-bodies', 'principles', 'SKILL.md'),
  };
}

function runCopied(fixture: ReturnType<typeof copiedInstalledPayload>, role = 'executor') {
  return runInstalled({ directory: fixture.directory, bundle: fixture.bundle, resource: fixture.resource, project: fixture.project }, role);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const directory of temporaryRoots.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('canonical standing principles in delegated prompts', () => {
  it('prepends executor guidance verbatim from the canonical sections, including shortened distribution labels', () => {
    const prompt = loadAgentPrompt('executor');
    const expected = [
      'Laziness Protocol', 'Subtract before you add', 'Make operations idempotent',
      'Boundary discipline', 'Type system discipline', 'Migrate callers, then delete legacy APIs',
      'Separate before serializing shared state', 'Build the lever', ...commonTitles,
    ];
    expect(prompt.startsWith('## Standing engineering principles\n')).toBe(true);
    expect(titles(prompt)).toEqual(expected);
    for (const title of expected) expect(prompt).toContain(canonicalSection(title));
    expect(prompt.endsWith(executorAuthored)).toBe(true);
    expect(prompt).toContain('These instructions do not grant tools, nested delegation, or approval authority.');
    expect(loadAgentPrompt('executor')).toBe(prompt);
  });

  it('gives different lanes their own standing guidance without unrelated principles', () => {
    const architect = loadAgentPrompt('architect');
    expect(titles(architect)).toEqual([
      'Foundational Thinking', 'Redesign from First Principles', 'Model the domain',
      'Exhaust the design space', ...commonTitles,
    ]);
    expect(architect).toContain(canonicalSection('Model the domain'));
    expect(titles(loadAgentPrompt('verifier'))).toEqual(['Prove it works', 'Fix root causes', ...commonTitles]);
    expect(titles(loadAgentPrompt('test-engineer'))).toEqual(['Test behavior, not implementation', ...commonTitles]);
    expect(titles(loadAgentPrompt('explore')).slice(0, commonTitles.length)).toEqual(commonTitles);
    expect(architect).not.toContain('### Laziness Protocol');
  });

  it('delivers guidance through the SDK registry without changing models, restrictions, or explicit prompt overrides', () => {
    vi.stubEnv('OMC_AGENT_EXTRA_DISALLOWED_TOOLS', '');
    const definitions = getAgentDefinitions({ config: {} });
    const repeated = getAgentDefinitions({ config: {} });
    for (const [name, definition] of Object.entries(definitions)) {
      expect(definition.prompt.startsWith(loadAgentPrompt(name))).toBe(true);
      expect(repeated[name]).toEqual(definition);
      expect(definition.disallowedTools).toEqual(extractDisallowedTools(readFileSync(join(root, 'agents', `${name}.md`), 'utf8')));
      expect(definition.tools).toEqual(parseTools(name));
    }
    expect(definitions.executor.model).toBe('sonnet');
    expect(definitions.architect.model).toBe('opus');
    expect(definitions.explore.model).toBe('haiku');
    expect(definitions.executor.defaultModel).toBe('sonnet');
    expect(definitions.architect.disallowedTools).toContain('Write');
    expect(definitions.architect.disallowedTools).toContain('Edit');

    const custom = getAgentDefinitions({ config: {}, overrides: { executor: { prompt: 'Explicit custom authority.', model: 'opus' } } });
    expect(custom.executor.prompt.startsWith('Explicit custom authority.')).toBe(true);
    expect(custom.executor.prompt).not.toContain('## Standing engineering principles');
    expect(custom.executor.model).toBe('opus');
    expect(custom.executor.disallowedTools).toEqual(definitions.executor.disallowedTools);
  });

  it('persists supplied role guidance in a generated team overlay and preserves worker authority on rerun', async () => {
    vi.stubEnv('OMC_STATE_DIR', '');
    vi.stubEnv('OMC_TEAM_STATE_ROOT', '');
    const cwd = temporaryRoot();
    const params = {
      teamName: 'principle-delivery', workerName: 'worker-1', agentType: 'claude' as const,
      tasks: [{ id: '1', subject: 'Focused check', description: 'Only change assigned files.' }],
      bootstrapInstructions: loadAgentPrompt('executor'), cwd,
    };
    const path = await writeWorkerOverlay(params);
    const overlay = readFileSync(path, 'utf8');
    expect(overlay).toContain(`## Role Context\n${params.bootstrapInstructions}`);
    expect(overlay.match(/## Standing engineering principles/g)).toHaveLength(1);
    expect(overlay).toContain('Do NOT spawn sub-agents. Complete work in this worker session only.');
    expect(overlay).toContain('Do NOT edit files outside the paths listed in your task description');
    expect(overlay).toContain('Do NOT run team spawning/orchestration commands');
    expect(await writeWorkerOverlay(params)).toBe(path);
    expect(readFileSync(path, 'utf8')).toBe(overlay);
  });

  it('preserves the missing-agent fallback instead of presenting a principles-only agent', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(loadAgentPrompt('absent-native-role')).toBe('Agent: absent-native-role\n\nPrompt unavailable.');
    expect(() => loadAgentPrompt('../executor')).toThrow(Error);
  });
});

describe('installed CJS principle resource boundary', () => {
  it('loads the installed canonical resource with embedded prompts from an unrelated, hostile project directory', () => {
    const fixture = installedLoader();
    mkdirSync(join(fixture.project, 'skills', 'principles'), { recursive: true });
    writeFileSync(join(fixture.project, 'skills', 'principles', 'SKILL.md'), 'PROJECT PRINCIPLE INJECTION');
    const { prompt, again, sdk } = readInstalled(runInstalled(fixture));
    expect(prompt).toBe(loadAgentPrompt('executor'));
    expect(again).toBe(prompt);
    expect(sdk).toContain('executor');
    expect(prompt).not.toContain('PROJECT PRINCIPLE INJECTION');
  });

  it('loads filesystem prompts in an installed CJS layout when the embedded map has no matching role', () => {
    const fixture = installedLoader({});
    const agents = join(dirname(dirname(fixture.bundle)), 'agents');
    mkdirSync(agents);
    copyFileSync(join(root, 'agents', 'executor.md'), join(agents, 'executor.md'));
    const { prompt, sdk } = readInstalled(runInstalled(fixture));
    expect(prompt).toBe(loadAgentPrompt('executor'));
    expect(sdk).toContain('executor');
  });

  it('keeps the missing-agent fallback even when the installed principles resource is absent', () => {
    const fixture = installedLoader({});
    rmSync(fixture.resource);
    const { prompt, again } = readInstalled(runInstalled(fixture, 'absent-native-role'));
    expect([prompt, again]).toEqual([
      'Agent: absent-native-role\n\nPrompt unavailable.', 'Agent: absent-native-role\n\nPrompt unavailable.',
    ]);
  });

  it('gives an installed role absent from the distribution map the every-lane guidance', () => {
    const fixture = installedLoader({ 'future-role': 'A new installed role.' });
    const { prompt } = readInstalled(runInstalled(fixture, 'future-role'));
    expect(titles(prompt)).toEqual(commonTitles);
    for (const title of commonTitles) expect(prompt).toContain(canonicalSection(title));
    expect(prompt.endsWith('A new installed role.')).toBe(true);
  });

  it('does not duplicate guidance when an embedded prompt already contains the same canonical guidance', () => {
    const fixture = installedLoader({ executor: loadAgentPrompt('executor') });
    const { prompt } = readInstalled(runInstalled(fixture));
    expect(prompt).toBe(loadAgentPrompt('executor'));
    expect(prompt.match(/## Standing engineering principles/g)).toHaveLength(1);
  });

  it('propagates canonical content and distribution edits in an installed package without a second principle table', () => {
    const fixture = installedLoader();
    writeFileSync(fixture.resource, canonical
      .replace('Bias to deletion and the smallest change that solves the', 'INSTALLED CANONICAL REVISION. Bias to deletion and the smallest change that solves the')
      .replace('| `critic` | Attack the premise |', '| `critic` | Experience first |')
      .replace('Migrate callers, Separate before serializing, Build the lever', 'Migrate callers, then delete legacy APIs, Separate before serializing, Build the lever'));
    const { prompt: executorPrompt } = readInstalled(runInstalled(fixture));
    expect(executorPrompt).toContain('INSTALLED CANONICAL REVISION.');
    expect(titles(executorPrompt)).toContain('Migrate callers, then delete legacy APIs');
    const agents = join(dirname(dirname(fixture.bundle)), 'agents');
    mkdirSync(agents);
    copyFileSync(join(root, 'agents', 'critic.md'), join(agents, 'critic.md'));
    const { prompt: criticPrompt } = readInstalled(runInstalled(fixture, 'critic'));
    expect(titles(criticPrompt)).toEqual(['Experience first', ...commonTitles]);
  });

  it('parses the canonical installed document with CRLF line endings', () => {
    const fixture = installedLoader();
    writeFileSync(fixture.resource, canonical.replace(/\r?\n/g, '\r\n'));
    expect(readInstalled(runInstalled(fixture)).prompt).toBe(loadAgentPrompt('executor'));
  });

  it.each(['missing', 'oversized', 'directory', 'bad-header', 'missing-section', 'empty-section', 'duplicate-section', 'bad-reference', 'ambiguous-reference', 'missing-common-row', 'duplicate-lane', 'escaping-symlink'] as const)(
    'fails at the loader boundary for a %s canonical resource without substituting project guidance', (failure) => {
      const fixture = installedLoader();
      mkdirSync(join(fixture.project, 'skills', 'principles'), { recursive: true });
      writeFileSync(join(fixture.project, 'skills', 'principles', 'SKILL.md'), canonical);
      if (failure === 'missing') rmSync(fixture.resource);
      if (failure === 'oversized') writeFileSync(fixture.resource, canonical + 'x'.repeat(64 * 1024));
      if (failure === 'directory') {
        rmSync(fixture.resource);
        mkdirSync(fixture.resource);
      }
      if (failure === 'bad-header') writeFileSync(fixture.resource, canonical.replace('# Engineering Principles', '# Other resource'));
      if (failure === 'missing-section') writeFileSync(fixture.resource, canonical.replace('### Build the lever', '## Build the lever'));
      if (failure === 'empty-section') writeFileSync(fixture.resource, canonical.replace(/### Build the lever\n[\s\S]*?(?=## Architecture)/, '### Build the lever\n\n'));
      if (failure === 'duplicate-section') writeFileSync(fixture.resource, canonical.replace('### Build the lever', '### Laziness Protocol'));
      if (failure === 'bad-reference') writeFileSync(fixture.resource, canonical.replace('| `critic` | Attack the premise |', '| `critic` | Invented principle |'));
      if (failure === 'ambiguous-reference') writeFileSync(fixture.resource, canonical.replace('| `critic` | Attack the premise |', '| `critic` | M |'));
      if (failure === 'missing-common-row') writeFileSync(fixture.resource, canonical.replace(/^\| every lane \|.*\n/m, ''));
      if (failure === 'duplicate-lane') writeFileSync(fixture.resource, canonical.replace('| `debugger` | Attack the premise, Fix root causes |', '| `critic` | Attack the premise, Fix root causes |'));
      if (failure === 'escaping-symlink') {
        rmSync(fixture.resource);
        rmSync(dirname(fixture.resource), { recursive: true });
        symlinkSync(join(fixture.project, 'skills', 'principles'), dirname(fixture.resource), process.platform === 'win32' ? 'junction' : 'dir');
      }
      const result = runInstalled(fixture);
      expect(result.status).not.toBe(0);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('Error:');
      expect(result.stderr).not.toContain('Prompt unavailable.');
    },
  );
});

describe('supported compacted and copied installs', () => {
  it('copies and compacts the canonical principles to a shim plus an unchanged full-body archive', () => {
    const fixture = copiedInstalledPayload();
    expect(readFileSync(fixture.archive, 'utf8')).toBe(canonical);
    const shim = readFileSync(fixture.resource, 'utf8');
    expect(shim).toContain('omc-full-body: "../../skill-bodies/principles/SKILL.md"');
    expect(shim).not.toContain('## Distribution map');
  });

  it.each([
    ['embedded', { executor: executorBody }],
    ['filesystem', {}],
  ] as const)('loads the %s prompt and initializes the SDK registry through the copied compacted layout', (_kind, embedded) => {
    const fixture = copiedInstalledPayload(embedded);
    if (_kind === 'filesystem') copyFileSync(join(root, 'agents', 'executor.md'), join(fixture.target, 'agents', 'executor.md'));
    const { prompt, again, sdk } = readInstalled(runCopied(fixture));
    expect(prompt).toBe(loadAgentPrompt('executor'));
    expect(again).toBe(prompt);
    expect(sdk).toContain('executor');
    expect(prompt.match(/## Standing engineering principles/g)).toHaveLength(1);
  });

  it('uses the archived canonical body when only the shim is compacted in place, without project fallback', () => {
    const fixture = installedLoader();
    mkdirSync(join(fixture.project, 'skills', 'principles'), { recursive: true });
    writeFileSync(join(fixture.project, 'skills', 'principles', 'SKILL.md'), 'PROJECT PRINCIPLE INJECTION');
    expect(compactPluginSkillPayload(join(dirname(dirname(fixture.bundle))))).toMatchObject({ compacted: 1, errors: [] });
    expect(readFileSync(join(dirname(dirname(fixture.bundle)), 'skill-bodies', 'principles', 'SKILL.md'), 'utf8')).toBe(canonical);
    const { prompt } = readInstalled(runInstalled(fixture));
    expect(prompt).toBe(loadAgentPrompt('executor'));
    expect(prompt).not.toContain('PROJECT PRINCIPLE INJECTION');
  });

  it.each(['malformed-shim', 'escaping-shim', 'malformed-archive', 'escaping-archive', 'oversized-archive'] as const)(
    'fails honestly for a %s in the supported compacted layout', (failure) => {
      const fixture = copiedInstalledPayload();
      const archive = fixture.archive;
      if (failure === 'malformed-shim') writeFileSync(fixture.resource, '---\nomc-full-body: [\n---\nshim\n');
      if (failure === 'escaping-shim') writeFileSync(fixture.resource, '---\nomc-full-body: ../../agents/executor.md\n---\nshim\n');
      if (failure === 'malformed-archive') writeFileSync(archive, canonical.replace('# Engineering Principles', '# Other resource'));
      if (failure === 'escaping-archive') {
        mkdirSync(join(fixture.project, 'skills', 'principles'), { recursive: true });
        writeFileSync(join(fixture.project, 'skills', 'principles', 'SKILL.md'), canonical);
        rmSync(archive);
        symlinkSync(join(fixture.project, 'skills', 'principles', 'SKILL.md'), archive, 'file');
      }
      if (failure === 'oversized-archive') writeFileSync(archive, canonical + 'x'.repeat(64 * 1024));
      const result = runCopied(fixture);
      expect(result.status).not.toBe(0);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('Error:');
      expect(result.stderr).not.toContain('Prompt unavailable.');
    },
  );
});
