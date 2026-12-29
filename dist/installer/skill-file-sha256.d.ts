/**
 * sha256 of a skill file's bytes with CRLF read as LF, so a checkout with CRLF line endings digests like the LF copy OMC
 * ships. Every skill digest in the installer, in the .omc-managed marker and in the historical list uses this form.
 */
export declare function normalizedSkillSha256(bytes: Buffer): string;
/** Normalized digest of the file at path, or null when it cannot be read as a file. */
export declare function skillFileSha256(path: string): string | null;
/** True when OMC committed a file with this digest under skills/ at some point in history. */
export declare function isHistoricalSkillSha256(sha256: string): boolean;
