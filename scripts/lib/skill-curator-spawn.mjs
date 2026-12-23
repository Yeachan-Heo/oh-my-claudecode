// Decides whether session start spawns the detached skill-curator child (scripts/session-start.mjs).
// Only a new session starts a run: startup and resume. A compact or clear continues the session that is still running;
// a run started there would read that live session as a gap and could archive skills in the middle of it.
const SPAWN_SOURCES = new Set(['startup', 'resume']);

export function shouldSpawnSkillCuratorChild(env, source) {
  return env.OMC_SKILL_CURATOR === '1' && env.OMC_HOOK_BACKGROUND_CHILD !== '1' && SPAWN_SOURCES.has(source);
}

// A clear starts a new conversation under a new session id: register it without allowing a curation pass.
const REGISTER_SOURCES = new Set(['clear']);

export function shouldRegisterSkillCuratorSession(env, source) {
  return env.OMC_SKILL_CURATOR === '1' && env.OMC_HOOK_BACKGROUND_CHILD !== '1' && REGISTER_SOURCES.has(source);
}
