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
} from 'fs';
import { tmpdir } from 'os';
import { dirname, join, win32 } from 'path';
import { fileURLToPath } from 'url';
import { isPathInsideOrEqual } from '../features/builtin-skills/skills.js';
import { loadPlaybookCatalog } from '../features/builtin-skills/playbooks.js';
import { compactPluginSkillPayload, copyPluginSyncPayload } from '../installer/index.js';
import { parseFrontmatter } from '../utils/frontmatter.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = join(__dirname, '..', '..');
const PLUGIN_JSON = join(REPO_ROOT, '.claude-plugin', 'plugin.json');
const SKILLS_DIR = join(REPO_ROOT, 'skills');
const COMMANDS_DIR = join(REPO_ROOT, 'commands');
const PLAYBOOK_CATALOG = loadPlaybookCatalog(SKILLS_DIR);
const COMPACT_PLUGIN_SKILL_BUDGET_BYTES = 64 * 1024;
const COMPACT_PLUGIN_SKILL_PER_FILE_BUDGET_BYTES = 2 * 1024;

function readPluginJson(): { skills?: unknown; commands?: unknown } {
  return JSON.parse(readFileSync(PLUGIN_JSON, 'utf-8')) as { skills?: unknown; commands?: unknown };
}

function bundledSkillDirs(): string[] {
  return readdirSync(SKILLS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(SKILLS_DIR, entry.name, 'SKILL.md')))
    .map((entry) => entry.name)
    .sort();
}

function pluginSkillDirs(): string[] {
  const { skills } = readPluginJson();
  expect(Array.isArray(skills)).toBe(true);
  return (skills as string[])
    .map((skillPath) => skillPath.replace(/^\.\/skills\//, '').replace(/\/$/, ''))
    .sort();
}

function skillPayloadBytes(root: string): number {
  return readdirSync(join(root, 'skills'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(root, 'skills', entry.name, 'SKILL.md')))
    .reduce((total, entry) => total + readFileSync(join(root, 'skills', entry.name, 'SKILL.md')).length, 0);
}

/** Model-invocable shims only: manual skills (`disable-model-invocation: true`) are not listed to the model. */
function contextPayloadBytes(root: string): number {
  return readdirSync(join(root, 'skills'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(root, 'skills', entry.name, 'SKILL.md')))
    .filter((entry) => parseFrontmatter(readFileSync(join(root, 'skills', entry.name, 'SKILL.md'), 'utf-8')).metadata['disable-model-invocation'] !== 'true')
    .reduce((total, entry) => total + readFileSync(join(root, 'skills', entry.name, 'SKILL.md')).length, 0);
}

describe('plugin skill context budget gate (issues #2943, #2986)', () => {
  it('registers every bundled skill through plugin.json with concise native skill shims', () => {
    const defaultSkillDirs = pluginSkillDirs();
    const allSkillDirs = bundledSkillDirs();

    // 5.0.0 retired 15 legacy skills; the bundled surface is intentionally smaller.
    expect(allSkillDirs.length).toBeGreaterThan(20);
    expect(defaultSkillDirs).toEqual(allSkillDirs);
  });

  it('compacts installed plugin SKILL.md files while archiving full on-demand skill bodies', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'omc-plugin-skill-budget-'));
    try {
      cpSync(SKILLS_DIR, join(tempRoot, 'skills'), { recursive: true });
      const originalBytes = skillPayloadBytes(tempRoot);

      const result = compactPluginSkillPayload(tempRoot);
      const compactBytes = skillPayloadBytes(tempRoot);
      const contextBytes = contextPayloadBytes(tempRoot);
      const allSkillDirs = bundledSkillDirs();

      expect(result.errors).toEqual([]);
      expect(result.compacted).toBe(allSkillDirs.length);
      // Precondition: the uncompacted payload is still large enough that
      // compaction is doing real work. Lowered from 400KB after the 5.0.0
      // retirement removed 15 skills from the bundled surface.
      expect(originalBytes).toBeGreaterThan(300 * 1024);
      expect(contextBytes).toBeLessThan(COMPACT_PLUGIN_SKILL_BUDGET_BYTES);
      expect(result.totalBytes).toBe(compactBytes);
      expect(result.contextBytes).toBe(contextBytes);

      for (const skillDir of allSkillDirs) {
        const shimPath = join(tempRoot, 'skills', skillDir, 'SKILL.md');
        const archivePath = join(tempRoot, 'skill-bodies', skillDir, 'SKILL.md');
        const shim = readFileSync(shimPath, 'utf-8');
        const archived = readFileSync(archivePath, 'utf-8');
        const source = readFileSync(join(SKILLS_DIR, skillDir, 'SKILL.md'), 'utf-8');

        expect(Buffer.byteLength(shim), `${skillDir} compact shim size`).toBeLessThan(COMPACT_PLUGIN_SKILL_PER_FILE_BUDGET_BYTES);
        const ownsRecipes = skillDir === 'map' || Object.values(PLAYBOOK_CATALOG.recipes).some((recipe) => recipe.owner === skillDir);
        // The shim keeps both selector forms and the relative pointers only
        // when it owns a catalog; the exact contract lives in
        // tests/native-fusion/native-guidance.test.mts.
        expect(shim.includes('--playbook ID or --playbook=ID'),
          `${skillDir} shim keeps the selector only when it owns a catalog`).toBe(ownsRecipes);
        expect(shim, `${skillDir} shim should point to archived body`).toContain(`../../skill-bodies/${skillDir}/SKILL.md`);
        expect(shim, `${skillDir} shim should instruct native loaders`).toContain('Read and follow the full skill body at');
        expect(shim, `${skillDir} shim should expose runtime body override`).toContain('omc-full-body:');
        expect(shim, `${skillDir} shim should prefer plugin root env vars`).toContain(
          `\${CLAUDE_PLUGIN_ROOT:-\${OMC_PLUGIN_ROOT}}/skill-bodies/${skillDir}/SKILL.md`,
        );
        expect(shim, `${skillDir} shim should define the plugin root as the parent of skills and skill-bodies`).toContain(
          'Plugin root: parent of `skills/` and `skill-bodies/`',
        );
        expect(shim, `${skillDir} shim should reject file-relative skill-bodies lookup`).toContain(
          `not \`skills/${skillDir}/\``,
        );
        expect(shim, `${skillDir} shim should not instruct ambiguous SKILL.md-relative resolution`).not.toContain(
          'Resolve that path relative to this SKILL.md file',
        );
        expect(archived, `${skillDir} full skill body should be preserved`).toBe(source);
      }
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('uses platform-safe containment for archived full-body skill paths', () => {
    const winRoot = 'C:\\Users\\me\\.claude\\plugins\\cache\\omc\\oh-my-claudecode\\4.13.7';
    const winArchivedBody = win32.join(winRoot, 'skill-bodies', 'plan', 'SKILL.md');
    const winEscapedBody = win32.join(winRoot, '..', 'other-plugin', 'SKILL.md');

    expect(isPathInsideOrEqual(winRoot, winArchivedBody)).toBe(true);
    expect(isPathInsideOrEqual(winRoot, winEscapedBody)).toBe(false);
  });

  it('preserves BOM-prefixed plugin skill frontmatter when compacting shims', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'omc-plugin-skill-bom-'));
    const skillDir = join(tempRoot, 'skills', 'plan');
    mkdirSync(skillDir, { recursive: true });
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '\uFEFF---\nname: omc-plan\ndescription: Plan work\naliases: [plan]\nargument-hint: <goal>\npipeline: [ralplan, execute]\n---\nFull plan instructions.\n',
    );

    try {
      const result = compactPluginSkillPayload(tempRoot);
      const shim = readFileSync(join(skillDir, 'SKILL.md'), 'utf-8');

      expect(result.errors).toEqual([]);
      expect(result.compacted).toBe(1);
      expect(shim).toContain('name: omc-plan');
      expect(shim).toContain('aliases: [plan]');
      expect(shim).toContain('argument-hint: <goal>');
      expect(shim).toContain('pipeline: [ralplan, execute]');
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('counts only model-invocable skills toward the context total and checks every shim per file', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'omc-plugin-skill-manual-budget-'));
    const manualDir = join(tempRoot, 'skills', 'manual-only');
    const autoDir = join(tempRoot, 'skills', 'auto-invoked');
    const manualSource = `---\nname: manual-only\ndescription: Manual entrypoint\ndisable-model-invocation: true\n---\n\n${'Manual body line.\n'.repeat(6000)}`;
    const autoSource = '---\nname: auto-invoked\ndescription: Model entrypoint\n---\n\nAuto body.\n';
    mkdirSync(manualDir, { recursive: true });
    mkdirSync(autoDir, { recursive: true });
    writeFileSync(join(manualDir, 'SKILL.md'), manualSource);
    writeFileSync(join(autoDir, 'SKILL.md'), autoSource);

    try {
      // Precondition: the manual source alone exceeds the whole context budget.
      expect(Buffer.byteLength(manualSource)).toBeGreaterThan(COMPACT_PLUGIN_SKILL_BUDGET_BYTES);

      const result = compactPluginSkillPayload(tempRoot);
      const manualShim = readFileSync(join(manualDir, 'SKILL.md'), 'utf-8');
      const autoShim = readFileSync(join(autoDir, 'SKILL.md'), 'utf-8');

      expect(result.errors).toEqual([]);
      expect(result.compacted).toBe(2);
      expect(manualShim).toContain('disable-model-invocation: true');
      expect(Buffer.byteLength(manualShim), 'manual shim size').toBeLessThan(COMPACT_PLUGIN_SKILL_PER_FILE_BUDGET_BYTES);
      expect(Buffer.byteLength(autoShim), 'model-invocable shim size').toBeLessThan(COMPACT_PLUGIN_SKILL_PER_FILE_BUDGET_BYTES);
      expect(result.totalBytes).toBe(Buffer.byteLength(manualShim) + Buffer.byteLength(autoShim));
      expect(result.contextBytes).toBe(Buffer.byteLength(autoShim));
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('keeps bundled skills discoverable and manually callable', () => {
    expect(readPluginJson().commands).toBe('./commands/');

    const registeredSkillDirs = pluginSkillDirs();
    for (const skillDir of bundledSkillDirs()) {
      const skillContent = readFileSync(join(SKILLS_DIR, skillDir, 'SKILL.md'), 'utf-8');
      const frontmatterName = skillContent.match(/^name:\s*(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g, '') ?? skillDir;
      expect(registeredSkillDirs).toContain(skillDir);

      const commandPath = join(COMMANDS_DIR, `${frontmatterName}.md`);
      if (existsSync(commandPath)) {
        const commandContent = readFileSync(commandPath, 'utf-8');
        const expectedSkillPath = skillDir === 'learner' ? 'skills/skillify/SKILL.md' : `skills/${skillDir}/SKILL.md`;
        expect(commandContent).toContain(expectedSkillPath);
        expect(commandContent).toContain('$ARGUMENTS');
      }
    }
  });

  it('materializes declared plugin command wrappers into cache sync targets', () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'omc-plugin-commands-cache-'));
    try {
      const sourceRoot = join(tempRoot, 'source');
      const targetRoot = join(tempRoot, 'cache', 'omc', 'oh-my-claudecode', '4.14.1');
      mkdirSync(join(sourceRoot, '.claude-plugin'), { recursive: true });
      mkdirSync(join(sourceRoot, 'commands'), { recursive: true });
      mkdirSync(join(sourceRoot, 'dist', 'hooks'), { recursive: true });
      mkdirSync(join(sourceRoot, 'bridge'), { recursive: true });
      mkdirSync(join(sourceRoot, 'hooks'), { recursive: true });
      mkdirSync(join(sourceRoot, 'skills', 'plan'), { recursive: true });
      writeFileSync(join(sourceRoot, '.claude-plugin', 'plugin.json'), JSON.stringify({
        name: 'oh-my-claudecode',
        commands: './commands/',
        skills: ['./skills/plan/'],
      }, null, 2));
      writeFileSync(join(sourceRoot, 'commands', 'omc-setup.md'), 'Read skills/omc-setup/SKILL.md and pass $ARGUMENTS.\n');
      writeFileSync(join(sourceRoot, 'dist', 'hooks', 'skill-bridge.cjs'), 'console.log("skill bridge");\n');
      writeFileSync(join(sourceRoot, 'bridge', 'cli.cjs'), 'console.log("bridge");\n');
      writeFileSync(join(sourceRoot, 'bridge', 'claude-md-coordinator.cjs'), 'console.log("CLAUDE.md coordinator");\n');
      writeFileSync(join(sourceRoot, 'hooks', 'hooks.json'), '{}\n');
      writeFileSync(join(sourceRoot, 'skills', 'plan', 'SKILL.md'), 'name: plan\n');
      writeFileSync(join(sourceRoot, 'package.json'), JSON.stringify({ name: 'oh-my-claude-sisyphus', version: '4.14.1' }));

      const result = copyPluginSyncPayload(sourceRoot, [targetRoot]);

      expect(result.errors).toEqual([]);
      expect(result.synced).toBe(true);

      const manifest = JSON.parse(
        readFileSync(join(targetRoot, '.claude-plugin', 'plugin.json'), 'utf-8')
      ) as { commands?: string; skills?: string[] };
      expect(manifest.commands).toBe('./commands/');
      expect(manifest.skills).toEqual(['./skills/plan/']);
      expect(existsSync(join(targetRoot, 'commands'))).toBe(true);
      expect(readFileSync(join(targetRoot, 'commands', 'omc-setup.md'), 'utf-8')).toContain('$ARGUMENTS');
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('preserves deprecated slash aliases as command wrappers', () => {
    // learner.md was retired in 5.0.0; psm remains the surviving command alias.
    expect(readFileSync(join(COMMANDS_DIR, 'psm.md'), 'utf-8')).toContain('skills/project-session-manager/SKILL.md');
    expect(existsSync(join(COMMANDS_DIR, 'learner.md'))).toBe(false);
  });
});
