#!/usr/bin/env node
/* global process, console */
// Owner probe of a 1Password read. It needs the op CLI and a service account, so the owner runs it; the tests never do.
//   1. Put the service account token in op-token in the secrets directory (~/.omc/secrets, or $OMC_HOME/secrets), mode 0600 or narrower.
//   2. node scripts/op-probe.mjs op://VAULT/ITEM/FIELD
//      prints "ok: value of N characters" when op reads the reference, else the failure status. The value is never printed.
// The read is opRead (scripts/lib/onepassword.mjs), the same call the CLI makes.

import { hardenWindowsExeSearch } from './lib/windows-search.mjs';
import { isOpReference, opRead, opTokenFile } from './lib/onepassword.mjs';

hardenWindowsExeSearch();

const READ_DEADLINE_MS = 15_000;

const ref = process.argv[2];
if (!ref || !isOpReference(ref)) {
  console.error('usage: op-probe.mjs op://VAULT/ITEM/FIELD');
  process.exitCode = 2;
} else {
  const read = opRead(ref, { deadlineMs: READ_DEADLINE_MS });
  if (read.ok) {
    console.log(`ok: value of ${read.value.length} characters`);
  } else {
    const hint = {
      'token-missing': `token-missing (${opTokenFile()})`,
      'token-unsafe': 'token-unsafe (the token file must be mode 0600 or narrower)',
      timeout: 'timeout',
      failed: 'op read failed or printed nothing',
    };
    console.log(`failed: ${hint[read.status]}`);
    process.exitCode = 1;
  }
}
