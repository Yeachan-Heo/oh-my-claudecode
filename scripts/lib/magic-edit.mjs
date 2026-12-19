/**
 * The magic_edit tool (OMC_MAGIC_EDIT=1): a helper model applies one described change to one project file. The model
 * answers with a JSON list of replacements; every old_string must occur exactly once in the draft. The file is written
 * only when a whole reply applies, after at most three rounds. A hooks module reaches files and models only through `$`.
 *
 * The prompt wording follows oh-my-pi (MIT): packages/coding-agent/src/edit/magic-apply-system.md and
 * packages/coding-agent/src/edit/magic-apply-feedback.md. The reply is a JSON list here, not tool calls.
 */

export const MAGIC_TOOL = {
  name: 'magic_edit',
  description:
    'Ask a helper model to apply one described change to one project file. The file is written only when every replacement matches once; up to three rounds.',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Project-relative path of the file.' },
      description: { type: 'string', description: 'The change to make.' },
    },
    required: ['path', 'description'],
  },
};

const MAX_ROUNDS = 3;

const SYSTEM = [
  'Apply the requested change to the draft of this one file.',
  'Reply with a JSON list and nothing else: [{"old_string": "...", "new_string": "..."}].',
  'old_string is copied from the draft exactly, including whitespace, and must occur exactly once in it.',
  'new_string is the replacement; "" deletes the text. Write requested new code and leave unrelated code alone.',
  'If you cannot complete the change, reply CANNOT: <reason>. If nothing is left to change, reply DONE.',
].join('\n');

const result = (text, isError = false) => ({ isError, text });

// A project-relative path without parent segments: the host gives the module no way to resolve links.
function isProjectPath(path) {
  return path !== '' && !path.startsWith('/') && !/^[A-Za-z]:/.test(path) && !path.split(/[\\/]/).includes('..');
}

function parseReply(reply) {
  const body = reply.replace(/^```(?:json)?\s*/, '').replace(/\s*```$/, '');
  const list = JSON.parse(body);
  if (!Array.isArray(list)) throw new Error('the reply is not a JSON list');
  for (const item of list) {
    if (typeof item?.old_string !== 'string' || typeof item?.new_string !== 'string') {
      throw new Error('each replacement needs old_string and new_string');
    }
  }
  return list;
}

// The draft with every replacement applied, or the reason the first failing one does not apply.
function applyReplacements(draft, list) {
  let next = draft;
  for (const { old_string, new_string } of list) {
    if (old_string === '') return { error: 'an old_string is empty' };
    const count = next.split(old_string).length - 1;
    if (count !== 1) return { error: `an old_string occurs ${count} times, it must occur once` };
    next = next.replace(old_string, () => new_string);
  }
  return { text: next };
}

function promptFor(path, description, draft, feedback) {
  const lines = [`File: ${path}`, `Change: ${description}`, '', 'Draft:', draft];
  if (feedback) lines.push('', feedback);
  return lines.join('\n');
}

/** Register the tool when OMC_MAGIC_EDIT=1. Returns whether it was registered. */
export async function registerMagicTool($) {
  if ((await $.env.get('OMC_MAGIC_EDIT')) !== '1') return false;
  $.tool.register({ name: MAGIC_TOOL.name, description: MAGIC_TOOL.description, inputSchema: MAGIC_TOOL.inputSchema });
  return true;
}

/** The tool.call handler: without the switch the event passes on; with it, the rounds run. */
export async function magicEditCall($, e, next) {
  if ((await $.env.get('OMC_MAGIC_EDIT')) !== '1') return next(e);
  const input = e?.input ?? {};
  const path = typeof input.path === 'string' ? input.path : '';
  const description = typeof input.description === 'string' ? input.description.trim() : '';
  if (!isProjectPath(path)) return result(`path: ${path} is not a project-relative path`, true);
  if (description === '') return result('description: the change is empty', true);
  let draft;
  try {
    draft = await $.fs.read(path);
  } catch {
    return result(`read: ${path} cannot be read`, true);
  }
  const model = (await $.env.get('OMC_MAGIC_EDIT_MODEL')) || 'haiku';
  let feedback = '';
  for (let round = 1; round <= MAX_ROUNDS; round++) {
    const answer = await $.model.complete({
      model,
      system: SYSTEM,
      prompt: promptFor(path, description, draft, feedback),
      maxTokens: 8000,
      timeoutMs: 30000,
    });
    if (!answer?.isAnswered) return result(`model: ${answer?.reason ?? 'no answer'}`, true);
    const reply = String(answer.text ?? '').trim();
    if (reply.startsWith('CANNOT:')) return result(reply, true);
    if (reply === 'DONE') return result(`${path}: nothing to change`);
    let list;
    try {
      list = parseReply(reply);
    } catch (error) {
      feedback = `Your reply was not usable (${error.message}). Reply with the JSON list only.`;
      continue;
    }
    const applied = applyReplacements(draft, list);
    if (applied.error) {
      feedback = `At least one replacement failed: ${applied.error}. Correct it against the draft above.`;
      continue;
    }
    await $.fs.write(path, applied.text);
    return result(`${path}: changed in ${round} round${round === 1 ? '' : 's'}`);
  }
  return result(`magic_edit: no usable reply in ${MAX_ROUNDS} rounds; ${path} is unchanged`, true);
}
