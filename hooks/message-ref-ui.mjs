/* global h */
/**
 * Message ref UI (opt-in, OMC_MESSAGE_REF=1): shows each reply's #id (the first 7 characters of its transcript uuid) under
 * it, adds "Reply to this (#id)" to the desktop app's right-click menu on a reply, and adds /msg-id, which puts the last
 * reply's #id in the prompt box. scripts/lib/message-ref.mjs resolves the #id when the prompt is sent.
 *
 * A reply row's requestId is the API message id plus a block suffix ("msg_011Ci...-t0"), not the
 * transcript uuid. Each transcript entry carries both (message.id and uuid), so the module reads the
 * end of the transcript to map one to the other. A reply still streaming is not in the transcript
 * yet, so an id that is missing is looked up again a few times (MAX_RETRIES), and once more at the
 * end of each turn.
 *
 * DISABLE_OMC=1|true and OMC_SKIP_HOOKS containing message-ref or skill-injector turn it off, as they do the hook.
 */

const ROW_ID = /^(msg_[A-Za-z0-9]+(?:_[A-Za-z0-9]+)*)-t\d+$/;
const READ_GAP_MS = 2000;
const RETRY_MS = 2500; // doubles with each retry: 2.5 s to 40 s, 77.5 s in all
const MAX_RETRIES = 5;
const TAIL_BYTES = 4 * 1024 * 1024; // the most one $.fs.read returns

const idByMessage = new Map();
const missing = new Set(); // message ids that were drawn before the transcript had them
let lastRead = 0;
let lastSeen; // path and size of the transcript at the last read
let reading;
let followUp; // the one read queued after reading by a forced refresh
let enabled;

function isEnabled($) {
  enabled ??= (async () => {
    if ((await $.env.get('OMC_MESSAGE_REF')) !== '1') return false;
    const off = await $.env.get('DISABLE_OMC');
    const skip = String((await $.env.get('OMC_SKIP_HOOKS')) ?? '').split(',').map((s) => s.trim());
    return off !== '1' && off !== 'true' && !skip.includes('message-ref') && !skip.includes('skill-injector');
  })().catch(() => false);
  return enabled;
}

async function readTranscript($) {
  const { transcriptPath } = await $.session.info();
  if (!transcriptPath) return;
  const { size } = await $.fs.stat(transcriptPath);
  if (lastSeen === `${transcriptPath}:${size}`) return;
  const offset = Math.max(0, size - TAIL_BYTES);
  const text = await $.fs.read(transcriptPath, { offset, length: size - offset });
  if (typeof text !== 'string') return;
  mapReplies(text);
  lastSeen = `${transcriptPath}:${size}`;
  const found = [...missing].filter((id) => idByMessage.has(id));
  for (const id of found) missing.delete(id);
  if (found.length) $.ui.invalidate('ui.render');
}

function startRead($) {
  lastRead = Date.now();
  const current = readTranscript($).catch(() => {});
  reading = current;
  current.then(() => { if (reading === current) reading = undefined; });
  return current;
}

// One read serves every row that asks while it runs. Drawing starts at most one per READ_GAP_MS; a retry always looks.
// A forced refresh waits for the read in flight and reads again, so an append that landed during that read is seen;
// forced refreshes that arrive during the same read share the follow-up.
function refresh($, now = false) {
  if (now) {
    if (followUp) return followUp;
    if (!reading) return startRead($);
    const current = reading;
    followUp = current.then(() => {
      if (reading === current) reading = undefined;
      followUp = undefined;
      return startRead($);
    });
    return followUp;
  }
  if (reading) return reading;
  if (Date.now() - lastRead >= READ_GAP_MS) return startRead($);
  return undefined;
}

function retryLater($, message, attempt = 0) {
  $.clock.after(RETRY_MS * 2 ** attempt, async () => {
    if (missing.has(message)) await refresh($, true);
    if (missing.has(message) && attempt + 1 < MAX_RETRIES) retryLater($, message, attempt + 1);
  });
}

/** The #id of the reply drawn in a row, or undefined when the row is no reply or is not mapped (yet). */
export async function shortId($, requestId) {
  const message = ROW_ID.exec(String(requestId ?? ''))?.[1];
  if (!message || !(await isEnabled($))) return undefined;
  if (!idByMessage.has(message) && !missing.has(message)) {
    await refresh($);
    if (!idByMessage.has(message) && !missing.has(message)) {
      missing.add(message);
      retryLater($, message);
    }
  }
  return idByMessage.get(message);
}

/** Maps each assistant entry with text to the 7-character prefix of its uuid. */
export function mapReplies(text) {
  for (const line of text.split('\n')) {
    if (!line.includes('"text"')) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    const id = entry?.message?.id;
    if (entry?.type === 'assistant' && !entry.isSidechain && !entry.isApiErrorMessage && entry.isMeta !== true && entry.isCompactSummary !== true && entry.message?.model !== '<synthetic>' && typeof id === 'string' && typeof entry.uuid === 'string' && textOf(entry.message?.content) && !idByMessage.has(id)) {
      idByMessage.set(id, entry.uuid.slice(0, 7).toLowerCase());
    }
  }
}

// The resolver's text rule: only text blocks, joined and trimmed, with at least one character left.
function textOf(content) {
  return Array.isArray(content)
    ? content.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n').trim()
    : '';
}

// Another copy of this module (the standalone message-ref plugin next to OMC, or a reload) may have
// tagged the row already: then the tag is in what next(e) drew.
function hasTag(row, id) {
  try { return JSON.stringify(row).includes(`"#${id}"`); } catch { return false; }
}

async function addCommand($, e, next) {
  try {
    if (await isEnabled($)) await $.command.register({ name: 'msg-id', description: 'Insert the #id of the last reply into the prompt' });
  } catch { /* no command API: /msg-id stays out */ }
  return next(e);
}

// A reply that took longer than the retries is in the transcript when its turn ends.
async function turnEnd($, e, next) {
  if (missing.size) await refresh($, true);
  return next(e);
}

async function msgIdCommand($) {
  const rows = await $.session.messages({ last: 50 });
  if ('deny' in rows) return { text: rows.deny, isTextDisplayOnly: true };
  const last = rows.findLast((row) => row.role === 'assistant' && row.text?.trim() && typeof row.uuid === 'string');
  if (!last?.uuid) return { text: 'No earlier reply.', isTextDisplayOnly: true };
  await $.prompt.fill({ text: ` #${last.uuid.slice(0, 7).toLowerCase()} `, mode: 'insert' });
  return {};
}

async function replyTag($, e, next) {
  const row = await next(e);
  if (e.props.isSummary || !e.props.text?.trim()) return row;
  const id = await shortId($, e.requestId);
  if (id === undefined || hasTag(row, id)) return row;
  const { Box, Text } = $.ui.resolve(e);
  return h(Box, { flexDirection: 'column' }, row, h(Text, { dimColor: true }, `#${id}`));
}

async function replyMenu($, e, next) {
  const menu = await next(e);
  const row = e.props.row;
  const id = row?.component === 'AssistantMessage' ? await shortId($, row.requestId) : undefined;
  if (id === undefined) return menu;
  const { Box, Button } = $.ui.resolve(e);
  return h(Box, { flexDirection: 'column' }, menu, h(Button, { key: 'reply', onPress: () => $.prompt.fill({ text: ` #${id} `, mode: 'insert' }) }, `Reply to this (#${id})`));
}

export function register(on) {
  on('session.start', addCommand);
  on('turn.complete', turnEnd);
  on('command.run', { command: 'msg-id' }, msgIdCommand);
  on('ui.render', { component: 'AssistantMessage' }, replyTag);
  on('ui.render', { component: 'ContextMenu' }, replyMenu);
}
