// Skill-state gates shared by the plugin scripts and the standalone hook templates (templates/hooks/*), so both apply the
// rules in scripts/lib/skill-states.mjs. Each gate returns a denial reason only when the skill is off for this user or
// project; otherwise null. Nothing is read unless OMC_SKILL_STATES=1 (skillStatesEnabled).
import {
  bundledSkillKey,
  resolveSkillStatesFailOpen,
  skillStateDenialReason,
  skillStateOf,
  skillStatesEnabled,
} from './skill-states.mjs';

/** Denial reason when the skill named by raw (a Skill tool name or a typed command) is off; otherwise null. */
export function skillStateDenialForName(raw, { cwd, skillsDirs } = {}) {
  if (typeof raw !== 'string' || !skillStatesEnabled()) return null;
  const key = bundledSkillKey(raw, { cwd, skillsDirs });
  if (!key) return null;
  const state = skillStateOf(key, resolveSkillStatesFailOpen({ cwd }));
  if (state.state !== 'off') return null;
  return skillStateDenialReason(key, state.by, { cwd });
}

/** Whether a keyword that names a bundled skill starts nothing (keyword detector). */
export function keywordSkillDenied(name, cwd) {
  return skillStateDenialForName(`oh-my-claudecode:${name}`, { cwd }) !== null;
}

/** UserPromptExpansion stdin: the reason to block the typed command, or null. Unparseable input allows it. */
export function skillStateExpansionDenial(input) {
  if (!skillStatesEnabled()) return null;
  let data;
  try {
    data = JSON.parse(input);
  } catch {
    return null;
  }
  return skillStateDenialForName(data?.command_name, { cwd: data?.cwd });
}
