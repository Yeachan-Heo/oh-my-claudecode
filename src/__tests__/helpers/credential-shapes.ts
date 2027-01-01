/**
 * Made-up credential values and ordinary sentences for the tests of the places that mask or refuse credentials.
 * Each value is a known prefix and a repeated letter, joined at run time, so the source holds no whole key.
 */

export interface CredentialSample {
  /** What issues keys of this shape. */
  name: string;
  /** The start of the key, which a mask may leave visible. */
  prefix: string;
  value: string;
}

function sample(name: string, prefix: string, length: number): CredentialSample {
  return { name, prefix, value: prefix + 'a'.repeat(length) };
}

export const OPENAI_PROJECT_KEY = sample('OpenAI project key', 'sk-proj-', 40);
export const GOOGLE_API_KEY = sample('Google API key', 'AIza', 35);

/** Sentences that name a key, a token or a pass and hold no credential: they must stay as they are. */
export const ORDINARY_SENTENCES: readonly string[] = [
  'Tests must pass: run npm test before every push',
  'Primary key: use UUID v7 for every table',
  'Never log a token: mask it first',
  'Cache key: include the tenant id',
  'API keys: read them from the environment',
];
