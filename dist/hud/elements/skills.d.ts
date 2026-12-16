/**
 * OMC HUD - Skills Element
 *
 * Renders active skills badge (ralph mode indicator).
 */
import type { RalphStateForHud, SkillInvocation } from '../types.js';
/**
 * Render active skill badges with optional last skill.
 * Returns null if no skills are active.
 *
 * Format: ralph | skill:planner
 */
export declare function renderSkills(ralph: RalphStateForHud | null, lastSkill?: SkillInvocation | null): string | null;
/**
 * Render last skill standalone (when activeSkills is disabled but lastSkill is enabled).
 */
export declare function renderLastSkill(lastSkill: SkillInvocation | null): string | null;
