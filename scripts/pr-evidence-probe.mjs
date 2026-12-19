#!/usr/bin/env node
/* global process */
/**
 * Owner probe for the PR evidence upload: checks that the PR page and the upload policy of a live PR still have the fields the upload
 * reads. It prints field names only and uploads nothing.
 *
 *   OMC_PR_EVIDENCE_UPLOAD=1 OMC_GH_WEB_COOKIE_FILE=<cookie file> node scripts/pr-evidence-probe.mjs <pr-url>
 */
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';
import { probePrEvidence } from './pr-evidence-upload.mjs';

hardenWindowsExeSearch();

const [prUrl] = process.argv.slice(2);
if (!prUrl) {
  process.stderr.write('usage: pr-evidence-probe.mjs <pr-url>\n');
  process.exitCode = 1;
} else {
  process.exitCode = await probePrEvidence({ prUrl });
}
