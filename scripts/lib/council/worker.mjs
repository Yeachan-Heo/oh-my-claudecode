#!/usr/bin/env node
// Runs one council round detached from `omc council run`. The CLI writes request.json into the run directory
// and starts this file with the run directory as its only argument. Failures end up in summary.json.
import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { runCouncil } from './runner.mjs';
import { hardenWindowsExeSearch } from '../windows-search.mjs';

hardenWindowsExeSearch();

const runDir = process.argv[2];

function fail(error) {
  const message = error instanceof Error ? error.message : String(error);
  writeFileSync(join(runDir, 'summary.json'), `${JSON.stringify({ status: 'error', error: message }, null, 2)}\n`);
  process.exitCode = 1;
}

function start() {
  let request;
  try {
    request = JSON.parse(readFileSync(join(runDir, 'request.json'), 'utf8'));
  } catch (error) {
    fail(error);
    return;
  }
  runCouncil({ ...request, runDir, env: process.env }).catch(fail);
}

start();
