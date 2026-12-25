/* global process */
// PR watch inbox for the hooks: the pending events of the PRs bound to this session, as text for additionalContext.
// The events carry titles and comments from GitHub, so the text is framed as untrusted data (scripts/lib/context-text-sanitize.mjs).
// Everything here is fail-open: a hook never fails because the watch failed.

import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadEnvelope } from './context-text-loader.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

async function watchStore() {
  try {
    return await import(pathToFileURL(join(HERE, '..', '..', 'dist', 'features', 'pr-watch', 'store.js')).href);
  } catch {
    return null;
  }
}

/** The text to add to the hook output for the events pending in this directory and session; '' when there are none. */
export async function prWatchInboxText(data) {
  if (process.env.OMC_PR_WATCH !== '1') return '';
  try {
    const store = await watchStore();
    if (!store) return '';
    const cwd = data.cwd || data.directory || process.cwd();
    const events = store.claimPending(cwd, data.session_id || data.sessionId || '');
    if (events.length === 0) return '';
    const body = `[omc pr-watch]\n${events.map((event) => event.summary).join('\n')}`;
    const envelope = await loadEnvelope();
    if (!envelope) return body;
    return envelope.untrustedEnvelope(body, 'process-output') || body;
  } catch {
    return '';
  }
}

/** Remembers the comment keys of the links that a `gh` command printed, so the watch skips the session's own comments. */
export async function prWatchRecordOwnComments(data) {
  if (process.env.OMC_PR_WATCH !== '1' || data.tool_name !== 'Bash') return;
  try {
    const store = await watchStore();
    if (!store) return;
    const response = data.tool_response;
    const text = typeof response === 'string' ? response : `${response?.stdout ?? ''}\n${response?.stderr ?? ''}`;
    store.recordPostedComments(text);
  } catch {
    // The skip list is best effort: a missed key only lets one own comment through.
  }
}
