'use strict';
// Image turns for a main model without image input. The current turn starts at the last user message that has text and no
// tool_result. An image in the current turn goes to a vision model that is an agent (a profile extra model with vision and
// agent true): the whole turn goes there with its image blocks unchanged, tool continuations included. Images before the turn
// become a placeholder text, whatever the route, so the main model never receives image bytes it cannot read.
// The main model reads images when its tier has vision true, or when it is a vision extra model; requests to a model id
// that the profile does not know are treated as text-only.

const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { callModel } = require('./model-call.cjs');
const { bareModelId } = require('./wire.cjs');
const { loadProfile, stateDirOf } = require('./profile.cjs');

const PLACEHOLDER = '[image omitted: handled by the vision model in an earlier turn]';
const TIER_NAMES = ['opus', 'sonnet', 'haiku'];
// Bridge: one description per image, at most DESCRIPTION_LIMIT characters; a failed call is retried once.
// Descriptions are kept in the gateway process (at most DESCRIPTION_CACHE_LIMIT, the least recently used dropped first):
// every tool continuation carries the images of its turn again, so an image is described once while it is kept, and the
// text put in its place stays the same. Concurrent requests for one image share one call.
const DESCRIPTION_LIMIT = 6000;
// Output tokens: 1024 for one image; a document gets 1024 per page it sends.
const IMAGE_MAX_TOKENS = 1024;
const DOCUMENT_MAX_TOKENS_PER_PAGE = 1024;
// The token budget of one PDF request grows with its pages up to this cap: a longer answer is cut short by the model's limit.
const DOCUMENT_MAX_TOKENS = 4096;
const INCOMPLETE_NOTE = '[answer cut short: the vision model output is incomplete]';
const DESCRIPTION_CACHE_LIMIT = 256;
const descriptionCache = new Map();
const BRIDGE_ATTEMPTS = 2;
const DESCRIBE_PROMPT = 'Describe this image in plain text: visible text, numbers, paths and layout. Answer with the description only.';
const QUESTION_PROMPT = 'Answer this question about the image in plain text, with the answer only:';
const MAX_TIMEOUT_MS = 2 ** 31 - 1;
const SETTINGS_FILE = join('route', 'vision-settings.json');
// PDF pages: one request sends at most PDF_PAGE_LIMIT pages, the most the Read tool shows at once.
const PDF_PAGE_LIMIT = 20;
const PAGE_ITEM = /^(\d+)(?:-(\d+))?$/;

// A request the gateway cannot serve as asked; status and message go to the client, the message holds no key or body text.
// providerStatus: the status the provider answered on the last failed bridge call (null when none), so the gateway can apply its
// account pool rules to the refusal.
class VisionError extends Error {
  constructor(status, message, providerStatus = null) {
    super(message);
    this.name = 'VisionError';
    this.status = status;
    this.providerStatus = providerStatus;
  }
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const validMs = (value) => Number.isSafeInteger(value) && value >= 1 && value <= MAX_TIMEOUT_MS;

// Milliseconds of a timeout text: a whole number, with s (seconds, also without a suffix) or ms. null when it is not one.
function parseTimeoutMs(text) {
  const match = /^(\d+)(ms|s)?$/.exec(String(text ?? '').trim());
  if (!match) return null;
  const amount = Number(match[1]);
  const ms = match[2] === 'ms' ? amount : amount * 1000;
  return validMs(ms) ? ms : null;
}

// The vision settings written by `provider-proxy.mjs vision` (<stateDir>/route/vision-settings.json): {timeoutMs, models}.
// Only valid values are kept, so a write back never copies a broken entry. A broken or missing file reads as no settings.
function readVisionSettings(stateDir) {
  try {
    const parsed = JSON.parse(readFileSync(join(stateDir, SETTINGS_FILE), 'utf8'));
    if (!isObject(parsed)) return {};
    const out = {};
    if (validMs(parsed.timeoutMs)) out.timeoutMs = parsed.timeoutMs;
    const models = isObject(parsed.models) ? Object.entries(parsed.models).filter(([, ms]) => validMs(ms)) : [];
    if (models.length > 0) out.models = Object.fromEntries(models);
    return out;
  } catch {
    return {};
  }
}

// Timeout of the bridge call to one extra model, read at each call: the model's own value, then the global value of the
// settings file, then the fallback (start flag, profile, default).
function visionTimeoutFor(stateDir, ref, fallback) {
  const saved = readVisionSettings(stateDir);
  const own = isObject(saved.models) ? saved.models[ref] : undefined;
  if (validMs(own)) return own;
  return validMs(saved.timeoutMs) ? saved.timeoutMs : fallback;
}

// Index of the first message of the current turn: the last user message with text and without a tool_result.
// When no message has text, the last user message with an image starts the turn, so an image-only conversation is still current.
function turnStart(messages) {
  let imageOnly = null;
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
    if (imageOnly === null && content.some((block) => isObject(block) && block.type === 'image')) imageOnly = index;
  }
  return imageOnly ?? messages.length;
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
  const wanted = bareModelId(model);
  const named = (entry) => isObject(entry) && typeof entry.id === 'string' && bareModelId(entry.id) === wanted;
  const tier = TIER_NAMES.find((name) => named(profile.models[name]));
  if (tier !== undefined) return profile.models[tier].vision === true;
  return Object.values(profile.extraModels).some((entry) => named(entry) && entry.vision === true);
}

// Key of a cached description: the vision model and the image source (media type and data or url). The cache_control mark is
// left out, so the same picture with or without the mark is one image.
function descriptionKey(ref, image) {
  return createHash('sha256').update(ref).update('\n').update(JSON.stringify(image.source ?? null)).digest('hex');
}

// Stores an entry (a description, or the call that makes it) as the most recently used one; the least recently used goes when full.
function remember(key, entry) {
  descriptionCache.delete(key);
  if (descriptionCache.size >= DESCRIPTION_CACHE_LIMIT) descriptionCache.delete(descriptionCache.keys().next().value);
  descriptionCache.set(key, entry);
  return entry;
}

// The text of an answer, at most DESCRIPTION_LIMIT characters; a cut text, or one stopped at the output limit, says so.
function completeText(text, stoppedAtLimit) {
  if (!stoppedAtLimit && text.length <= DESCRIPTION_LIMIT) return text;
  return `${text.slice(0, DESCRIPTION_LIMIT)}\n${INCOMPLETE_NOTE}`;
}

// Text of one image or document from the vision model. Throws VisionError 502 when every attempt fails; only the status of
// the failed call is named, never its text. `question` replaces the description prompt with a question about the block.
async function askVision(profile, ref, image, { env, timeoutMs, apiKey, question, maxTokens = IMAGE_MAX_TOKENS }) {
  const prompt = question === undefined ? DESCRIBE_PROMPT : `${QUESTION_PROMPT} ${question}`;
  const request = { max_tokens: maxTokens, messages: [{ role: 'user', content: [image, { type: 'text', text: prompt }] }] };
  let status = null;
  for (let attempt = 0; attempt < BRIDGE_ATTEMPTS; attempt++) {
    try {
      const answer = await callModel(profile, ref, request, { env, timeoutMs, apiKey });
      const text = Array.isArray(answer.content)
        ? answer.content.filter((block) => isObject(block) && block.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n').trim()
        : '';
      if (text !== '') return completeText(text, answer.stop_reason === 'max_tokens');
    } catch (error) {
      // retried below; the error text can hold the request, so only the status is kept
      status = error.status ?? status;
    }
  }
  throw new VisionError(502, status === null ? 'vision bridge failed' : `vision bridge failed (provider answered ${status})`, status);
}

// Text of one image for the bridge, from the cache when the image was described before (or is being described: concurrent
// requests share one call). The shared call is tied to no request: a client that goes away stops waiting (waitFor), and the call goes on for the
// others. A failed call is dropped from the cache, so the next request tries again.
function describe(profile, ref, image, { env, timeoutMs, apiKey, signal }) {
  const key = descriptionKey(ref, image);
  let pending = descriptionCache.get(key);
  if (pending === undefined) {
    pending = askVision(profile, ref, image, { env, timeoutMs, apiKey }).catch((error) => {
      if (descriptionCache.get(key) === pending) descriptionCache.delete(key);
      throw error;
    });
  }
  remember(key, pending);
  return waitFor(pending, signal);
}

// The answer of a shared call for one request. The request's own signal ends its wait with the abort reason and leaves the call running.
function waitFor(pending, signal) {
  if (!signal) return pending;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('request aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) onAbort();
    pending.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

// The vision model a caller without the gateway uses: `model` (OMC_VISION_MODEL, the name of an extra model with vision true), or else
// the first extra model with vision true, as the bridge of prepareTurn does. Throws VisionError 400 when there is none.
function visionRef(profile, model) {
  const visionModels = Object.keys(profile.extraModels).filter((name) => profile.extraModels[name].vision === true);
  if (typeof model === 'string' && model.trim() !== '') {
    const name = model.trim();
    if (!visionModels.includes(name)) throw new VisionError(400, 'OMC_VISION_MODEL names no vision model of the profile');
    return name;
  }
  if (visionModels.length === 0) throw new VisionError(400, 'the profile has no vision model');
  return visionModels[0];
}

// Text of one image or PDF document block from the profile's vision model, with no gateway: the vision tool and the Read hook call it.
// The timeout is the one of the bridge (visionTimeoutFor), with the profile's vision.timeoutMs as the fallback. Throws VisionError or
// the profile error.
async function describeWithProfile(block, { env = process.env, model, question, maxTokens } = {}) {
  const { profile } = loadProfile(env);
  const ref = visionRef(profile, model);
  // The wire of a PDF document is the Anthropic Messages wire: the other wire protocols take no document block, so the call is refused here.
  if (block.type === 'document' && profile.extraModels[ref].wireApi !== 'anthropic') {
    throw new VisionError(501, 'the vision model speaks a wire protocol that takes no PDF documents: set OMC_VISION_MODEL to a vision model with wireApi anthropic');
  }
  const timeoutMs = visionTimeoutFor(stateDirOf(profile, env), ref, profile.vision.timeoutMs);
  return askVision(profile, ref, block, { env, timeoutMs, question, maxTokens });
}

// The body to send for an image request, or null when it goes as it came (no images, or a model that reads images).
// { body, virtualModel }: virtualModel is the model the client asked for, which the answer must name again; null when none.
// With a vision model that is an agent, the whole current turn goes there. Otherwise every image of the current turn is
// described by the first vision model (the bridge) and the main model gets the text "[image N: ...]" in its place.
// Throws VisionError when the current turn has an image and no vision model is configured, or the bridge fails.
// apiKey: the key the gateway uses for this session (null when keyless), so the bridge call uses the same account as the turn.
// Without it the bridge reads the key of the profile's first account. signal: the client's abort; a turn cut short gives null.
async function prepareTurn(body, profile, { env = process.env, stateDir, fallbackTimeoutMs, apiKey, signal }) {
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
  const agent = Object.entries(profile.extraModels).find(([, entry]) => entry.vision === true && entry.agent === true);
  if (agent) {
    const next = { ...parsed, model: agent[1].id, messages: rewriteImages(messages, start, (block) => block) };
    return { body: Buffer.from(JSON.stringify(next)), virtualModel: requested };
  }
  const bridge = Object.entries(profile.extraModels).find(([, entry]) => entry.vision === true);
  if (!bridge) throw new VisionError(400, 'the request has an image and the profile has no vision model');
  const [ref] = bridge;
  const timeoutMs = visionTimeoutFor(stateDir, ref, fallbackTimeoutMs);
  const descriptions = [];
  for (const image of imagesFrom(messages, start)) {
    try {
      descriptions.push(await describe(profile, ref, image, { env, timeoutMs, apiKey, signal }));
    } catch (error) {
      if (signal?.aborted) return null;
      throw error;
    }
  }
  let ordinal = 0;
  const next = {
    ...parsed,
    messages: rewriteImages(messages, start, (block) => {
      ordinal++;
      // The cache mark of the image block moves to its text, so the cache point of the request stays where the client put it.
      const text = { type: 'text', text: `[image ${ordinal}: ${descriptions[ordinal - 1]}]` };
      return block.cache_control ? { ...text, cache_control: block.cache_control } : text;
    }),
  };
  return { body: Buffer.from(JSON.stringify(next)), virtualModel: null };
}

// The pdf-lib module, an optional dependency. Without it a PDF is refused, so no page of it is sent.
function loadPdfLib() {
  try {
    require.resolve('pdf-lib');
  } catch {
    throw new VisionError(501, 'pdf-lib is not installed: PDF pages cannot be selected');
  }
  return require('pdf-lib');
}

// The page numbers of a pages text such as "1-3,5": 1-based, in the order written, at most PDF_PAGE_LIMIT in all.
function pageNumbers(text) {
  const malformed = new VisionError(400, `pages must be numbers like "1-3,5": ${text}`);
  const numbers = [];
  for (const item of String(text).split(',')) {
    const match = PAGE_ITEM.exec(item.trim());
    if (!match) throw malformed;
    const first = Number(match[1]);
    const last = match[2] === undefined ? first : Number(match[2]);
    if (first < 1 || last < first) throw malformed;
    for (let page = first; page <= last; page++) {
      numbers.push(page);
      if (numbers.length > PDF_PAGE_LIMIT) throw new VisionError(400, `pages: at most ${PDF_PAGE_LIMIT} pages in one request`);
    }
  }
  return numbers;
}

// The pages of a PDF named by pagesText, copied into a new PDF with pdf-lib. Without pagesText every page is taken, up to the limit.
// Throws VisionError for a bad pages text, a page past the last page, or more than PDF_PAGE_LIMIT pages; the source is never sent.
async function selectPages(bytes, pagesText) {
  const pdfLib = loadPdfLib();
  const source = await pdfLib.PDFDocument.load(bytes);
  const count = source.getPageCount();
  const numbers = pagesText === undefined ? Array.from({ length: count }, (_, index) => index + 1) : pageNumbers(pagesText);
  if (numbers.length === 0) throw new VisionError(400, 'the PDF has no pages');
  if (numbers.length > PDF_PAGE_LIMIT) throw new VisionError(400, `pages: at most ${PDF_PAGE_LIMIT} pages in one request`);
  for (const page of numbers) {
    if (page > count) throw new VisionError(400, `PDF has ${count} pages: page ${page} is out of range`);
  }
  const out = await pdfLib.PDFDocument.create();
  const copied = await out.copyPages(source, numbers.map((page) => page - 1));
  for (const page of copied) out.addPage(page);
  return { bytes: Buffer.from(await out.save()), count: numbers.length };
}

async function selectPdfPages(bytes, pagesText) {
  return (await selectPages(bytes, pagesText)).bytes;
}

// Text of the pages of a PDF from the profile's vision model: the selected pages go as one document block.
async function describePdfPages(bytes, pagesText, options) {
  const { bytes: pages, count } = await selectPages(bytes, pagesText);
  const block = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pages.toString('base64') } };
  return describeWithProfile(block, { ...options, maxTokens: Math.min(DOCUMENT_MAX_TOKENS_PER_PAGE * count, DOCUMENT_MAX_TOKENS) });
}

module.exports = {
  PLACEHOLDER, VisionError, prepareTurn, turnStart, imagesFrom, rewriteImages, mainHasVision, parseTimeoutMs, readVisionSettings, visionTimeoutFor, SETTINGS_FILE,
  describeWithProfile, selectPdfPages, describePdfPages,
};
