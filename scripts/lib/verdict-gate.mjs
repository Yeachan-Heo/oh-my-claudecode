/* global process */
// SubagentStop verdict gate. Off unless OMC_VERDICT_GATE=1. With it on, a stop of an agent whose type is listed in
// OMC_VERDICT_GATE_AGENTS (comma separated, namespace prefix and letter case ignored; unset or empty lists nothing) is blocked once
// when its last message has no unambiguous VERDICT field. The second stop of the same turn (stop_hook_active) is released.
//
// Recognised forms (the field name is uppercase; lines inside code fences are ignored):
//   VERDICT: APPROVE            plain
//   **VERDICT:** APPROVE        bold; also **VERDICT**: APPROVE, **VERDICT: APPROVE**, a list bullet or a quote mark in front
//   ## VERDICT                  a heading (1-6 #, optional trailing colon) whose text is the next non-empty line
// The value must start with a verdict of the OMC agent vocabulary (APPROVE, REJECT, ITERATE, PASS, FAIL, INCOMPLETE,
// REQUEST_CHANGES or REQUEST CHANGES, NEEDS_MORE_EVIDENCE, COMMENT) and must not name another one after it. Several fields are
// one verdict only when they carry the same text. Anything else is "no verdict": the stop is blocked with a short request for the field.
//
// Pure decision only: the hook script owns the process, the switch check that loads this module, and the fail-open wrapper.

const BLOCK_REASON = 'Your final report has no unambiguous VERDICT field. Reply once more with the same report and exactly one VERDICT line, '
  + 'for example "VERDICT: APPROVE" (or REJECT, ITERATE, PASS, FAIL, INCOMPLETE, REQUEST_CHANGES, NEEDS_MORE_EVIDENCE, COMMENT).';

const VERDICT_WORDS = 'APPROVE|REJECT|ITERATE|PASS|FAIL|INCOMPLETE|REQUEST[ _]CHANGES|NEEDS[ _]MORE[ _]EVIDENCE|COMMENT';
const LEADING_VERDICT = new RegExp(`^[\\[(]?\\s*(?:${VERDICT_WORDS})\\b`, 'i');
const ANY_VERDICT = new RegExp(`\\b(?:${VERDICT_WORDS})\\b`, 'i');
const FIELD = /^\s*(?:[-*>]\s+)?\**VERDICT\**\s*:\s*(.*)$/;
const HEADING = /^\s*#{1,6}\s*VERDICT\s*:?\s*$/;

const bareType = (type) => String(type).trim().split(':').pop().toLowerCase();
const clean = (text) => text.replace(/\*+/g, ' ').replace(/\s+/g, ' ').trim();

export function verdictGateEnabled(env = process.env) {
  return String(env.OMC_VERDICT_GATE ?? '').trim() === '1';
}

export function gatedAgentTypes(env = process.env) {
  return String(env.OMC_VERDICT_GATE_AGENTS ?? '').split(',').map(bareType).filter(Boolean);
}

/** Collects the VERDICT field values of a message (normalised text, '' for an empty field). */
export function findVerdictFields(message) {
  const lines = String(message).split(/\r?\n/);
  const fields = [];
  let fenced = false;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*(```|~~~)/.test(lines[i])) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const inline = FIELD.exec(lines[i]);
    if (inline) {
      fields.push(clean(inline[1]));
      continue;
    }
    if (HEADING.test(lines[i])) {
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j++;
      fields.push(j < lines.length && !/^\s*#/.test(lines[j]) ? clean(lines[j]) : '');
    }
  }
  return fields;
}

/** { ok, reason }: ok when there is at least one field, none is empty, they all carry the same text and that text is one verdict. */
export function judgeVerdict(message) {
  const fields = findVerdictFields(message);
  if (fields.length === 0) return { ok: false, reason: 'missing' };
  if (fields.some((field) => !field)) return { ok: false, reason: 'empty' };
  if (new Set(fields.map((field) => field.toLowerCase())).size > 1) return { ok: false, reason: 'conflict' };
  const value = fields[0];
  const lead = LEADING_VERDICT.exec(value);
  if (!lead || ANY_VERDICT.test(value.slice(lead[0].length))) return { ok: false, reason: 'unknown' };
  return { ok: true, reason: 'ok' };
}

/** Hook output for the stop: { decision: 'block', reason } to hold the stop, or null to let the tracker run. */
export function decideVerdictGate(data, env = process.env, { auditValid = false } = {}) {
  if (!verdictGateEnabled(env)) return null;
  if (!data || typeof data !== 'object' || typeof data.agent_type !== 'string') return null;
  if (!gatedAgentTypes(env).includes(bareType(data.agent_type))) return null;
  if (typeof data.last_assistant_message !== 'string') return null;
  if (data.stop_hook_active === true) return null;
  if (auditValid) return null;
  if (judgeVerdict(data.last_assistant_message).ok) return null;
  return { decision: 'block', reason: BLOCK_REASON };
}
