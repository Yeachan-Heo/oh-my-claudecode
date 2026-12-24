/**
 * Detection Hook
 *
 * Integrates skill detection into the message flow.
 */
import type { DetectionResult } from './detector.js';
/**
 * Configuration for detection behavior.
 * @deprecated Not used by any OMC hook path; removed in the next major. See docs/MIGRATION.md.
 */
export interface DetectionConfig {
    /** Minimum confidence to prompt (0-100) */
    promptThreshold: number;
    /** Cooldown between prompts (messages) */
    promptCooldown: number;
    /** Enable/disable auto-detection */
    enabled: boolean;
}
/**
 * Process assistant response for skill detection.
 * Returns prompt text if extraction should be suggested, null otherwise.
 * @deprecated Not used by any OMC hook path; removed in the next major. See docs/MIGRATION.md.
 */
export declare function processResponseForDetection(assistantMessage: string, userMessage: string | undefined, sessionId: string, config?: Partial<DetectionConfig>): string | null;
/**
 * Get the last detection result for a session.
 * @deprecated Not used by any OMC hook path; removed in the next major. See docs/MIGRATION.md.
 */
export declare function getLastDetection(sessionId: string): DetectionResult | null;
/**
 * Clear detection state for a session.
 * @deprecated Not used by any OMC hook path; removed in the next major. See docs/MIGRATION.md.
 */
export declare function clearDetectionState(sessionId: string): void;
/**
 * Get detection statistics for a session.
 * @deprecated Not used by any OMC hook path; removed in the next major. See docs/MIGRATION.md.
 */
export declare function getDetectionStats(sessionId: string): {
    messagesSincePrompt: number;
    promptedCount: number;
    lastDetection: DetectionResult | null;
};
