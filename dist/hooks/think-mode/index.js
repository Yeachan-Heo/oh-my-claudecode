/**
 * Think Mode Hook
 *
 * Activates extended thinking/reasoning mode when users include
 * think keywords in their prompts.
 *
 * Ported from oh-my-opencode's think-mode hook.
 */
import { detectThinkKeyword, extractPromptText, detectUltrathinkKeyword } from './detector.js';
import { getHighVariant, isAlreadyHighVariant, getThinkingConfig, getClaudeThinkingConfig } from './switcher.js';
// Re-export all submodules
export * from './detector.js';
export * from './switcher.js';
export * from './types.js';
/** Session state storage for think mode */
const thinkModeState = new Map();
/**
 * Clear think mode state for a session.
 *
 * @deprecated No replacement; removal in the next major.
 */
export function clearThinkModeState(sessionId) {
    thinkModeState.delete(sessionId);
}
/**
 * Get the current think mode state for a session.
 *
 * @deprecated No replacement; removal in the next major.
 */
export function getThinkModeState(sessionId) {
    return thinkModeState.get(sessionId);
}
/**
 * Check if think mode is active for a session.
 *
 * @deprecated No replacement; removal in the next major.
 */
export function isThinkModeActive(sessionId) {
    const state = thinkModeState.get(sessionId);
    return state?.requested ?? false;
}
/**
 * Process a prompt for think mode keywords.
 * Returns the detected state.
 *
 * @deprecated No replacement; removal in the next major.
 */
export function processThinkMode(sessionId, promptText) {
    const state = {
        requested: false,
        modelSwitched: false,
        thinkingConfigInjected: false,
    };
    if (!detectThinkKeyword(promptText)) {
        thinkModeState.set(sessionId, state);
        return state;
    }
    state.requested = true;
    thinkModeState.set(sessionId, state);
    return state;
}
/**
 * Create the think mode hook for Claude Code integration.
 *
 * @deprecated No replacement; removal in the next major.
 */
export function createThinkModeHook() {
    return {
        /**
         * Process chat parameters and detect think mode.
         */
        processChatParams: (sessionId, input) => {
            const promptText = extractPromptText(input.parts);
            const state = {
                requested: false,
                modelSwitched: false,
                thinkingConfigInjected: false,
            };
            if (!detectThinkKeyword(promptText)) {
                thinkModeState.set(sessionId, state);
                return state;
            }
            state.requested = true;
            const currentModel = input.message.model;
            if (!currentModel) {
                thinkModeState.set(sessionId, state);
                return state;
            }
            state.providerId = currentModel.providerId;
            state.modelId = currentModel.modelId;
            if (isAlreadyHighVariant(currentModel.modelId)) {
                thinkModeState.set(sessionId, state);
                return state;
            }
            const highVariant = getHighVariant(currentModel.modelId);
            const thinkingConfig = getThinkingConfig(currentModel.providerId, currentModel.modelId);
            if (highVariant) {
                input.message.model = {
                    providerId: currentModel.providerId,
                    modelId: highVariant,
                };
                state.modelSwitched = true;
            }
            if (thinkingConfig) {
                Object.assign(input.message, thinkingConfig);
                state.thinkingConfigInjected = true;
            }
            thinkModeState.set(sessionId, state);
            return state;
        },
        /**
         * Handle session deletion events.
         */
        onSessionDeleted: (sessionId) => {
            thinkModeState.delete(sessionId);
        },
        /**
         * Check if think mode was requested.
         */
        isRequested: (sessionId) => {
            const state = thinkModeState.get(sessionId);
            return state?.requested ?? false;
        },
        /**
         * Get the current state.
         */
        getState: (sessionId) => {
            return thinkModeState.get(sessionId);
        },
        /**
         * Clear state for a session.
         */
        clear: clearThinkModeState,
    };
}
/**
 * Simplified function to check if a prompt requests think mode.
 * For direct use without hook context.
 *
 * @deprecated No replacement; removal in the next major.
 */
export function shouldActivateThinkMode(prompt) {
    return detectThinkKeyword(prompt);
}
/**
 * Check if ultrathink (highest reasoning) was requested.
 *
 * @deprecated No replacement; removal in the next major.
 */
export function shouldActivateUltrathink(prompt) {
    return detectUltrathinkKeyword(prompt);
}
/**
 * Get Claude thinking configuration for extended thinking.
 * For direct use when manually configuring Claude API calls.
 */
export { getClaudeThinkingConfig };
