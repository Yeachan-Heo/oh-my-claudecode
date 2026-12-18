#!/usr/bin/env node
/**
 * ConfigChange hook: when the user, project, local or policy settings change, the policy drift notice goes to the user
 * (systemMessage). It never blocks the reload. Opt-in with OMC_POLICY_SESSION_CHECK=1; the check itself is in
 * dist/policy/session-drift.js (src/policy/session-drift.ts).
 */

import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { readStdin } from './lib/stdin.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const WATCHED_SOURCES = new Set(['user_settings', 'project_settings', 'local_settings', 'policy_settings']);
const SILENT = { continue: true, suppressOutput: true };

async function main() {
  const input = await readStdin();
  try {
    const data = JSON.parse(input);
    if (process.env.OMC_POLICY_SESSION_CHECK !== '1' || !WATCHED_SOURCES.has(data.source)) {
      console.log(JSON.stringify(SILENT));
      return;
    }
    const { policyDriftNotice } = await import(pathToFileURL(join(__dirname, '..', 'dist', 'policy', 'session-drift.js')).href);
    const notice = policyDriftNotice(data.cwd || process.cwd());
    console.log(JSON.stringify(notice ? { continue: true, systemMessage: notice } : SILENT));
  } catch {
    console.log(JSON.stringify(SILENT));
  }
}

main();
