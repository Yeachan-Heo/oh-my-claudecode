#!/usr/bin/env node
'use strict';
// Probe of the subagent role, run by the owner on a real account (not part of the test suite). The SubagentStart hook wrote
// one file per subagent, named by its agent id, to accounts/agents/<session>/. The gateway recording (--record-headers-file)
// holds the agent id that each provider request carried in x-claude-code-agent-id. The probe compares the two sets.
//
// Usage: node scripts/provider/probe-agent-id.cjs <recording.jsonl> <accounts/agents/<session> directory>
// Every recording row with a non-empty string field agentId counts. Output: one JSON line with the verdict and the counts.
//   equal  the hook ids and the header ids are the same set: the role mapping works as written
//   affix  every header id is the hook id with one constant prefix and suffix: the gateway must normalize that rule
//   none   no link between the two: the owner decides on the time-based mapping
const { readdirSync, readFileSync } = require('node:fs');

function affixOf(hookIds, headerIds) {
  if (hookIds.length === 0 || hookIds.length !== headerIds.length) return null;
  const sample = headerIds[0];
  for (const core of hookIds) {
    const at = sample.indexOf(core);
    if (at < 0) continue;
    const prefix = sample.slice(0, at);
    const suffix = sample.slice(at + core.length);
    const mapped = hookIds.map((id) => `${prefix}${id}${suffix}`).sort();
    if (JSON.stringify(mapped) === JSON.stringify([...headerIds].sort())) return { prefix, suffix };
  }
  return null;
}

function main(argv) {
  const [recording, dir] = argv;
  if (!recording || !dir) {
    console.error('usage: probe-agent-id.cjs <recording.jsonl> <accounts/agents/<session> directory>');
    return 2;
  }
  const headerIds = [...new Set(
    readFileSync(recording, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line).agentId)
      .filter((id) => typeof id === 'string' && id !== ''),
  )].sort();
  const hookIds = readdirSync(dir).filter((name) => name.endsWith('.json')).map((name) => name.slice(0, -'.json'.length)).sort();
  const same = JSON.stringify(hookIds) === JSON.stringify(headerIds);
  const affix = same ? null : affixOf(hookIds, headerIds);
  const verdict = same ? 'equal' : affix ? 'affix' : 'none';
  console.log(JSON.stringify({ verdict, hookFiles: hookIds.length, headerIds: headerIds.length, ...(affix ?? {}) }));
  return 0;
}

process.exitCode = main(process.argv.slice(2));
