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

/** The GitHub tokens: classic, OAuth, app user, installation (both forms), refresh and fine-grained. */
export const GITHUB_TOKENS: readonly CredentialSample[] = [
  sample('classic GitHub token', 'ghp_', 36),
  sample('GitHub OAuth token', 'gho_', 36),
  sample('GitHub App user token', 'ghu_', 36),
  sample('GitHub App installation token', 'ghs_', 36),
  { name: 'stateless GitHub App installation token', prefix: 'ghs_', value: ['ghs_123456_eyJ' + 'a'.repeat(17), 'b'.repeat(80), 'c'.repeat(342)].join('.') },
  sample('GitHub refresh token', 'ghr_', 76),
  { name: 'fine-grained GitHub token', prefix: 'github_pat_', value: ['github_pat', 'a'.repeat(22), 'b'.repeat(59)].join('_') },
];

/** Keys of GitLab (both forms), Slack and Google. */
export const OTHER_TOKENS: readonly CredentialSample[] = [
  sample('GitLab token', 'glpat-', 20),
  { name: 'GitLab token with parts', prefix: 'glpat-', value: ['glpat-' + 'a'.repeat(27), '01', 'b'.repeat(9)].join('.') },
  { name: 'Slack bot token', prefix: 'xoxb-', value: ['xoxb', '1'.repeat(12), '2'.repeat(12), 'a'.repeat(24)].join('-') },
  { name: 'Slack token with an underscore', prefix: 'xoxb-', value: ['xoxb', '123456', '123456', 'abc_somemore_' + 'a'.repeat(8)].join('-') },
  { name: 'Slack user token', prefix: 'xoxp-', value: ['xoxp', '111', '222', '333', 'a'.repeat(32)].join('-') },
  { name: 'Slack web client token', prefix: 'xoxc-', value: ['xoxc', '1'.repeat(12), '2'.repeat(12), 'a'.repeat(64)].join('-') },
  { name: 'Slack session cookie', prefix: 'xoxd-', value: 'xoxd-' + ['a'.repeat(8), 'b'.repeat(20), 'c'.repeat(8)].join('%2B') + '%3D' },
  { name: 'Slack refresh token', prefix: 'xoxe-', value: ['xoxe', '1', 'a'.repeat(40)].join('-') },
  { name: 'Slack app-level token', prefix: 'xapp-', value: ['xapp', '1', 'A' + '1'.repeat(10), '2'.repeat(12), 'a'.repeat(64)].join('-') },
  GOOGLE_API_KEY,
];

/** Sentences that name a key, a token or a pass and hold no credential: they must stay as they are. */
export const ORDINARY_SENTENCES: readonly string[] = [
  'Tests must pass: run npm test before every push',
  'Primary key: use UUID v7 for every table',
  'Never log a token: mask it first',
  'Cache key: include the tenant id',
  'API keys: read them from the environment',
];
