/**
 * Thinking Block Validator Types
 *
 * Type definitions for validating and fixing thinking blocks in assistant messages.
 *
 * Ported from oh-my-opencode's thinking-block-validator hook.
 */
/**
 * Message part representing different content types
 * @deprecated no replacement; removal in the next major
 */
export interface MessagePart {
    type: string;
    id?: string;
    sessionID?: string;
    messageID?: string;
    thinking?: string;
    text?: string;
    synthetic?: boolean;
}
/**
 * Message information
 * @deprecated no replacement; removal in the next major
 */
export interface MessageInfo {
    id: string;
    role: 'user' | 'assistant' | 'system';
    sessionID?: string;
    modelID?: string;
}
/**
 * Message with parts array
 * @deprecated no replacement; removal in the next major
 */
export interface MessageWithParts {
    info: MessageInfo;
    parts: MessagePart[];
}
/**
 * Input for messages transform hook
 * @deprecated no replacement; removal in the next major
 */
export interface MessagesTransformInput {
    messages: MessageWithParts[];
}
/**
 * Output for messages transform hook
 * @deprecated no replacement; removal in the next major
 */
export interface MessagesTransformOutput {
    messages: MessageWithParts[];
}
/**
 * Hook for transforming messages before API call
 * @deprecated no replacement; removal in the next major
 */
export interface MessagesTransformHook {
    "experimental.chat.messages.transform"?: (input: Record<string, never>, output: MessagesTransformOutput) => Promise<void>;
}
/**
 * Validation result for a message
 * @deprecated no replacement; removal in the next major
 */
export interface ValidationResult {
    /** Whether the message is valid */
    valid: boolean;
    /** Whether the message was fixed */
    fixed: boolean;
    /** Description of the issue found */
    issue?: string;
    /** Action taken to fix the issue */
    action?: string;
}
