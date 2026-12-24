/**
 * Session Recovery Storage Operations
 *
 * Functions for reading and manipulating stored session data.
 */
import type { StoredMessageMeta, StoredPart } from './types.js';
/**
 * Generate a unique part ID
 */
export declare function generatePartId(): string;
/**
 * Get the directory containing messages for a session
 */
export declare function getMessageDir(sessionID: string): string;
/**
 * Read all messages for a session
 * @deprecated no replacement; removal in the next major
 */
export declare function readMessages(sessionID: string): StoredMessageMeta[];
/**
 * Read all parts for a message
 * @deprecated no replacement; removal in the next major
 */
export declare function readParts(messageID: string): StoredPart[];
/**
 * Check if a part has content (not thinking/meta)
 */
export declare function hasContent(part: StoredPart): boolean;
/**
 * Check if a message has content
 */
export declare function messageHasContent(messageID: string): boolean;
/**
 * Inject a text part into a message
 * @deprecated no replacement; removal in the next major
 */
export declare function injectTextPart(sessionID: string, messageID: string, text: string): boolean;
/**
 * Find all messages with empty content
 * @deprecated no replacement; removal in the next major
 */
export declare function findEmptyMessages(sessionID: string): string[];
/**
 * Find empty message by index (with fuzzy matching)
 */
export declare function findEmptyMessageByIndex(sessionID: string, targetIndex: number): string | null;
/**
 * Find messages that have thinking blocks
 * @deprecated no replacement; removal in the next major
 */
export declare function findMessagesWithThinkingBlocks(sessionID: string): string[];
/**
 * Find messages that have thinking but no content
 */
export declare function findMessagesWithThinkingOnly(sessionID: string): string[];
/**
 * Find messages with orphan thinking (thinking not first)
 * @deprecated no replacement; removal in the next major
 */
export declare function findMessagesWithOrphanThinking(sessionID: string): string[];
/**
 * Prepend a generic synthetic thinking part to a message.
 *
 * Never copy prior assistant thinking into a later message: doing so can leak
 * stale task context into a newer turn and make the model appear to answer an
 * old request instead of the latest user input (issue #1386).
 * @deprecated no replacement; removal in the next major
 */
export declare function prependThinkingPart(sessionID: string, messageID: string): boolean;
/**
 * Strip all thinking parts from a message
 * @deprecated no replacement; removal in the next major
 */
export declare function stripThinkingParts(messageID: string): boolean;
/**
 * Replace empty text parts with placeholder text
 * @deprecated no replacement; removal in the next major
 */
export declare function replaceEmptyTextParts(messageID: string, replacementText?: string): boolean;
/**
 * Find messages with empty text parts
 */
export declare function findMessagesWithEmptyTextParts(sessionID: string): string[];
/**
 * Find message by index that needs thinking block
 */
export declare function findMessageByIndexNeedingThinking(sessionID: string, targetIndex: number): string | null;
