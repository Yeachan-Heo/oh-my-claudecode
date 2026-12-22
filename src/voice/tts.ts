/**
 * Process helpers of the speech recognizer (stt.ts): the environment a recognizer gets and the argv template split.
 *
 * The argv template and the environment rules follow hermes-agent
 * apps/docs/content/en/user-guide/features/tts.md (MIT).
 */

/**
 * A name with a credential word as an underscore-delimited segment: FOO_API_KEY, GITHUB_TOKEN, DB_PASSWORD,
 * AWS_SECRET_ACCESS_KEY and AWS_ACCESS_KEY_ID. Matching the whole name, not just its suffix, keeps compound
 * credential names such as the AWS key pair out of the recognizer environment.
 */
const SECRET_NAME = /(^|_)(KEY|KEYS|TOKEN|TOKENS|SECRET|SECRETS|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|CREDENTIALS|CREDS)(_|$)/i;

/** Environment for a speech recognizer: no OMC_* variables and no credential-looking names. */
export function engineEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || name.startsWith("OMC_") || SECRET_NAME.test(name)) continue;
    out[name] = value;
  }
  return out;
}

/** Splits an argv template on whitespace; single and double quotes group a token. */
export function splitArgv(template: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let inToken = false;
  for (const ch of template) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
    } else if (/\s/.test(ch)) {
      if (inToken) tokens.push(current);
      current = "";
      inToken = false;
    } else {
      current += ch;
      inToken = true;
    }
  }
  if (quote) throw new Error("the argv template has an unclosed quote");
  if (inToken) tokens.push(current);
  return tokens;
}
