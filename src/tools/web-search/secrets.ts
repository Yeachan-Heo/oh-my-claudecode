/**
 * The provider key variables, and the masking of their values in text that comes back from a provider. A provider may
 * echo a key in an error body; the key value is replaced before the text is shown or returned.
 */

export const KEY_VARS = ['BRAVE_API_KEY', 'PERPLEXITY_API_KEY', 'OPENROUTER_API_KEY', 'EXA_API_KEY', 'TAVILY_API_KEY', 'CONTEXT_DEV_API_KEY'] as const;

export const CONTEXT_DEV_KEY_PATTERN = /^\s*[!-~]+\s*$/;

/** The text with every configured key value replaced by [redacted]. */
export function maskSecrets(text: string, env: NodeJS.ProcessEnv): string {
  let masked = text;
  for (const name of KEY_VARS) {
    const value = env[name]?.trim();
    if (value) masked = masked.split(value).join('[redacted]');
  }
  return masked;
}
