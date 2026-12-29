/**
 * Directive Detector
 * Detects and extracts user directives from messages and tool outputs
 */
import { activeDirectives, directiveId } from './directive-lifecycle.js';
/**
 * Patterns that indicate user directives
 */
export const DIRECTIVE_PATTERNS = [
    // Explicit directives
    /only (?:look at|focus on|work on|use) (.+)/i,
    /always (?:use|check|include|remember) (.+)/i,
    /never (?:use|modify|touch|change) (.+)/i,
    /ignore (?:all|any) (.+)/i,
    /focus on (.+)/i,
    /stick to (.+)/i,
    /don't (?:use|modify|touch|change) (.+)/i,
    // Constraint directives
    /must (?:use|include|have) (.+)/i,
    /requirement: (.+)/i,
    /constraint: (.+)/i,
    /rule: (.+)/i,
    // Scope directives
    /scope: (.+)/i,
    /in scope: (.+)/i,
    /out of scope: (.+)/i,
    // Priority directives
    /prioritize (.+)/i,
    /important: (.+)/i,
    /critical: (.+)/i,
    // Pattern directives
    /(?:when|if) (.+), (?:always|never|should) (.+)/i,
];
/**
 * Detect directives from user message
 */
export function detectDirectivesFromMessage(message) {
    const directives = [];
    const lines = message.split('\n');
    for (const line of lines) {
        // Keep the whole matched clause ("Never modify X"), not only its capture group.
        // The length check stays on the capture group, so the set of stored directives does not grow.
        const clauses = DIRECTIVE_PATTERNS.flatMap(pattern => {
            const match = line.match(pattern);
            if (!match)
                return [];
            const captured = match[1]?.trim() || match[0].trim();
            return captured.length > 5 ? [match[0].trim()] : [];
        });
        // Overlapping patterns match the same clause ("scope: X" inside "Out of scope: X"):
        // keep the longest clause, and the first one of equal text
        const kept = clauses.filter((clause, i) => !clauses.some((other, j) => j !== i &&
            other.toLowerCase().includes(clause.toLowerCase()) &&
            (other.length > clause.length || (other.length === clause.length && j < i))));
        for (const directive of kept) {
            directives.push({
                timestamp: Date.now(),
                directive: directive,
                context: line.trim(),
                source: 'explicit',
                priority: isPriorityDirective(line) ? 'high' : 'normal',
            });
        }
    }
    return directives;
}
/**
 * Check if directive is high priority
 */
function isPriorityDirective(text) {
    const priorityKeywords = ['must', 'critical', 'important', 'always', 'never', 'requirement'];
    return priorityKeywords.some(keyword => text.toLowerCase().includes(keyword));
}
/**
 * Infer directives from repeated patterns
 *
 * @deprecated No production caller in this repository. No replacement; removal in the next major.
 */
export function inferDirectiveFromPattern(commandHistory, threshold = 3) {
    // Look for repeated command patterns
    const commandCounts = new Map();
    for (const cmd of commandHistory) {
        const normalized = normalizeCommand(cmd);
        commandCounts.set(normalized, (commandCounts.get(normalized) || 0) + 1);
    }
    // Find most common pattern
    let maxCount = 0;
    let mostCommon = '';
    for (const [cmd, count] of commandCounts.entries()) {
        if (count > maxCount) {
            maxCount = count;
            mostCommon = cmd;
        }
    }
    if (maxCount >= threshold && mostCommon) {
        return {
            timestamp: Date.now(),
            directive: `User frequently runs: ${mostCommon}`,
            context: `Pattern detected from ${maxCount} executions`,
            source: 'inferred',
            priority: 'normal',
        };
    }
    return null;
}
/**
 * Normalize command for pattern matching
 */
function normalizeCommand(cmd) {
    // Remove arguments, keep base command
    return cmd.split(/\s+/)[0] || cmd;
}
/**
 * Add directive if not duplicate
 *
 * Expired directives are dropped first, so they neither block a duplicate nor count toward the limit.
 */
export function addDirective(directives, newDirective, now = Date.now()) {
    const directiveList = activeDirectives(Array.isArray(directives) ? directives : [], now);
    // Check for duplicates
    const isDuplicate = directiveList.some(d => d.directive.toLowerCase() === newDirective.directive.toLowerCase());
    if (!isDuplicate) {
        directiveList.push({ ...newDirective, id: directiveId(newDirective) });
        // Keep only most recent 20 directives
        if (directiveList.length > 20) {
            directiveList.sort((a, b) => {
                // Sort by priority first, then by timestamp
                if (a.priority !== b.priority) {
                    return a.priority === 'high' ? -1 : 1;
                }
                return b.timestamp - a.timestamp;
            });
            directiveList.splice(20);
        }
    }
    return directiveList;
}
/**
 * Format directives for context injection
 */
export function formatDirectivesForContext(directives, now = Date.now()) {
    const active = activeDirectives(directives, now);
    if (active.length === 0)
        return '';
    const lines = ['**User Directives (Must Follow):**'];
    // Group by priority
    const highPriority = active.filter(d => d.priority === 'high');
    const normalPriority = active.filter(d => d.priority === 'normal');
    if (highPriority.length > 0) {
        lines.push('');
        lines.push('🔴 **Critical:**');
        for (const d of highPriority) {
            lines.push(`- ${d.directive}`);
        }
    }
    if (normalPriority.length > 0) {
        lines.push('');
        for (const d of normalPriority) {
            lines.push(`- ${d.directive}`);
        }
    }
    return lines.join('\n');
}
