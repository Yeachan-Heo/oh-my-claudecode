/**
 * OMC HUD - Skills Element
 *
 * Renders active skills badge (ralph mode indicator).
 */
import { RESET, cyan } from '../colors.js';
import { truncateToWidth } from '../../utils/string-width.js';
const MAGENTA = '\x1b[35m';
/**
 * Truncate string to max visual width with ellipsis.
 * CJK-aware: accounts for double-width characters.
 */
function truncate(str, maxWidth) {
    return truncateToWidth(str, maxWidth);
}
/**
 * Extract the display name from a skill name.
 * For namespaced skills (e.g., "oh-my-claudecode:plan"), returns only the last segment ("plan").
 * For non-namespaced skills, returns the name unchanged.
 */
function getSkillDisplayName(skillName) {
    return skillName.split(':').pop() || skillName;
}
/**
 * Check if a skill name corresponds to an active mode.
 */
function isActiveMode(skillName, ralph) {
    return skillName === 'ralph' && ralph?.active === true;
}
/**
 * Render active skill badges with optional last skill.
 * Returns null if no skills are active.
 *
 * Format: ralph | skill:planner
 */
export function renderSkills(ralph, lastSkill) {
    const parts = [];
    // Active mode
    if (ralph?.active) {
        parts.push(`${MAGENTA}ralph${RESET}`);
    }
    // Last skill (if different from active mode)
    if (lastSkill && !isActiveMode(lastSkill.name, ralph)) {
        const argsDisplay = lastSkill.args ? `(${truncate(lastSkill.args, 15)})` : '';
        const displayName = getSkillDisplayName(lastSkill.name);
        parts.push(cyan(`skill:${displayName}${argsDisplay}`));
    }
    return parts.length > 0 ? parts.join(' ') : null;
}
/**
 * Render last skill standalone (when activeSkills is disabled but lastSkill is enabled).
 */
export function renderLastSkill(lastSkill) {
    if (!lastSkill)
        return null;
    const argsDisplay = lastSkill.args ? `(${truncate(lastSkill.args, 15)})` : '';
    const displayName = getSkillDisplayName(lastSkill.name);
    return cyan(`skill:${displayName}${argsDisplay}`);
}
