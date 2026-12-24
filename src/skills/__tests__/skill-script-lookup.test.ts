import { describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

// Skills whose SKILL.md runs a script from its own directory. Marketplace and plugin installs
// keep the body as a file the model reads, where ${CLAUDE_SKILL_DIR} is not substituted, so the
// script is located through the plugin root. When no candidate has it, the lookup exits 1 instead
// of printing a path without a directory.
const SKILLS = [
  { name: 'standup', file: 'scripts/standup.mjs' },
  { name: 'video-pipeline', file: 'scripts/check-requirements.mjs' },
];

function lookupLine(name: string): string {
  const text = readFileSync(join(ROOT, 'skills', name, 'SKILL.md'), 'utf8');
  return text.split('\n').find((line) => line.startsWith('for H in ')) ?? '';
}

// Runs the lookup line as the bash block does, then prints the directory it found.
function resolveSkillDir(line: string, env: Record<string, string | undefined>): { stdout: string; status: number | null } {
  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries({ PATH: process.env.PATH ?? '', ...env })) {
    if (value !== undefined) childEnv[key] = value;
  }
  const result = spawnSync('bash', ['-c', `${line}\nprintf '%s' "$H"`], { encoding: 'utf8', env: childEnv, timeout: 30_000 });
  return { stdout: result.stdout, status: result.status };
}

describe.each(SKILLS)('$name skill: script lookup', ({ name, file }) => {
  const skillDir = join(ROOT, 'skills', name);

  it('SKILL.md tries CLAUDE_SKILL_DIR, then the plugin root and OMC_PLUGIN_ROOT', () => {
    const line = lookupLine(name);
    expect(line).toContain(`"$H/${file}"`);
    expect(line).toContain('"${CLAUDE_SKILL_DIR}"');
    expect(line).toContain(`"\${CLAUDE_PLUGIN_ROOT:-}/skills/${name}"`);
    expect(line).toContain(`"\${OMC_PLUGIN_ROOT:-}/skills/${name}"`);
  });

  it('finds the script through the plugin root when CLAUDE_SKILL_DIR is unset', () => {
    const result = resolveSkillDir(lookupLine(name), {
      CLAUDE_SKILL_DIR: undefined,
      CLAUDE_PLUGIN_ROOT: ROOT,
      OMC_PLUGIN_ROOT: undefined,
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toBe(skillDir);
    expect(readFileSync(join(result.stdout, file), 'utf8').length).toBeGreaterThan(0);
  });

  it('exits non-zero and prints no path when no candidate has the script', () => {
    const result = resolveSkillDir(lookupLine(name), {
      CLAUDE_SKILL_DIR: undefined,
      CLAUDE_PLUGIN_ROOT: undefined,
      OMC_PLUGIN_ROOT: undefined,
    });

    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe('');
  });

  it('finds the script through CLAUDE_SKILL_DIR when the host substitutes it', () => {
    const result = resolveSkillDir(lookupLine(name), {
      CLAUDE_SKILL_DIR: skillDir,
      CLAUDE_PLUGIN_ROOT: undefined,
      OMC_PLUGIN_ROOT: undefined,
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toBe(skillDir);
  });
});

// The precheck block of project-session-manager looks for scripts/pr-safety-precheck.mjs at the repository root: two levels above the
// skill directory, then the plugin root, then OMC_PLUGIN_ROOT. An empty or unsubstituted candidate must never resolve to /scripts/...
describe('project-session-manager precheck lookup', () => {
  const text = readFileSync(join(ROOT, 'skills', 'project-session-manager', 'SKILL.md'), 'utf8');
  const line = text.split('\n').find((candidate) => candidate.trim().startsWith('for H in "${CLAUDE_SKILL_DIR}/../.."')) ?? '';

  it('tries the skill directory two levels up, then the plugin root and OMC_PLUGIN_ROOT', () => {
    expect(line.trim()).toBe('for H in "${CLAUDE_SKILL_DIR}/../.." "${CLAUDE_PLUGIN_ROOT}" "${OMC_PLUGIN_ROOT:-}"; do [ -n "$H" ] && [ "$H" != "/../.." ] && [ -f "$H/scripts/pr-safety-precheck.mjs" ] && break; H=; done');
  });

  it('resolves no root when no variable is set', () => {
    const result = resolveSkillDir(line, { CLAUDE_SKILL_DIR: undefined, CLAUDE_PLUGIN_ROOT: undefined, OMC_PLUGIN_ROOT: undefined });
    expect(result.stdout).toBe('');
  });

  it('resolves the repository root through CLAUDE_PLUGIN_ROOT or OMC_PLUGIN_ROOT', () => {
    expect(resolveSkillDir(line, { CLAUDE_SKILL_DIR: undefined, CLAUDE_PLUGIN_ROOT: ROOT, OMC_PLUGIN_ROOT: undefined }).stdout).toBe(ROOT);
    expect(resolveSkillDir(line, { CLAUDE_SKILL_DIR: undefined, CLAUDE_PLUGIN_ROOT: undefined, OMC_PLUGIN_ROOT: ROOT }).stdout).toBe(ROOT);
  });
});
