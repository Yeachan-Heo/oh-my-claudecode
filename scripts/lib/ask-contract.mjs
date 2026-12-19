/**
 * Contract for AskUserQuestion calls (opt-in: OMC_ASK_CONTRACT=1, read by pre-tool-enforcer.mjs).
 *
 * validateAsk checks the content of the questions and, while a deep-interview state is active, the round
 * rules the state allows. readDeepInterviewState returns that state only when it is readable, active,
 * fresh and owned by the calling session; otherwise the round rules are skipped and only the content checks run.
 *
 * validateAsk returns null for a valid call or { code, hint } for the first failed check.
 */
import process from 'node:process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const SESSION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;
const DEEP_INTERVIEW_STATE_FILE = 'deep-interview-state.json';
const PSEUDO_OTHER = /^(other|inne|inna|something else|none of the above)\b/i;

export function isAskContractOn(env = process.env) {
  return String(env?.OMC_ASK_CONTRACT ?? '').trim() === '1';
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function readJsonObject(path) {
  try {
    if (!existsSync(path)) return null;
    const value = JSON.parse(readFileSync(path, 'utf-8'));
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

/**
 * The deep-interview state of the session, read from the same path as the hook's session mode state
 * (sessions/<id>/ first, then the shared file). Returns null unless the state is active, fresh (its
 * newest of _meta.updatedAt, updated_at, started_at is within staleMs), and owned by sessionId.
 */
export function readDeepInterviewState(stateDir, sessionId, staleMs, now = Date.now()) {
  const safeSessionId = typeof sessionId === 'string' && SESSION_ID_PATTERN.test(sessionId) ? sessionId : '';
  const candidates = safeSessionId
    ? [{ path: join(stateDir, 'sessions', safeSessionId, DEEP_INTERVIEW_STATE_FILE), inSession: true }, { path: join(stateDir, DEEP_INTERVIEW_STATE_FILE), inSession: false }]
    : [{ path: join(stateDir, DEEP_INTERVIEW_STATE_FILE), inSession: false }];
  for (const { path, inSession } of candidates) {
    const state = readJsonObject(path);
    if (!state) continue;
    if (safeSessionId && state.session_id && state.session_id !== safeSessionId) continue;
    if (state.active !== true) return null;
    const meta = state._meta && typeof state._meta === 'object' ? state._meta : {};
    const owned = inSession || (safeSessionId !== '' && meta.sessionId === safeSessionId);
    if (!owned) return null;
    const stamp = [meta.updatedAt, state.updated_at, state.started_at].find(nonEmptyString);
    const stampMs = stamp ? new Date(stamp).getTime() : NaN;
    if (!Number.isFinite(stampMs) || now - stampMs > staleMs) return null;
    return {
      threshold_source: state.threshold_source,
      topology: { status: state.topology?.status, confirmed_at: state.topology?.confirmed_at },
      frontier_mode: state.frontier_mode,
    };
  }
  return null;
}

function violation(code, hint) {
  return { code, hint };
}

export function validateAsk(toolInput, deepInterview) {
  const questions = Array.isArray(toolInput?.questions) ? toolInput.questions : [];
  if (questions.length === 0) {
    return violation('ASK_NO_QUESTIONS', 'send at least one question, each with question text and options.');
  }
  for (const question of questions) {
    if (!nonEmptyString(question?.question)) {
      return violation('ASK_EMPTY_QUESTION', 'every question needs non-empty question text.');
    }
    const labels = new Set();
    for (const option of Array.isArray(question.options) ? question.options : []) {
      const label = typeof option?.label === 'string' ? option.label.trim() : '';
      if (!label) return violation('ASK_EMPTY_OPTION', 'every option needs a non-empty label.');
      const key = label.toLowerCase();
      if (labels.has(key)) return violation('ASK_DUPLICATE_OPTION', `option "${label}" appears twice; give each option a distinct label.`);
      labels.add(key);
      if (PSEUDO_OTHER.test(label)) {
        return violation('ASK_PSEUDO_OTHER', `remove the "${label}" option; the host adds its own Other row.`);
      }
    }
  }
  if (!deepInterview) return null;
  if (!nonEmptyString(deepInterview.threshold_source)) {
    return violation('DI_NO_THRESHOLD', 'the deep-interview state has no threshold_source; write it with state_write before asking.');
  }
  if (deepInterview.topology.status === 'confirmed' && !nonEmptyString(deepInterview.topology.confirmed_at)) {
    return violation('DI_TOPOLOGY_INCOMPLETE', 'topology is confirmed but has no confirmed_at; record it with state_write before asking.');
  }
  if (questions.length > 1 && deepInterview.frontier_mode !== true) {
    return violation('DI_BATCHED', 'ask one question per round or set frontier_mode');
  }
  return null;
}
