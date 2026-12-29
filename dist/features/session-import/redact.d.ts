/**
 * Redact `text`. `redactions` is the number of `***` markers the masking added, so a marker the source
 * already held is not counted.
 */
export declare function redactImportedText(text: string): {
    value: string;
    redactions: number;
};
/**
 * Redact every string leaf of a JSON value before serialization: JSON encodes control characters such as ESC, so
 * redacting only the serialized line would leave a coloured credential split across escape text.
 */
export declare function redactJsonValue(value: unknown, redact: (text: string) => string): unknown;
/**
 * Redact a JSON value for evidence: redact decoded string values first, serialize, then redact the serialized text again
 * so contextual rules keep field-name context such as `"password":"..."`.
 */
export declare function redactJsonEvidence(value: unknown, redact: (text: string) => string): string;
