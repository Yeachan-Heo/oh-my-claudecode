import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { getRuntimePackageRoot } from '../../installer/index.js';
import {
  changeSkillStates,
  resolveSkillStates,
  SKILL_STATE_ACTIONS,
  SKILL_STATE_PROTECTED,
  SkillStateConfigError,
  skillStateConfigPath,
  skillStateOf,
  skillStatesEnabled,
} from '../../../scripts/lib/skill-states.mjs';

const MAX_NAMES_PER_COMMAND = 100;
const SCOPES = ['user', 'project'] as const;

type SkillStateScope = (typeof SCOPES)[number];
type SkillStateAction = (typeof SKILL_STATE_ACTIONS)[number];

export const SKILLS_HELP = `omc skills - Turn bundled skills on or off for this user or project (takes effect with OMC_SKILL_STATES=1)

Usage:
  omc skills list [--json]
  omc skills disable <name...> [--scope user|project]
  omc skills enable <name...> [--scope user|project]
  omc skills default-off <name...> [--scope user|project]

Scope defaults to user: the file <Claude config dir>/.omc-config.json. Project writes .omc/config.json in the working directory.
At most ${MAX_NAMES_PER_COMMAND} names per command. Protected skills (${SKILL_STATE_PROTECTED.join(', ')}) cannot be changed.`;

class SkillStatesError extends Error {}

export interface SkillStatesOptions {
  /** Working directory for the project file; defaults to the process working directory. */
  cwd?: string;
}

// Bundled skills are the directories of the package that hold a SKILL.md.
function bundledSkillNames(): string[] {
  const skillsDir = join(getRuntimePackageRoot(), 'skills');
  return readdirSync(skillsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(skillsDir, entry.name, 'SKILL.md')))
    .map((entry) => entry.name)
    .sort();
}

function listSkills(rest: string[], cwd: string): void {
  const unknown = rest.filter((arg) => arg !== '--json');
  if (unknown.length > 0) throw new SkillStatesError(`Unknown option for list: ${unknown[0]}`);
  const lists = resolveSkillStates({ cwd });
  const switchOn = skillStatesEnabled();
  const rows = bundledSkillNames().map((name) => ({ name, ...skillStateOf(name, lists) }));

  if (rest.includes('--json')) {
    console.log(JSON.stringify({ switch: switchOn ? 'on' : 'off', skills: rows }, null, 2));
    return;
  }
  if (!switchOn) console.log('OMC_SKILL_STATES is not 1: these states are not enforced.');
  const width = Math.max(...rows.map((row) => row.name.length));
  for (const row of rows) {
    console.log(`${row.name.padEnd(width)}  ${row.state.padEnd(3)}  ${row.by ?? ''}`.trimEnd());
  }
}

function changeSkills(action: SkillStateAction, rest: string[], cwd: string): void {
  let scope: SkillStateScope = 'user';
  const names: string[] = [];
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === '--scope') {
      const value = rest[index + 1];
      if (!SCOPES.includes(value as SkillStateScope)) throw new SkillStatesError('--scope expects user or project');
      scope = value as SkillStateScope;
      index += 1;
    } else if (arg.startsWith('--')) {
      throw new SkillStatesError(`Unknown option: ${arg}`);
    } else {
      names.push(arg);
    }
  }
  if (names.length === 0) throw new SkillStatesError(`omc skills ${action} needs at least one skill name`);
  if (names.length > MAX_NAMES_PER_COMMAND) {
    throw new SkillStatesError(`At most ${MAX_NAMES_PER_COMMAND} skill names per command; got ${names.length}`);
  }

  const known = new Set(bundledSkillNames());
  const normalized = names.map((name) => name.trim().toLowerCase());
  for (const name of normalized) {
    if (SKILL_STATE_PROTECTED.includes(name)) {
      throw new SkillStatesError(`Skill ${name} is protected and cannot be turned on or off`);
    }
    if (!known.has(name)) throw new SkillStatesError(`Unknown bundled skill: ${name}`);
  }

  changeSkillStates(skillStateConfigPath(scope, { cwd }), action, normalized);
  console.log(`skills ${action}: ${normalized.join(', ')} (${scope} scope)`);
  if (!skillStatesEnabled()) console.log('OMC_SKILL_STATES is not 1: the change takes effect once it is set.');
}

export async function skillStatesCommand(args: string[], options: SkillStatesOptions = {}): Promise<void> {
  const cwd = options.cwd ?? process.cwd();
  const [command = '', ...rest] = args;
  try {
    if (command === '' || command === 'help' || command === '--help' || command === '-h') {
      console.log(SKILLS_HELP);
      return;
    }
    if (command === 'list') {
      listSkills(rest, cwd);
      return;
    }
    if (SKILL_STATE_ACTIONS.includes(command as SkillStateAction)) {
      changeSkills(command as SkillStateAction, rest, cwd);
      return;
    }
    throw new SkillStatesError(`Unknown skills command: ${command}\n\n${SKILLS_HELP}`);
  } catch (error) {
    if (error instanceof SkillStatesError || error instanceof SkillStateConfigError) {
      console.error(`[skills] ${error.message}`);
      process.exitCode = 1;
      return;
    }
    throw error;
  }
}
