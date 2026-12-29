import { describe, expect, it } from 'vitest';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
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
const ROUTER_DIR = join(SKILLS_DIR, 'skill-router');
const ROUTER_SCRIPT = join(ROUTER_DIR, 'resolve.mjs');

type ResolverModule = {
  resolveOnDemandSkill: (name: string, scriptDir?: string) => string;
};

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

      mkdirSync(join(pluginRoot, 'skills'), { recursive: true });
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
    } finally {
      rmSync(standaloneRoot, { recursive: true, force: true });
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
});
