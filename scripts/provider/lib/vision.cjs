'use strict';
// Image turns for a main model without image input. The current turn starts at the last user message that has text and no
// tool_result. An image in the current turn goes to a vision model that is an agent (a profile extra model with vision and
// agent true): the whole turn goes there with its image blocks unchanged, tool continuations included. Images before the turn
// become a placeholder text, whatever the route, so the main model never receives image bytes it cannot read.
// The main model reads images when its tier has vision true, or when it is a vision extra model; requests to a model id
// that the profile does not know are treated as text-only.

const PLACEHOLDER = '[image omitted: handled by the vision model in an earlier turn]';
const TIER_NAMES = ['opus', 'sonnet', 'haiku'];

// A request the gateway cannot serve as asked; status and message go to the client, the message holds no key or body text.
class VisionError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'VisionError';
    this.status = status;
  }
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// Index of the first message of the current turn: the last user message with text and without a tool_result.
function turnStart(messages) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (!isObject(message) || message.role !== 'user') continue;
    const { content } = message;
    if (typeof content === 'string') {
      if (content.trim() !== '') return index;
      continue;
    }
    if (!Array.isArray(content) || content.some((block) => isObject(block) && block.type === 'tool_result')) continue;
    if (content.some((block) => isObject(block) && block.type === 'text' && typeof block.text === 'string' && block.text.trim() !== '')) {
      return index;
    }
  }
  return messages.length;
}

// Image blocks of a content array in order: top level, and inside the content of tool_result blocks.
function collectImages(content, out) {
  if (!Array.isArray(content)) return out;
  for (const block of content) {
    if (!isObject(block)) continue;
    if (block.type === 'image') out.push(block);
    else if (block.type === 'tool_result') collectImages(block.content, out);
  }
  return out;
}

// Image blocks of the messages from index `from` on, in the order rewriteImages visits them.
function imagesFrom(messages, from) {
  return messages.slice(from).reduce((out, message) => (isObject(message) ? collectImages(message.content, out) : out), []);
}

// Copy of the content with every image block replaced by replace(block); replace is called in visiting order.
function mapImages(content, replace) {
  if (!Array.isArray(content)) return content;
  return content.map((block) => {
    if (!isObject(block)) return block;
    if (block.type === 'image') return replace(block);
    if (block.type === 'tool_result' && Array.isArray(block.content)) return { ...block, content: mapImages(block.content, replace) };
    return block;
  });
}

// Copy of the messages: an image in the current turn (from `start`) is replace(block); an earlier one is the placeholder.
function rewriteImages(messages, start, replace) {
  return messages.map((message, index) => {
    if (!isObject(message) || !Array.isArray(message.content)) return message;
    const content = mapImages(message.content, (block) => (index >= start ? replace(block) : { type: 'text', text: PLACEHOLDER }));
    return { ...message, content };
  });
}

// Whether the model the client asked for reads images: a tier with vision true, or a vision extra model.
function mainHasVision(profile, model) {
  if (typeof model !== 'string') return false;
  const tier = TIER_NAMES.find((name) => isObject(profile.models[name]) && profile.models[name].id === model);
  if (tier !== undefined) return profile.models[tier].vision === true;
  return Object.values(profile.extraModels).some((entry) => entry.id === model && entry.vision === true);
}

// The body to send for an image request, or null when it goes as it came (no images, or a model that reads images).
// { body, virtualModel }: virtualModel is the model the client asked for, which the answer must name again; null when none.
// Throws VisionError when the current turn has an image and no route takes it.
async function prepareTurn(body, profile) {
  let parsed;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }
  if (!isObject(parsed) || !Array.isArray(parsed.messages)) return null;
  const { messages } = parsed;
  if (imagesFrom(messages, 0).length === 0) return null;
  if (mainHasVision(profile, parsed.model)) return null;

  const start = turnStart(messages);
  const requested = typeof parsed.model === 'string' ? parsed.model : null;
  if (imagesFrom(messages, start).length === 0) {
    const next = { ...parsed, messages: rewriteImages(messages, start, (block) => block) };
    return { body: Buffer.from(JSON.stringify(next)), virtualModel: null };
  }
  const agent = Object.values(profile.extraModels).find((entry) => entry.vision === true && entry.agent === true);
  if (!agent) throw new VisionError(400, 'the request has an image and the profile has no vision model that is an agent');
  const next = { ...parsed, model: agent.id, messages: rewriteImages(messages, start, (block) => block) };
  return { body: Buffer.from(JSON.stringify(next)), virtualModel: requested };
}

module.exports = { PLACEHOLDER, VisionError, prepareTurn, turnStart, imagesFrom, rewriteImages, mainHasVision };
