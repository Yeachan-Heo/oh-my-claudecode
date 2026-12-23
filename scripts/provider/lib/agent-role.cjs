'use strict';
// Subagent roles for the account pool. The SubagentStart hook writes one file per subagent of a provider session that has roles on
// (OMC_PROVIDER_AGENT_ROLES, see subagent-tracker.mjs), and the
// gateway reads it for each request that carries that agent id (header x-claude-code-agent-id). The pool then picks an
// account that declares the role (accounts[].roles). The file is <accounts>/agents/<session>/<agent>.json, mode 0600, written
// atomically (temporary file, then rename) with no lock: one file per agent, so parallel hooks never share a file. The
// session directory is removed with the session (accounts.cjs). Only the role is stored: no label, key or prompt.
const { mkdirSync, readFileSync, renameSync, writeFileSync } = require('node:fs');
const { randomBytes } = require('node:crypto');
const { join } = require('node:path');

// The same plain-name rule as session names in accounts.cjs.
const NAME_RE = /^(?!\.{1,2}$)(?!__proto__$)[A-Za-z0-9_.-]{1,128}$/;

const plainName = (value) => typeof value === 'string' && NAME_RE.test(value);

// The role of an agent type: the part after the last colon, so a plugin prefix (my-plugin:reviewer) is dropped. Null when empty.
function roleOf(agentType) {
  if (typeof agentType !== 'string') return null;
  const role = agentType.slice(agentType.lastIndexOf(':') + 1).trim();
  return role === '' ? null : role;
}

// Writes the role of one agent of a session under the accounts directory. Returns false, and writes nothing, for a name that
// is not a plain name or for a missing role.
function writeAgentRole(accounts, session, agent, role) {
  if (!plainName(session) || !plainName(agent) || typeof role !== 'string' || role === '') return false;
  const dir = join(accounts, 'agents', session);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${agent}.json`);
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ role })}\n`, { mode: 0o600 });
  renameSync(tmp, file);
  return true;
}

// The role of an agent of a session, or null when there is no file for it or it cannot be read.
function readAgentRole(accounts, session, agent) {
  if (!plainName(session) || !plainName(agent)) return null;
  try {
    const { role } = JSON.parse(readFileSync(join(accounts, 'agents', session, `${agent}.json`), 'utf8'));
    return typeof role === 'string' && role !== '' ? role : null;
  } catch {
    return null;
  }
}

module.exports = { roleOf, writeAgentRole, readAgentRole };
