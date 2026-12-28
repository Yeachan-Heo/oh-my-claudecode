#!/usr/bin/env node
/**
 * Candidate-side containment only. The no-committed-build-artifacts job checks
 * out pull-request head code, so an accepted result here is not an
 * authorization for generated artifacts and never supplies merge approval.
 */
import { spawnSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import process from 'node:process';

const SHA = /^[0-9a-f]{40}$/;
const REPOSITORY_NAME = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
const LOGIN_NAME = /^[A-Za-z0-9-]+$/;

function readInput(env, name, pattern) {
  const value = env[name];
  if (typeof value !== 'string' || value.trim().length === 0) {
    return { ok: false, reason: `${name} is missing` };
  }
  if (value !== value.trim() || (pattern && !pattern.test(value))) {
    return { ok: false, reason: `${name} is malformed` };
  }
  return { ok: true, value };
}

function readVersion(sha, label) {
  const result = spawnSync('git', ['show', `${sha}:package.json`], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    return { ok: false, reason: `${label} package.json is unreadable from ${sha}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    return { ok: false, reason: `${label} package.json is not valid JSON at ${sha}` };
  }
  const version = parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
    ? parsed.version
    : undefined;
  if (typeof version !== 'string' || version.length === 0 || version !== version.trim()) {
    return { ok: false, reason: `${label} package.json has an invalid version at ${sha}` };
  }
  return { ok: true, value: version };
}

function decide(env) {
  const inputs = [
    ['BASE_REF', null],
    ['REPOSITORY', REPOSITORY_NAME],
    ['REPOSITORY_OWNER', LOGIN_NAME],
    ['HEAD_REPO', REPOSITORY_NAME],
    ['AUTHOR_LOGIN', LOGIN_NAME],
    ['FRESHNESS_RESULT', null],
    ['BASE_SHA', SHA],
    ['HEAD_SHA', SHA],
  ];
  const values = {};
  for (const [name, pattern] of inputs) {
    const checked = readInput(env, name, pattern);
    if (!checked.ok) return { accept: false, reason: checked.reason };
    values[name] = checked.value;
  }
  if (values.BASE_REF !== 'main') {
    return { accept: false, reason: `base ref is not main: ${JSON.stringify(values.BASE_REF)}` };
  }
  if (values.HEAD_REPO !== values.REPOSITORY) {
    return {
      accept: false,
      reason: `head repository ${JSON.stringify(values.HEAD_REPO)} does not match repository ${JSON.stringify(values.REPOSITORY)}`,
    };
  }
  if (values.AUTHOR_LOGIN !== values.REPOSITORY_OWNER) {
    return {
      accept: false,
      reason: `author ${JSON.stringify(values.AUTHOR_LOGIN)} is not the repository owner ${JSON.stringify(values.REPOSITORY_OWNER)}`,
    };
  }
  if (values.FRESHNESS_RESULT !== 'success') {
    return {
      accept: false,
      reason: `Release Build Freshness result is ${JSON.stringify(values.FRESHNESS_RESULT)}, not "success"`,
    };
  }
  const baseVersion = readVersion(values.BASE_SHA, 'base');
  if (!baseVersion.ok) return { accept: false, reason: baseVersion.reason };
  const headVersion = readVersion(values.HEAD_SHA, 'head');
  if (!headVersion.ok) return { accept: false, reason: headVersion.reason };
  if (baseVersion.value === headVersion.value) {
    return { accept: false, reason: `package.json version is unchanged at ${JSON.stringify(baseVersion.value)}` };
  }
  return {
    accept: true,
    reason: `Release PR into main changed version ${JSON.stringify(baseVersion.value)} -> ${JSON.stringify(headVersion.value)} and Release Build Freshness succeeded`,
  };
}

function main() {
  const outputPath = process.env.GITHUB_OUTPUT;
  const decision = typeof outputPath === 'string' && outputPath.length > 0
    ? decide(process.env)
    : { accept: false, reason: 'GITHUB_OUTPUT is missing' };
  process.stdout.write(`accept=${decision.accept ? 'true' : 'false'}: ${decision.reason}\n`);
  if (typeof outputPath !== 'string' || outputPath.length === 0) {
    process.stderr.write('GITHUB_OUTPUT is missing\n');
    process.exit(1);
  }
  try {
    appendFileSync(outputPath, `accept=${decision.accept ? 'true' : 'false'}\n`);
  } catch {
    process.stderr.write('GITHUB_OUTPUT is not writable\n');
    process.exit(1);
  }
}

main();
