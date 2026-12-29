import { join } from 'node:path';
import { getRuntimePackageRoot } from '../../utils/package-dir.js';
import { skillScanCommand } from './skill-scan.js';
import {
  bundledSkillTable,
  changeSkillStates,
  resolveSkillStates,
  resolveSkillStatesFailOpen,
  SKILL_STATE_ACTIONS,
  SKILL_STATE_PROTECTED,
  SKILL_STATE_SCOPES,
  SkillStateConfigError,
  skillStateConfigPath,
  skillStateOf,
  skillStateSources,
  skillStatesEnabled,
} from '../../../scripts/lib/skill-states.mjs';

const MAX_NAMES_PER_COMMAND = 100;

type SkillStateScope = (typeof SKILL_STATE_SCOPES)[number];
type SkillStateAction = (typeof SKILL_STATE_ACTIONS)[number];

export const SKILLS_HELP = `omc skills - Turn bundled skills on or off for this user or project (takes effect with OMC_SKILL_STATES=1)

Usage:
  omc skills list [--json]
  omc skills disable <name...> [--scope user|project]
  omc skills enable <name...> [--scope user|project]
  omc skills default-off <name...> [--scope user|project]
  omc skills scan <dir|file> [--json] [--remember <name>]

Names are the registered names of the skills (omc-plan, omc-review, ...); an alias names the skill it belongs to.
Scope defaults to user: the file <Claude config dir>/.omc-config.json. Project writes .omc/config.json at the repository root, or at the workspace root in a multi-repo layout.
At most ${MAX_NAMES_PER_COMMAND} names per command. Protected skills (${SKILL_STATE_PROTECTED.join(', ')}) cannot be changed.`;

class SkillStatesError extends Error {}

export interface SkillStatesOptions {
  /** Working directory for the project file; defaults to the process working directory. */
  cwd?: string;
}

// The bundled skills of the installed package: their registered names, and the table of every name a skill answers to.
function bundledSkills() {
  return bundledSkillTable([join(getRuntimePackageRoot(), 'skills')]);
}

function listSkills(rest: string[], cwd: string): void {
  const unknown = rest.filter((arg) => arg !== '--json');
  if (unknown.length > 0) throw new SkillStatesError(`Unknown option for list: ${unknown[0]}`);
  const lists = resolveSkillStates({ cwd });
  const switchOn = skillStatesEnabled();
  const rows = bundledSkills().primaries.map((name) => ({ name, ...skillStateOf(name, lists) }));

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
      if (!SKILL_STATE_SCOPES.includes(value as SkillStateScope)) throw new SkillStatesError('--scope expects user or project');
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

  // Every name is stored as the registered name of its skill, so an alias and the registered name change the same entry.
  const skills = bundledSkills();
  const registered: string[] = [];
  for (const raw of names) {
    const name = raw.trim().toLowerCase();
    if (SKILL_STATE_PROTECTED.includes(name)) {
      throw new SkillStatesError(`Skill ${name} is protected and cannot be turned on or off`);
    }
    const primary = skills.invoked.get(name);
    if (!primary) throw new SkillStatesError(`Unknown bundled skill: ${name}`);
    if (SKILL_STATE_PROTECTED.includes(primary)) {
      throw new SkillStatesError(`Skill ${primary} is protected and cannot be turned on or off`);
    }
    if (!registered.includes(primary)) registered.push(primary);
  }

  changeSkillStates(skillStateConfigPath(scope, { cwd }), action, registered);
  console.log(`skills ${action}: ${registered.join(', ')} (${scope} scope)`);
  if (!skillStatesEnabled()) console.log('OMC_SKILL_STATES is not 1: the change takes effect once it is set.');

  // The other file can hold the skill on a list that wins over this change. Name that file instead of reporting a plain success.
  // Fail open: a malformed other file is not a failure of this change, which is already written. Its lists enforce nothing.
  const effective = resolveSkillStatesFailOpen({ cwd });
  const wanted = action === 'enable' ? 'on' : 'off';
  for (const name of registered) {
    const state = skillStateOf(name, effective);
    if (state.state === wanted) continue;
    const holds = skillStateSources(name, { cwd }).map((source) => `${source.list} in ${source.path}`).join(', ');
    console.log(`warning: ${name} stays ${state.state} (${holds})`);
  }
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
    if (command === 'scan') {
      skillScanCommand(rest, { cwd });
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
