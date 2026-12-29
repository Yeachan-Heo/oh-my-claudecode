import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createBuiltinSkills, clearSkillsCache } from '../features/builtin-skills/skills.js';
import { parseTools } from '../agents/utils.js';
import { parseFrontmatter } from '../utils/frontmatter.js';

const requireFromHere = createRequire(import.meta.url);
const yaml = requireFromHere('js-yaml') as { load: (source: string) => unknown };
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SKILLS_DIR = join(REPO_ROOT, 'skills');
const COMMANDS_DIR = join(REPO_ROOT, 'commands');
const AGENTS_DIR = join(REPO_ROOT, 'agents');
const KEYWORD_DETECTOR = join(REPO_ROOT, 'scripts', 'keyword-detector.mjs');
const SHIM_DESCRIPTION_BUDGET = 240;
// Always-on listing ratchets: the sums may shrink but must not grow.
// Skills without disable-model-invocation plus commands, each entry counted as
// `oh-my-claudecode:<name>` plus its description; agent descriptions alone.
// A name present in both commands/ and skills/ (e.g. hud) is counted once per file.
// Includes the registered omc- prefixes on plan and review.
// Raising a limit: change the constant in the same PR that adds the always-on
// text, and state the new size and the reason in that PR's description.
const ALWAYS_ON_SKILL_AND_COMMAND_CHARS = 3320;
const ALWAYS_ON_AGENT_DESCRIPTION_CHARS = 1528;
const MODEL_INVOKED_SKILL_COUNT_BUDGET = 25;
const MODEL_INVOKED_SKILL_DESCRIPTION_BUDGET_CHARS = 2040;

function shippedSkillNames(skillsDir: string = SKILLS_DIR): string[] {
  return readdirSync(skillsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(skillsDir, entry.name, 'SKILL.md')))
    .map((entry) => entry.name)
    .sort();
}

function markdownFiles(dir: string): string[] {
  return readdirSync(dir).filter((file) => file.endsWith('.md')).sort();
}

function parseMarkdownFrontmatter(path: string): Record<string, unknown> {
  const content = readFileSync(path, 'utf-8');
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) throw new Error(`${path} is missing YAML frontmatter`);

  const parsed = yaml.load(match[1]);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${path} frontmatter must be a YAML mapping`);
  }
  return parsed as Record<string, unknown>;
}

function parseShippedSkillFrontmatter(skillName: string): Record<string, unknown> {
  return parseMarkdownFrontmatter(join(SKILLS_DIR, skillName, 'SKILL.md'));
}

function listingEntryLength(name: string, description: unknown): number {
  const text = typeof description === 'string' ? description : '';
  return `oh-my-claudecode:${name}`.length + text.length;
}

// DEBUG_LISTING=1 prints the name and description length of every listed entry.
function logListingEntry(kind: 'skill' | 'command', name: string, description: unknown): number {
  const text = typeof description === 'string' ? description : '';
  if (process.env.DEBUG_LISTING === '1') {
    console.log(`DEBUG_LISTING ${kind} ${name} name=${`oh-my-claudecode:${name}`.length} description=${text.length}`);
  }
  return listingEntryLength(name, description);
}

/** Characters of the always-on skill and command listing; manual skills are skipped. */
function skillAndCommandListingChars(skillsDir: string, commandsDir: string): number {
  let chars = 0;
  for (const skillName of shippedSkillNames(skillsDir)) {
    const metadata = parseMarkdownFrontmatter(join(skillsDir, skillName, 'SKILL.md'));
    if (metadata['disable-model-invocation'] === true) continue;
    const registeredName = typeof metadata.name === 'string' && metadata.name ? metadata.name : skillName;
    chars += logListingEntry('skill', registeredName, metadata.description);
  }
  for (const file of markdownFiles(commandsDir)) {
    const metadata = parseMarkdownFrontmatter(join(commandsDir, file));
    chars += logListingEntry('command', file.slice(0, -'.md'.length), metadata.description);
  }
  return chars;
}

describe('shipped skill frontmatter', () => {
  it('parses every shipped SKILL.md frontmatter with a real YAML parser', () => {
    const skills = shippedSkillNames();
    expect(skills.length).toBeGreaterThan(0);

    for (const skillName of skills) {
      expect(() => parseShippedSkillFrontmatter(skillName), `${skillName} frontmatter`).not.toThrow();
    }
  });

  it('keeps model-invoked descriptions within the compact plugin shim budget', () => {
    for (const skillName of shippedSkillNames()) {
      const metadata = parseShippedSkillFrontmatter(skillName);
      const description = metadata.description;
      expect(typeof description, `${skillName} description must be a string`).toBe('string');

      // Manual-only entrypoints declare `disable-model-invocation`, so their
      // description is never used as an autonomous trigger and may keep full
      // prose. Every model-invoked skill must fit the native shim budget so its
      // trigger is not cut mid-sentence.
      if (metadata['disable-model-invocation'] === true) {
        continue;
      }
      expect((description as string).length, `${skillName} description length`).toBeLessThanOrEqual(SHIM_DESCRIPTION_BUDGET);
    }
  });

  it('keeps aside, effort-estimate and issue-create manual-only, so their entries stay out of the always-on listing', () => {
    for (const skillName of ['aside', 'effort-estimate', 'issue-create']) {
      expect(parseShippedSkillFrontmatter(skillName)['disable-model-invocation'], skillName).toBe(true);
    }
  });

  it('never routes a manual-only skill through the keyword detector', () => {
    // The detector names its skill targets as quoted literals. A skill with
    // disable-model-invocation cannot be called through the Skill tool, so a
    // detector target must stay model-invoked.
    // The ralplan follow-up phase set and the phase normaliser name phases, not skills (`handoff` is one of them), so they are left out.
    // The banter filter lists typed keyword texts (`ultrawork` is one), not skill targets, so it is left out too.
    const detector = readFileSync(KEYWORD_DETECTOR, 'utf-8')
      .replace(/const RALPLAN_FOLLOWUP_TERMINAL_PHASES = new Set\(\[[\s\S]*?\]\);/, '')
      .replace(/\[[^\]]*\]\.includes\(normalizedKeyword\)/, '')
      .split('\n')
      .filter((line) => !/\bphase\b/i.test(line))
      .join('\n');
    for (const skillName of shippedSkillNames()) {
      if (parseShippedSkillFrontmatter(skillName)['disable-model-invocation'] !== true) continue;
      const quotedTarget = new RegExp(`['"\`]${skillName}['"\`]`);
      expect(quotedTarget.test(detector), `${skillName} is a keyword-detector target`).toBe(false);
    }
  });

  it('keeps diagram positive and skip criteria intact within the shim budget', () => {
    const description = parseShippedSkillFrontmatter('diagram').description;
    expect(typeof description).toBe('string');
    expect((description as string).length).toBeLessThanOrEqual(SHIM_DESCRIPTION_BUDGET);
    expect(description).toContain('control flow');
    expect(description).toContain('Mermaid diagram');
    expect(description).toContain('or diff');
    expect(description).toContain('Skip it when prose already answers the question');
  });

  it('keeps shell positional parameters out of skill code blocks', () => {
    // Claude Code substitutes $0-$9 in skill content with the invocation arguments before the shell runs a block,
    // so a positional parameter in a code block loses its meaning. Use stdin, a for loop over "$@", or another name.
    const offenders: string[] = [];
    for (const skillName of shippedSkillNames()) {
      let inFence = false;
      readFileSync(join(SKILLS_DIR, skillName, 'SKILL.md'), 'utf-8').split('\n').forEach((line, index) => {
        if (/^\s*(```|~~~)/.test(line)) {
          inFence = !inFence;
          return;
        }
        if (inFence && /\$(\d|\{\d)/.test(line)) offenders.push(`${skillName}:${index + 1}`);
      });
    }
    expect(offenders).toEqual([]);
  });

  it('keeps the model-invoked skill surface within the adaptive budget and every other skill user-callable', () => {
    let modelInvoked = 0;
    let descriptionChars = 0;
    for (const skillName of shippedSkillNames()) {
      const metadata = parseShippedSkillFrontmatter(skillName);
      if (metadata['disable-model-invocation'] === true) {
        // On-demand skills stay discoverable and callable by the user even when the model does not list them.
        expect(metadata['user-invocable'], `${skillName} user-invocable`).not.toBe(false);
        expect(typeof metadata.description === 'string' && metadata.description.length > 0, `${skillName} description`).toBe(true);
        continue;
      }
      modelInvoked += 1;
      descriptionChars += (metadata.description as string).length;
    }

    expect(modelInvoked, 'model-invoked skill count').toBeLessThanOrEqual(MODEL_INVOKED_SKILL_COUNT_BUDGET);
    expect(descriptionChars, 'model-invoked skill description characters').toBeLessThanOrEqual(MODEL_INVOKED_SKILL_DESCRIPTION_BUDGET_CHARS);
  });

  it('ratchets the always-on listing size of skills, commands and agents', () => {
    const skillAndCommandChars = skillAndCommandListingChars(SKILLS_DIR, COMMANDS_DIR);
    expect(skillAndCommandChars, 'skill and command listing characters').toBeLessThanOrEqual(ALWAYS_ON_SKILL_AND_COMMAND_CHARS);

    let agentDescriptionChars = 0;
    for (const file of markdownFiles(AGENTS_DIR)) {
      const description = parseMarkdownFrontmatter(join(AGENTS_DIR, file)).description;
      expect(typeof description, `${file} description must be a string`).toBe('string');
      agentDescriptionChars += (description as string).length;
    }
    expect(agentDescriptionChars, 'agent description characters').toBeLessThanOrEqual(ALWAYS_ON_AGENT_DESCRIPTION_CHARS);
  });
});

describe('always-on listing counts model-invocable skills only', () => {
  let tempRoot: string;

  beforeEach(() => {
    tempRoot = mkdtempSync(join(tmpdir(), 'omc-listing-manual-'));
  });

  afterEach(() => {
    rmSync(tempRoot, { recursive: true, force: true });
  });

  it('skips a skill with disable-model-invocation: true and counts the model-invocable one', () => {
    const skillsDir = join(tempRoot, 'skills');
    const commandsDir = join(tempRoot, 'commands');
    mkdirSync(commandsDir, { recursive: true });
    mkdirSync(join(skillsDir, 'manual-only'), { recursive: true });
    mkdirSync(join(skillsDir, 'auto-invoked'), { recursive: true });
    writeFileSync(
      join(skillsDir, 'manual-only', 'SKILL.md'),
      '---\nname: manual-only\ndescription: Manual entrypoint text that the model never lists\ndisable-model-invocation: true\n---\n\nBody.\n',
    );
    writeFileSync(
      join(skillsDir, 'auto-invoked', 'SKILL.md'),
      '---\nname: auto-invoked\ndescription: Model entrypoint\n---\n\nBody.\n',
    );

    // 'oh-my-claudecode:auto-invoked' (29) + 'Model entrypoint' (16); the manual skill adds nothing.
    expect(skillAndCommandListingChars(skillsDir, commandsDir)).toBe(45);
  });
});

const READ_ONLY_TOOL_AGENTS = [
  'analyst', 'architect', 'code-reviewer', 'critic', 'document-specialist', 'explore', 'scientist',
  'security-reviewer', 'verifier',
];
const DELEGATING_AGENTS = ['architect', 'code-reviewer', 'security-reviewer'];
const MCP_TOOL_NAMES = ['mcp__plugin_oh-my-claudecode_t__*', 'mcp__t__*'];
const TEAM_TOOL_NAMES = ['SendMessage', 'TaskList', 'TaskGet', 'TaskUpdate'];

function agentToolsList(name: string): string[] | undefined {
  const value = parseFrontmatter(readFileSync(join(AGENTS_DIR, `${name}.md`), 'utf-8')).metadata.tools;
  return value?.split(',').map((tool) => tool.trim());
}

describe('bundled agent tools allowlist', () => {
  it.each(READ_ONLY_TOOL_AGENTS)('%s allows the OMC MCP and team tools but not Write or Edit', (name) => {
    const tools = agentToolsList(name);
    expect(tools, `${name} tools`).toBeDefined();
    expect(tools, `${name} Write`).not.toContain('Write');
    expect(tools, `${name} Edit`).not.toContain('Edit');
    for (const tool of [...MCP_TOOL_NAMES, ...TEAM_TOOL_NAMES]) {
      expect(tools, `${name} ${tool}`).toContain(tool);
    }
  });

  it.each(DELEGATING_AGENTS)('%s can delegate through Agent and Task', (name) => {
    const tools = agentToolsList(name);
    expect(tools, `${name} Agent`).toContain('Agent');
    expect(tools, `${name} Task`).toContain('Task');
  });

  it('keeps the browser tool for verifier', () => {
    expect(agentToolsList('verifier')).toContain('mcp__Claude_Browser__*');
  });

  it('leaves the other agents without a tools allowlist', () => {
    for (const file of markdownFiles(AGENTS_DIR)) {
      const name = file.slice(0, -'.md'.length);
      if (READ_ONLY_TOOL_AGENTS.includes(name)) continue;
      expect(agentToolsList(name), `${name} tools`).toBeUndefined();
    }
  });

  it('gives the SDK path the SDK form of the OMC MCP server name only', () => {
    const tools = parseTools('explore');
    expect(tools).toContain('mcp__t__*');
    expect(tools).not.toContain('mcp__plugin_oh-my-claudecode_t__*');
  });
});

describe('builtin skill drafting contracts for learned skills (issue #2425)', () => {
  const originalUserType = process.env.USER_TYPE;

  beforeEach(() => {
    process.env.USER_TYPE = 'ant';
    clearSkillsCache();
  });

  afterEach(() => {
    if (originalUserType === undefined) {
      delete process.env.USER_TYPE;
    } else {
      process.env.USER_TYPE = originalUserType;
    }
    clearSkillsCache();
  });


  it('skillify skill instructs drafting flat file-backed skills with YAML frontmatter', () => {
    const skills = createBuiltinSkills();
    const skillify = skills.find((skill) => skill.name === 'skillify');

    expect(skillify).toBeDefined();
    expect(skillify!.template).toContain('output a complete skill file that starts with YAML frontmatter');
    expect(skillify!.template).toContain('Never emit plain markdown-only skill files.');
    expect(skillify!.template).toContain('.omc/skills/<skill-name>.md');
    expect(skillify!.template).toContain('skills/omc-learned/<skill-name>.md');
  });
});
