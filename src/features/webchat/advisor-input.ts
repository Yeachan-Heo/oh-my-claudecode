/**
 * Loads the path rules and the redaction of the advisor input builder, scripts/provider/lib/advisor-input.cjs.
 * It is a plain CommonJS file in the package scripts/, found from the package root the same way the ask command
 * finds its scripts: beside the bundle (bridge/cli.cjs) or in an ancestor of dist/ or src/.
 */

import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebchatError } from './types.js';

const ADVISOR_INPUT_SCRIPT = join('scripts', 'provider', 'lib', 'advisor-input.cjs');

export interface AdvisorInputLib {
  verifyPath(raw: string, base: string, options: { env: NodeJS.ProcessEnv }): { real?: string; refusal?: string };
  /** The refusal reason of a path that may be written, or null. rel is relative to the repository root, slash-separated. */
  writeRefusal(raw: string, rel: string, env?: NodeJS.ProcessEnv): string | null;
  /** The secrets the patterns find in text, each as the exact text it matches (at most 50 distinct). */
  secretsInText(text: string): string[];
  /** The text with the secrets masked as [REDACTED]: the credential shapes of redact.cjs and the secret patterns of the advisor input. */
  maskSecrets(text: string): string;
  caps(env: NodeJS.ProcessEnv): { input: number };
}

let advisorInput: AdvisorInputLib | null = null;

function packageRoot(): string {
  // The CommonJS bundle (bridge/cli.cjs) has __dirname; source and dist use import.meta.url.
  const here = typeof __dirname !== 'undefined' ? __dirname : dirname(fileURLToPath(import.meta.url));
  for (const up of [join(here, '..'), join(here, '..', '..'), join(here, '..', '..', '..')]) {
    if (existsSync(join(up, ADVISOR_INPUT_SCRIPT))) return up;
  }
  throw new WebchatError(`${ADVISOR_INPUT_SCRIPT} is missing from the package`);
}

/** The loaded module, loaded once. */
export function loadAdvisorInput(): AdvisorInputLib {
  if (advisorInput === null) {
    const script = join(packageRoot(), ADVISOR_INPUT_SCRIPT);
    advisorInput = createRequire(script)(script) as AdvisorInputLib;
  }
  return advisorInput;
}
