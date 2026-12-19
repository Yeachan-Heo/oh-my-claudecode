/* global h */
/**
 * Message ref UI: shows each reply's #id (the first 7 characters of its transcript uuid) under it,
 * adds "Reply to this (#id)" to the desktop app's right-click menu on a reply, and adds /msg-id,
 * which puts the last reply's #id in the prompt box. scripts/message-ref.mjs resolves the #id when
 * the prompt is sent.
 *
 * A reply row's requestId is the API message id plus a block suffix ("msg_011Ci...-t0"), not the
 * transcript uuid. Each transcript entry carries both (message.id and uuid), so the module reads the
 * end of the transcript to map one to the other. A reply still streaming is not in the transcript
 * yet: the lookup runs again after RETRY_MS and redraws once it finds the id.
 *
 * Off with the same switches as the hook: DISABLE_OMC=1|true, OMC_SKIP_HOOKS containing
 * message-ref, or "messageRefEnabled": false in <claude config dir>/.omc-config.json.
 */

const ROW_ID = /^(msg_[A-Za-z0-9]+)-t\d+$/;
const RETRY_MS = 2000;
const TAIL_BYTES = 4 * 1024 * 1024; // the most one $.fs.read returns

let idByMessage = new Map();
let lastRead = 0;
let retryPending = false;
let disabled;

async function isDisabled($) {
  if (disabled !== undefined) return disabled;
  disabled = false;
  try {
    const off = String((await $.env.get('DISABLE_OMC')) ?? '').toLowerCase();
    const skip = String((await $.env.get('OMC_SKIP_HOOKS')) ?? '');
    if (off === '1' || off === 'true' || skip.split(',').map((s) => s.trim()).includes('message-ref')) return (disabled = true);
    const dir = (await $.env.get('CLAUDE_CONFIG_DIR')) || `${(await $.env.get('USERPROFILE')) || (await $.env.get('HOME')) || ''}/.claude`;
    const text = await $.fs.read(`${String(dir).replace(/\\/g, '/').replace(/\/+$/, '')}/.omc-config.json`);
    if (typeof text === 'string' && JSON.parse(text)?.messageRefEnabled === false) disabled = true;
  } catch { /* no config: on */ }
  return disabled;
}

/** The #id of the reply drawn in a row, or undefined when the row is no reply or is not mapped yet. */
export async function shortId($, requestId) {
  const message = ROW_ID.exec(String(requestId ?? ''))?.[1];
  if (!message || (await isDisabled($))) return undefined;
  const known = idByMessage.get(message);
  if (known || Date.now() - lastRead < RETRY_MS) return known;
  lastRead = Date.now();
  try {
    const { transcriptPath } = await $.session.info();
    if (!transcriptPath) return undefined;
    const { size } = await $.fs.stat(transcriptPath);
    const offset = Math.max(0, size - TAIL_BYTES);
    const text = await $.fs.read(transcriptPath, { offset, length: size - offset });
    if (typeof text === 'string') mapReplies(text);
  } catch {
    return undefined;
  }
  if (!idByMessage.has(message) && !retryPending) {
    retryPending = true;
    $.clock.after(RETRY_MS + 500, async () => {
      retryPending = false;
      if (await shortId($, requestId)) $.ui.invalidate('ui.render');
    });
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
    const content = entry?.message?.content;
    const hasText = Array.isArray(content) && content.some((block) => block?.type === 'text');
    if (entry?.type === 'assistant' && typeof id === 'string' && typeof entry.uuid === 'string' && hasText && !idByMessage.has(id)) {
      idByMessage.set(id, entry.uuid.slice(0, 7).toLowerCase());
    }
  }
}

// Another copy of this module (the standalone message-ref plugin next to OMC, or a reload) may have
// tagged the row already: then the tag is in what next(e) drew.
function hasTag(row, id) {
  try { return JSON.stringify(row).includes(`"#${id}"`); } catch { return false; }
}

// OMC's other mod already hooks session.start and a plugin hooks an event once, so /msg-id is
// registered when the first reply is drawn: before that there is no reply to insert.
let commandAdded = false;
async function addCommand($) {
  if (commandAdded) return;
  commandAdded = true;
  try { await $.command.register({ name: 'msg-id', description: 'Insert the #id of the last reply into the prompt' }); } catch { commandAdded = false; }
}

async function msgIdCommand($) {
  const rows = await $.session.messages({ last: 50 });
  if ('deny' in rows) return { text: rows.deny, isTextDisplayOnly: true };
  const last = rows.findLast((row) => row.role === 'assistant' && row.text && row.uuid);
  if (!last?.uuid) return { text: 'No earlier reply.', isTextDisplayOnly: true };
  await $.prompt.fill({ text: `#${last.uuid.slice(0, 7)} `, mode: 'insert' });
  return {};
}

async function replyTag($, e, next) {
  const row = await next(e);
  if (e.props.isSummary || !e.props.text?.trim()) return row;
  const id = await shortId($, e.requestId);
  if (id !== undefined) await addCommand($);
  if (id === undefined || hasTag(row, id)) return row;
  const { Box, Text } = $.ui.resolve(e);
  return h(Box, { flexDirection: 'column' }, row, h(Text, { dimColor: true }, `#${id}`));
}

async function replyMenu($, e, next) {
  const row = e.props.row;
  const id = row?.component === 'AssistantMessage' ? await shortId($, row.requestId) : undefined;
  if (id === undefined) return next(e);
  const { Button } = $.ui.resolve(e);
  return h(Button, { key: 'reply', onPress: () => $.prompt.fill({ text: `#${id} `, mode: 'insert' }) }, `Reply to this (#${id})`);
}

export function register(on) {
  on('command.run', { command: 'msg-id' }, msgIdCommand);
  on('ui.render', { component: 'AssistantMessage' }, replyTag);
  on('ui.render', { component: 'ContextMenu' }, replyMenu);
}
