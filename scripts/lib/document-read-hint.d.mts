/**
 * The note after a failed Read of an Office file (document-read-hint.mjs), or '' for any other call.
 */
export function documentReadNote(
  toolName: string,
  toolInput: unknown,
  env?: Record<string, string | undefined>,
): string;
