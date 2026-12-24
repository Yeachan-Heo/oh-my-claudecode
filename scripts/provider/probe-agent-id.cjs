#!/usr/bin/env node
'use strict';
// Probe of the subagent role, run by the owner on a real account (not part of the test suite). The SubagentStart hook wrote
// one file per subagent, named by its agent id, to accounts/agents/<session>/. The gateway recording (--record-headers-file)
// holds the agent id that each provider request carried in x-claude-code-agent-id. The probe checks that every hook id is
// among the header ids. The recording holds no session id, so it may hold ids of other sessions and of earlier runs too.
//
// Usage: node scripts/provider/probe-agent-id.cjs <recording.jsonl> <accounts/agents/<session> directory>
// Every recording row that parses as a JSON object with a string field agentId counts; other rows are skipped.
// Output: one JSON line with the verdict and the counts (extraHeaderIds is the header ids that are no hook id, null without a link).
//   equal  every hook id is a header id: the role mapping works as written
//   affix  every hook id is a header id with one constant prefix and suffix: the gateway must normalize that rule
//   none   no link between the two, or no role file to judge: the owner decides on the time-based mapping
const { readdirSync, readFileSync } = require('node:fs');

// The prefix and suffix that turn every hook id into a header id, or null. The first pair of a header id and a hook id that
// hold the hook id decides the candidate.
function affixOf(hookIds, headerSet) {
  for (const header of headerSet) {
    for (const core of hookIds) {
      const at = header.indexOf(core);
      if (at < 0) continue;
      const prefix = header.slice(0, at);
      const suffix = header.slice(at + core.length);
      if (hookIds.every((id) => headerSet.has(`${prefix}${id}${suffix}`))) return { prefix, suffix };
    }
  }
  return null;
}

function agentIdsOf(recording) {
  const ids = new Set();
  for (const line of readFileSync(recording, 'utf8').split('\n')) {
    if (!line) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const id = row !== null && typeof row === 'object' ? row.agentId : undefined;
    if (typeof id === 'string' && id !== '') ids.add(id);
  }
  return ids;
}

function main(argv) {
  const [recording, dir] = argv;
  if (!recording || !dir) {
    console.error('usage: probe-agent-id.cjs <recording.jsonl> <accounts/agents/<session> directory>');
    return 2;
  }
  const headerSet = agentIdsOf(recording);
  const hookIds = readdirSync(dir).filter((name) => name.endsWith('.json') && name !== '.json').map((name) => name.slice(0, -'.json'.length)).sort();
  const base = { hookFiles: hookIds.length, headerIds: headerSet.size };
  if (hookIds.length === 0) {
    console.log(JSON.stringify({ verdict: 'none', ...base, extraHeaderIds: null }));
    return 0;
  }
  if (hookIds.every((id) => headerSet.has(id))) {
    console.log(JSON.stringify({ verdict: 'equal', ...base, extraHeaderIds: headerSet.size - hookIds.length }));
    return 0;
  }
  const affix = affixOf(hookIds, headerSet);
  if (affix) {
    console.log(JSON.stringify({ verdict: 'affix', ...base, extraHeaderIds: headerSet.size - hookIds.length, ...affix }));
    return 0;
  }
  console.log(JSON.stringify({ verdict: 'none', ...base, extraHeaderIds: null }));
  return 0;
}

process.exitCode = main(process.argv.slice(2));
