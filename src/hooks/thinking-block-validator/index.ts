/**
 * Proactive Thinking Block Validator Hook
 *
 * Prevents "Expected thinking/redacted_thinking but found tool_use" errors
 * by validating and fixing message structure BEFORE sending to Anthropic API.
 *
 * This hook runs on the "experimental.chat.messages.transform" hook point,
 * which is called before messages are converted to ModelMessage format and
 * sent to the API.
 *
 * Key differences from session-recovery hook:
 * - PROACTIVE (prevents error) vs REACTIVE (fixes after error)
 * - Runs BEFORE API call vs AFTER API error
 * - User never sees the error vs User sees error then recovery
 *
 * Ported from oh-my-opencode's thinking-block-validator hook.
 */

import type {
  MessagePart,
  MessageWithParts,
  MessagesTransformHook,
  ValidationResult,
} from "./types.js";

import {
  CONTENT_PART_TYPES,
  THINKING_PART_TYPES,
  SYNTHETIC_THINKING_ID_PREFIX,
  HOOK_NAME,
} from "./constants.js";

export * from "./types.js";
export * from "./constants.js";

const SYNTHETIC_THINKING_CONTENT = "[Synthetic thinking block inserted to preserve message structure]";

function isContentPartType(type: string): boolean {
  return (CONTENT_PART_TYPES as readonly string[]).includes(type);
}

function isThinkingPartType(type: string): boolean {
  return (THINKING_PART_TYPES as readonly string[]).includes(type);
}

/** @deprecated no replacement; removal in the next major */
export function isExtendedThinkingModel(modelID: string): boolean {
  if (!modelID) return false;
  const lower = modelID.toLowerCase();

  if (lower.includes("thinking") || lower.endsWith("-high")) {
    return true;
  }

  // The 5.x and haiku/fable families are off unless the switch is set to 1: whether
  // the API accepts an unsigned synthetic thinking block for them is not confirmed.
  if (
    process.env.OMC_THINKING_VALIDATOR_CURRENT_FAMILIES === "1" &&
    /claude-(?:sonnet|opus|haiku|fable)-[4-9]/.test(lower)
  ) {
    return true;
  }

  return (
    lower.includes("claude-sonnet-4") ||
    lower.includes("claude-opus-4") ||
    lower.includes("claude-3")
  );
}

/** @deprecated no replacement; removal in the next major */
export function hasContentParts(parts: MessagePart[]): boolean {
  if (!parts || parts.length === 0) return false;

  return parts.some((part: MessagePart) => isContentPartType(part.type));
}

/** @deprecated no replacement; removal in the next major */
export function startsWithThinkingBlock(parts: MessagePart[]): boolean {
  if (!parts || parts.length === 0) return false;

  const firstPart = parts[0];
  return isThinkingPartType(firstPart.type);
}

/** @deprecated no replacement; removal in the next major */
export function findPreviousThinkingContent(
  messages: MessageWithParts[],
  currentIndex: number,
): string {
  for (let i = currentIndex - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.info.role !== "assistant") continue;

    if (!msg.parts) continue;
    for (const part of msg.parts) {
      if (isThinkingPartType(part.type)) {
        const thinking = part.thinking || part.text;
        if (
          thinking &&
          typeof thinking === "string" &&
          thinking.trim().length > 0
        ) {
          return thinking;
        }
      }
    }
  }

  return "";
}

/** @deprecated no replacement; removal in the next major */
export function prependThinkingBlock(
  message: MessageWithParts,
  thinkingContent: string,
): void {
  if (!message.parts) {
    message.parts = [];
  }

  const thinkingPart: MessagePart = {
    type: "thinking",
    id: SYNTHETIC_THINKING_ID_PREFIX,
    sessionID: message.info.sessionID || "",
    messageID: message.info.id,
    thinking: thinkingContent,
    synthetic: true,
  };

  message.parts.unshift(thinkingPart);
}

/** @deprecated no replacement; removal in the next major */
export function validateMessage(
  message: MessageWithParts,
  messages: MessageWithParts[],
  index: number,
  modelID: string,
): ValidationResult {
  if (message.info.role !== "assistant") {
    return { valid: true, fixed: false };
  }

  if (!isExtendedThinkingModel(modelID)) {
    return { valid: true, fixed: false };
  }

  if (
    hasContentParts(message.parts) &&
    !startsWithThinkingBlock(message.parts)
  ) {
    // Never carry forward prior-turn assistant thinking into a later message.
    // Reusing stale reasoning can make the model appear to answer an older task
    // instead of the user's newest request (issue #1386).
    const thinkingContent = SYNTHETIC_THINKING_CONTENT;

    prependThinkingBlock(message, thinkingContent);

    return {
      valid: false,
      fixed: true,
      issue: "Assistant message has content but no thinking block",
      action: `Prepended synthetic thinking block: "${thinkingContent.substring(0, 50)}..."`,
    };
  }

  return { valid: true, fixed: false };
}

/** @deprecated no replacement; removal in the next major */
export function createThinkingBlockValidatorHook(): MessagesTransformHook {
  return {
    "experimental.chat.messages.transform": async (_input, output) => {
      const { messages } = output;

      if (!messages || messages.length === 0) {
        return;
      }

      let lastUserMessage: MessageWithParts | undefined;
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].info.role === "user") {
          lastUserMessage = messages[i];
          break;
        }
      }
      const modelID = lastUserMessage?.info?.modelID || "";

      if (!isExtendedThinkingModel(modelID)) {
        return;
      }

      let fixedCount = 0;
      for (let i = 0; i < messages.length; i++) {
        const msg = messages[i];

        if (msg.info.role !== "assistant") continue;

        if (hasContentParts(msg.parts) && !startsWithThinkingBlock(msg.parts)) {
          prependThinkingBlock(msg, SYNTHETIC_THINKING_CONTENT);
          fixedCount++;
        }
      }

      if (fixedCount > 0 && process.env.DEBUG_THINKING_VALIDATOR) {
        console.log(
          `[${HOOK_NAME}] Fixed ${fixedCount} message(s) by prepending thinking blocks`,
        );
      }
    },
  };
}

/** @deprecated no replacement; removal in the next major */
export function validateMessages(
  messages: MessageWithParts[],
  modelID: string,
): ValidationResult[] {
  const results: ValidationResult[] = [];

  for (let i = 0; i < messages.length; i++) {
    const result = validateMessage(messages[i], messages, i, modelID);
    results.push(result);
  }

  return results;
}

/** @deprecated no replacement; removal in the next major */
export function getValidationStats(results: ValidationResult[]): {
  total: number;
  valid: number;
  fixed: number;
  issues: number;
} {
  return {
    total: results.length,
    valid: results.filter((r) => r.valid && !r.fixed).length,
    fixed: results.filter((r) => r.fixed).length,
    issues: results.filter((r) => !r.valid).length,
  };
}
