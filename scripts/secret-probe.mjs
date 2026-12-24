#!/usr/bin/env node
/* global process, console */
// Owner probe of protected secrets (E18-07, sub-step 0). The live part needs a logged-in Claude Code session, so the owner runs
// it; the tests never do.
//   1. Start Claude Code with the plugin, OMC_ENABLE_TOOLS=secrets and OMC_SECRETS_PROBE=1 in the environment.
//   2. node scripts/secret-probe.mjs capabilities
//      prints what the client declared at initialize (elicitation form and url modes), as recorded by the server.
//   3. In that session ask for a probe secret with secret_request. If a form appears, type a probe value into it. Then:
//      node scripts/secret-probe.mjs transcript <session transcript .jsonl> <probe value>
//      prints how many times the value is in the transcript. The value itself is never printed.
// The result goes to docs/TOOLS.md: a URL mode in the capabilities selects the local-page path, no form and no URL selects only
// `omc secret set` in a terminal (the default).

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { secretsDir } from './lib/secret-store.mjs';

const [command, ...args] = process.argv.slice(2);
const probePath = join(dirname(secretsDir()), 'state', 'secret-probe.json');

if (command === 'capabilities') {
  if (!existsSync(probePath)) {
    console.log(`no probe record at ${probePath}: start the server with OMC_SECRETS_PROBE=1 and open a session`);
    process.exitCode = 1;
  } else {
    console.log(readFileSync(probePath, 'utf8').trimEnd());
  }
} else if (command === 'transcript') {
  const [file, value] = args;
  if (!file || !value) {
    console.error('usage: secret-probe.mjs transcript <file.jsonl> <probe value>');
    process.exitCode = 2;
  } else {
    const text = readFileSync(file, 'utf8');
    // The transcript holds its text as JSON lines, where a quote or a backslash in the value is escaped: both forms count.
    const forms = new Set([value, JSON.stringify(value).slice(1, -1)]);
    const occurrences = [...forms].reduce((sum, form) => sum + (text.split(form).length - 1), 0);
    console.log(`occurrences: ${occurrences}`);
  }
} else {
  console.error('usage: secret-probe.mjs capabilities | transcript <file.jsonl> <probe value>');
  process.exitCode = 2;
}
