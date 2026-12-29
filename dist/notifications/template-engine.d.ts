/**
 * Template Interpolation Engine
 *
 * Lightweight {{variable}} interpolation with {{#if var}}...{{/if}} conditionals.
 * No external dependencies.
 */
import type { NotificationPayload } from "./types.js";
/**
 * Build the full variable map from a notification payload.
 * Includes raw payload fields (string-converted) and computed variables.
 */
export declare function computeTemplateVariables(payload: NotificationPayload): Record<string, string>;
/**
 * Interpolate a template string with payload values.
 *
 * 1. Process {{#if var}}...{{/if}} conditionals
 * 2. Replace {{variable}} placeholders
 * 3. Post-process to normalize blank lines
 */
export declare function interpolateTemplate(template: string, payload: NotificationPayload): string;
/**
 * Validate a template string for unknown variables.
 * Returns { valid, unknownVars }.
 */
export declare function validateTemplate(template: string): {
    valid: boolean;
    unknownVars: string[];
};
/**
 * Fill the strings of a JSON body template. Keys and non-string values stay as they are.
 * The template is copied before filling, so the caller's object is never changed.
 */
export declare function renderBodyTemplate(template: Record<string, unknown>, payload: NotificationPayload, mapValue?: (text: string) => string): Record<string, unknown>;
