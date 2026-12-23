'use strict';
// Wire translation for a profile model whose wireApi is "chat-completions" or "responses".
// The Anthropic Messages request that Claude Code sends becomes the provider's request, and the
// provider's answer (JSON or event stream) becomes an Anthropic message. Pure functions and two
// stream translators: no I/O, no key, no timers. The caller owns pings, backpressure and sockets.
// Field names follow the public OpenAI Chat Completions and Responses formats.

const { createHash, randomBytes } = require('node:crypto');
const textShim = require('./tool-shim.cjs');

const WIRE_APIS = Object.freeze(['anthropic', 'chat-completions', 'responses']);
const TIERS = Object.freeze(['opus', 'sonnet', 'haiku']);
const PATHS = Object.freeze({ 'chat-completions': '/chat/completions', responses: '/responses' });
const CHAT_STOP = Object.freeze({ stop: 'end_turn', length: 'max_tokens', tool_calls: 'tool_use', function_call: 'tool_use' });
const ERROR_TYPES = Object.freeze({
  400: 'invalid_request_error', 401: 'authentication_error', 403: 'permission_error', 404: 'not_found_error',
  413: 'request_too_large', 429: 'rate_limit_error',
});
const OVERFLOW = /context_length_exceeded|maximum context length/i;
const PROMPT_TOO_LONG = 'capability_rejected: prompt_too_long.';
// Content blocks the translation carries, and the ones it drops on purpose. Any other block becomes a text notice (noticeBlock).
const TRANSLATED_BLOCKS = new Set(['text', 'image', 'tool_use', 'tool_result']);
const DROPPED_BLOCKS = new Set(['thinking', 'redacted_thinking']);
const TOOL_ID_LIMIT = 10000;
// One server-sent ping frame; the caller sends it after a second without output.
const PING_FRAME = 'event: ping\ndata: {"type":"ping"}\n\n';

// A translation that fails. status is the HTTP status for the client; the message names the problem and never holds a key.
class WireError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'WireError';
    this.status = status;
  }
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const count = (value) => (Number.isFinite(value) ? value : 0);
const isOverflow = (code, message) => OVERFLOW.test(code) || OVERFLOW.test(message);
// Claude Code's context-window suffix ("[1m]", "[200k]") is not part of a provider's model id: it is dropped before a
// comparison and before the provider sees the id.
const bareModelId = (id) => (typeof id === 'string' ? id.replace(/\[\d+[mk]\]$/i, '') : id);

// The profile model entry whose id is the requested model (opus, sonnet, haiku order); null when no tier matches.
function tierEntry(models, modelId) {
  if (!isObject(models) || typeof modelId !== 'string') return null;
  for (const tier of TIERS) {
    const entry = models[tier];
    if (isObject(entry) && typeof entry.id === 'string' && bareModelId(entry.id) === bareModelId(modelId)) return entry;
  }
  return null;
}

// wireApi of the tier whose id is the requested model; anthropic when no tier matches.
function wireApiFor(models, modelId) {
  return tierEntry(models, modelId)?.wireApi ?? 'anthropic';
}

// True when the tier of the requested model runs the tool shim (models.<tier>.toolShim, see shimRequest).
function toolShimFor(models, modelId) {
  return tierEntry(models, modelId)?.toolShim === true;
}

// True when at least one tier of the profile needs translation.
function usesTranslation(models) {
  return isObject(models) && TIERS.some((tier) => isObject(models[tier]) && (models[tier].wireApi ?? 'anthropic') !== 'anthropic');
}

// Claude Code expects tool ids shaped toolu_...; each provider call id gets its own toolu_ id and the table maps it back.
// The table is bounded: the oldest entries leave first. A tool_result id that is not in the table goes out unchanged.
class ToolIds {
  constructor(limit = TOOL_ID_LIMIT) {
    this.limit = limit;
    this.providerByClient = new Map();
  }

  // A fresh id on every call: a provider may number its calls from 0 in each answer, so the id cannot derive from the provider id.
  toClient(providerId) {
    if (this.providerByClient.size >= this.limit) this.providerByClient.delete(this.providerByClient.keys().next().value);
    const clientId = `toolu_${randomBytes(12).toString('hex')}`;
    this.providerByClient.set(clientId, providerId);
    return clientId;
  }

  toProvider(clientId) {
    return this.providerByClient.get(clientId) ?? clientId;
  }
}

// Anthropic content as a list of blocks (a plain string is one text block). A block the translation cannot carry stays
// in the history of every later turn, so it becomes a text notice in its place: the turn goes on, and the model sees
// that something was left out.
function blocksOf(content) {
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content.filter(isObject) : [];
  return blocks.map((block) => (TRANSLATED_BLOCKS.has(block.type) || DROPPED_BLOCKS.has(block.type) ? block : noticeBlock(block)));
}

// The text that stands in for a block the translation cannot carry. Brackets and line breaks keep it apart from the text
// around it, because chat messages join their text parts without a separator.
function noticeBlock(block) {
  if (block.type === 'tool_reference') {
    return { type: 'text', text: `\n[tool reference: ${typeof block.tool_name === 'string' ? block.tool_name : 'unknown'}]\n` };
  }
  const type = typeof block.type === 'string' ? block.type : 'unknown';
  return { type: 'text', text: `\n[content block of type ${type} was not passed on because the model cannot read it]\n` };
}

function systemText(system) {
  if (typeof system === 'string') return system;
  if (!Array.isArray(system)) return '';
  return system.filter((b) => isObject(b) && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n\n');
}

function resultText(content) {
  return blocksOf(content).filter((b) => b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
}

function imageUrl(block) {
  const source = isObject(block.source) ? block.source : {};
  if (source.type === 'base64' && typeof source.media_type === 'string' && typeof source.data === 'string') {
    return `data:${source.media_type};base64,${source.data}`;
  }
  if (source.type === 'url' && typeof source.url === 'string') return source.url;
  throw new WireError('image source is neither base64 nor url');
}

// Only custom tools reach the provider. A server tool (web_search, ...) would become a function the provider cannot run.
// The same check runs with and without the tool shim, so a server tool is refused the same way in both.
function checkCustomTool(tool) {
  if (typeof tool.type === 'string' && tool.type !== 'custom') {
    throw new WireError(`tool "${tool.name}" is a server tool (${tool.type}) and cannot be translated`);
  }
}

function toolDefinition(tool) {
  checkCustomTool(tool);
  const definition = {
    name: tool.name,
    parameters: isObject(tool.input_schema) ? tool.input_schema : { type: 'object', properties: {} },
  };
  if (typeof tool.description === 'string') definition.description = tool.description;
  return definition;
}

// tool_choice: auto, any (required), none, or one named tool. `named` builds the named-tool shape of the API.
function toolChoiceOf(choice, named) {
  if (!isObject(choice)) return undefined;
  switch (choice.type) {
    case 'auto': return 'auto';
    case 'any': return 'required';
    case 'none': return 'none';
    case 'tool': return named(choice.name);
    default: return undefined;
  }
}

function toolInput(text) {
  if (text === undefined || text === null || text === '') return {};
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new WireError('upstream tool call arguments are not valid JSON', 502);
  }
  if (!isObject(value)) throw new WireError('upstream tool call arguments are not an object', 502);
  return value;
}

// Arguments of a tool call as an object, or null when they are not a complete JSON object (empty text is not complete).
function completeInput(text) {
  if (typeof text !== 'string' || text === '') return null;
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  return isObject(value) ? value : null;
}

function toolUseBlock(providerId, name, argumentsText, ids) {
  if (typeof providerId !== 'string' || providerId === '') throw new WireError('upstream tool call has no id', 502);
  return { type: 'tool_use', id: ids.toClient(providerId), name: typeof name === 'string' ? name : '', input: toolInput(argumentsText) };
}

// --- requests: Anthropic -> provider -----------------------------------------------------------

// Chat messages. A user turn's tool results become role "tool" messages before the rest of the turn.
function chatMessages(messages, ids) {
  const out = [];
  for (const message of messages) {
    const blocks = blocksOf(message.content);
    if (message.role === 'assistant') {
      const text = blocks.filter((b) => b.type === 'text').map((b) => b.text).join('');
      const calls = blocks.filter((b) => b.type === 'tool_use').map((b) => ({
        id: ids.toProvider(b.id), type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
      }));
      const entry = { role: 'assistant', content: text === '' && calls.length > 0 ? null : text };
      if (calls.length > 0) entry.tool_calls = calls;
      out.push(entry);
      continue;
    }
    const parts = [];
    for (const b of blocks) {
      if (b.type === 'tool_result') {
        out.push({ role: 'tool', tool_call_id: ids.toProvider(b.tool_use_id), content: resultText(b.content) });
        for (const image of blocksOf(b.content).filter((x) => x.type === 'image')) {
          parts.push({ type: 'image_url', image_url: { url: imageUrl(image) } });
        }
      } else if (b.type === 'text' && typeof b.text === 'string') {
        parts.push({ type: 'text', text: b.text });
      } else if (b.type === 'image') {
        parts.push({ type: 'image_url', image_url: { url: imageUrl(b) } });
      }
    }
    if (parts.length === 0) continue;
    const hasImage = parts.some((p) => p.type === 'image_url');
    out.push({ role: 'user', content: hasImage ? parts : parts.map((p) => p.text).join('\n\n') });
  }
  return out;
}

function toChatRequest(body, ids) {
  const messages = chatMessages(body.messages ?? [], ids);
  const system = systemText(body.system);
  if (system !== '') messages.unshift({ role: 'system', content: system });
  const out = { model: bareModelId(body.model), messages, stream: body.stream === true };
  if (body.max_tokens !== undefined) out.max_tokens = body.max_tokens;
  for (const key of ['temperature', 'top_p']) if (body[key] !== undefined) out[key] = body[key];
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length > 0) out.stop = body.stop_sequences;
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    out.tools = body.tools.filter(isObject).map((tool) => ({ type: 'function', function: toolDefinition(tool) }));
    const choice = toolChoiceOf(body.tool_choice, (name) => ({ type: 'function', function: { name } }));
    if (choice !== undefined) out.tool_choice = choice;
  }
  if (out.stream) out.stream_options = { include_usage: true };
  return out;
}

// Responses input items. Tool results are function_call_output items in their place in the turn.
function toResponsesRequest(body, ids) {
  const input = [];
  for (const message of body.messages ?? []) {
    const blocks = blocksOf(message.content);
    if (message.role === 'assistant') {
      for (const b of blocks) {
        if (b.type === 'text') input.push({ role: 'assistant', content: b.text });
        else if (b.type === 'tool_use') input.push({ type: 'function_call', call_id: ids.toProvider(b.id), name: b.name, arguments: JSON.stringify(b.input ?? {}) });
      }
      continue;
    }
    const parts = [];
    for (const b of blocks) {
      if (b.type === 'tool_result') {
        if (parts.length > 0) input.push({ role: 'user', content: parts.splice(0) });
        input.push({ type: 'function_call_output', call_id: ids.toProvider(b.tool_use_id), output: resultText(b.content) });
        // Images of a tool result go to the user message after it, as the chat-completions translation does.
        for (const image of blocksOf(b.content).filter((x) => x.type === 'image')) {
          parts.push({ type: 'input_image', image_url: imageUrl(image) });
        }
      } else if (b.type === 'text' && typeof b.text === 'string') {
        parts.push({ type: 'input_text', text: b.text });
      } else if (b.type === 'image') {
        parts.push({ type: 'input_image', image_url: imageUrl(b) });
      }
    }
    if (parts.length > 0) input.push({ role: 'user', content: parts });
  }
  // The history of each turn travels in full, so nothing is kept on the provider side.
  const out = { model: bareModelId(body.model), input, stream: body.stream === true, store: false };
  const instructions = systemText(body.system);
  if (instructions !== '') out.instructions = instructions;
  if (body.max_tokens !== undefined) out.max_output_tokens = body.max_tokens;
  if (isObject(body.output_config) && typeof body.output_config.effort === 'string') out.reasoning = { effort: body.output_config.effort };
  for (const key of ['temperature', 'top_p']) if (body[key] !== undefined) out[key] = body[key];
  if (Array.isArray(body.tools) && body.tools.length > 0) {
    // strict: false keeps the schema as Claude Code wrote it; Responses otherwise normalizes it into strict mode.
    out.tools = body.tools.filter(isObject).map((tool) => ({ type: 'function', ...toolDefinition(tool), strict: false }));
    const choice = toolChoiceOf(body.tool_choice, (name) => ({ type: 'function', name }));
    if (choice !== undefined) out.tool_choice = choice;
  }
  return out;
}

// --- tool shim: a model without native tool calling ------------------------------------------------
// The provider gets no tools field. The tool definitions go into the system prompt, the calls and results of the
// turn go in as text, and a call the answer writes as <tool_call>{json}</tool_call> becomes a tool_use block.

// Turn history without tools: a call becomes its <tool_call> text and a result its <tool_result> text.
function shimMessages(messages) {
  return messages.map((message) => {
    const content = blocksOf(message.content).flatMap((b) => {
      if (b.type === 'tool_use') return [{ type: 'text', text: textShim.callText(b.name, b.input ?? {}) }];
      if (b.type === 'tool_result') {
        const text = { type: 'text', text: `<tool_result tool_use_id="${b.tool_use_id}">\n${resultText(b.content)}\n</tool_result>` };
        return [text, ...blocksOf(b.content).filter((x) => x.type === 'image')];
      }
      return [b];
    });
    return { ...message, content };
  });
}

// The tools the model may call: none without a tools list, and none when tool_choice is none.
function callableTools(body) {
  if (!Array.isArray(body.tools) || (isObject(body.tool_choice) && body.tool_choice.type === 'none')) return [];
  return body.tools.filter(isObject);
}

// True when the request lets the model call a tool; only then is the answer read for calls.
const offersCalls = (body) => callableTools(body).length > 0;

// The request body for a model that runs the tool shim: no tools, and the tool prompt in the system text.
function shimRequest(body) {
  if (Array.isArray(body.tools)) body.tools.filter(isObject).forEach(checkCustomTool);
  const tools = callableTools(body);
  const parts = [systemText(body.system), tools.length > 0 ? textShim.toolShimPrompt(tools, body.tool_choice) : ''].filter((part) => part !== '');
  return { ...body, system: parts.join('\n\n'), messages: shimMessages(body.messages ?? []), tools: undefined, tool_choice: undefined };
}

function shimToolUse(call, ids) {
  return { type: 'tool_use', id: ids.toClient(`shim-${randomBytes(12).toString('hex')}`), name: call.name, input: call.input };
}

// The provider request for an Anthropic request body: { path, body } with path relative to the provider base URL.
// Fields without a provider equivalent (thinking, cache_control, metadata) are not copied. output_config.effort becomes
// reasoning.effort on Responses only: the profile has no switch that says a chat-completions provider accepts reasoning_effort.
// options.toolShim: the model runs the tool shim (see shimRequest).
function prepareRequest(wireApi, body, ids, { toolShim = false } = {}) {
  const sent = toolShim ? shimRequest(body) : body;
  if (wireApi === 'responses') return { path: PATHS.responses, body: toResponsesRequest(sent, ids) };
  if (wireApi === 'chat-completions') return { path: PATHS['chat-completions'], body: toChatRequest(sent, ids) };
  throw new WireError(`wireApi "${wireApi}" needs no translation`);
}

// --- answers: provider -> Anthropic (non-stream) -------------------------------------------------

function messageEnvelope({ id, model, content, stopReason, inputTokens, outputTokens }) {
  return {
    id: `msg_${createHash('sha256').update(String(id ?? '')).digest('hex').slice(0, 24)}`,
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: { input_tokens: inputTokens, output_tokens: outputTokens },
  };
}

function chatToAnthropic(json, model, ids) {
  const choice = Array.isArray(json.choices) ? json.choices[0] : undefined;
  if (!isObject(choice) || !isObject(choice.message)) throw new WireError('upstream answer has no message', 502);
  const content = [];
  if (typeof choice.message.content === 'string' && choice.message.content !== '') content.push({ type: 'text', text: choice.message.content });
  // An answer cut at the output limit may stop inside a call's arguments; such a call is left out, so the client never runs it.
  const cut = choice.finish_reason === 'length';
  for (const call of Array.isArray(choice.message.tool_calls) ? choice.message.tool_calls : []) {
    if (cut && completeInput(call.function?.arguments) === null) continue;
    content.push(toolUseBlock(call.id, call.function?.name, call.function?.arguments, ids));
  }
  const usage = isObject(json.usage) ? json.usage : {};
  return messageEnvelope({
    id: json.id,
    model,
    content,
    stopReason: CHAT_STOP[choice.finish_reason] ?? 'end_turn',
    inputTokens: count(usage.prompt_tokens),
    outputTokens: count(usage.completion_tokens),
  });
}

// Arguments cut at the output limit are incomplete, so the answer is max_tokens even when a call was started.
function responsesStopReason(toolUsed, incompleteReason) {
  if (incompleteReason === 'max_output_tokens') return 'max_tokens';
  return toolUsed ? 'tool_use' : 'end_turn';
}

function responsesToAnthropic(json, model, ids) {
  const content = [];
  const cut = json.incomplete_details?.reason === 'max_output_tokens';
  for (const item of Array.isArray(json.output) ? json.output : []) {
    if (item.type === 'message') {
      for (const part of Array.isArray(item.content) ? item.content : []) {
        if (part.type === 'output_text' && typeof part.text === 'string' && part.text !== '') content.push({ type: 'text', text: part.text });
      }
    } else if (item.type === 'function_call') {
      // A call cut at the output limit is left out, as in chatToAnthropic.
      if (cut && completeInput(item.arguments) === null) continue;
      content.push(toolUseBlock(item.call_id, item.name, item.arguments, ids));
    }
  }
  const usage = isObject(json.usage) ? json.usage : {};
  return messageEnvelope({
    id: json.id,
    model,
    content,
    stopReason: responsesStopReason(content.some((b) => b.type === 'tool_use'), json.incomplete_details?.reason),
    inputTokens: count(usage.input_tokens),
    outputTokens: count(usage.output_tokens),
  });
}

// An answer that reports its own failure (status failed, or an error object) becomes a WireError of the class the provider
// error has: a context overflow is a 400 with the capability token, anything else a 502 with the provider's message.
function answerFailure(json) {
  if (json.status !== 'failed' && !isObject(json.error)) return null;
  const error = isObject(json.error) ? json.error : { message: 'upstream answer failed' };
  const failure = classifyUpstreamError(502, JSON.stringify({ error }));
  return new WireError(failure.error.message, failure.status);
}

// The calls of a shim answer become tool_use blocks after its text; the stop reason is tool_use when there is a call.
function shimMessage(message, ids) {
  const text = message.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  const parsed = textShim.parseToolShim(text);
  if (parsed.calls.length === 0) return message;
  const content = [
    ...(parsed.text === '' ? [] : [{ type: 'text', text: parsed.text }]),
    ...parsed.calls.map((call) => shimToolUse(call, ids)),
    ...message.content.filter((b) => b.type !== 'text'),
  ];
  return { ...message, content, stop_reason: 'tool_use' };
}

// The Anthropic message for a complete provider answer of the given wire format.
// options.toolShim: the answer text may hold calls of the tool shim (see tool-shim.cjs).
function toAnthropicResponse(wireApi, json, model, ids, { toolShim = false } = {}) {
  if (!isObject(json)) throw new WireError('upstream answer is not a JSON object', 502);
  const failure = answerFailure(json);
  if (failure) throw failure;
  const message = wireApi === 'responses' ? responsesToAnthropic(json, model, ids) : chatToAnthropic(json, model, ids);
  return toolShim ? shimMessage(message, ids) : message;
}

// --- answers: provider stream -> Anthropic events -----------------------------------------------

// Splits server-sent event text into the data payloads of complete events.
class SseParser {
  constructor() {
    this.pending = '';
    this.data = [];
  }

  push(text) {
    this.pending += text;
    const out = [];
    let at = this.pending.indexOf('\n');
    while (at !== -1) {
      const line = this.pending.slice(0, at).replace(/\r$/, '');
      this.pending = this.pending.slice(at + 1);
      if (line === '') out.push(...this.flush());
      else if (line.startsWith('data:')) this.data.push(line.slice(5).replace(/^ /, ''));
      at = this.pending.indexOf('\n');
    }
    return out;
  }

  // The payload of an event that ended without a blank line, as a list of zero or one item.
  flush() {
    if (this.data.length === 0) return [];
    const text = this.data.join('\n');
    this.data = [];
    return [text];
  }
}

function messageOf(error) {
  if (typeof error === 'string' && error !== '') return error;
  if (isObject(error) && typeof error.message === 'string' && error.message !== '') return error.message;
  return 'upstream error';
}

// Anthropic event writer shared by both stream translators. Blocks stay open until their stop: text
// closes when a tool starts; tool blocks close at the end of the answer.
// shim: null, or { ids } when the model runs the tool shim. A shim answer is held back as text until it is complete,
// then sent as its text without the calls and one tool_use block per call (see tool-shim.cjs).
class AnthropicEvents {
  constructor(model, redact, shim = null) {
    this.model = model;
    this.redact = redact;
    this.frames = [];
    this.nextIndex = 0;
    this.textBlock = null;
    this.toolBlocks = new Map();
    this.queue = [];
    this.inputTokens = 0;
    this.outputTokens = 0;
    this.finished = false;
    this.messageId = `msg_${randomBytes(12).toString('hex')}`;
    this.shimIds = shim === null ? null : shim.ids;
    this.shimText = shim === null ? null : '';
  }

  emit(type, data) {
    this.frames.push(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  }

  take() {
    const text = this.frames.join('');
    this.frames = [];
    return text;
  }

  start() {
    this.emit('message_start', {
      message: {
        id: this.messageId, type: 'message', role: 'assistant', model: this.model, content: [],
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 },
      },
    });
    return this.take();
  }

  // Blocks reach the client one at a time. A block opened while another is still open waits in the queue, with its
  // events, until every block before it has stopped, so the client never sees two open blocks.
  openBlock(content) {
    const block = { content, index: null, events: [], closed: false };
    this.queue.push(block);
    this.advance();
    return block;
  }

  // Sends the events of the block at the front of the queue and moves on once that block has stopped.
  advance() {
    while (this.queue.length > 0) {
      const block = this.queue[0];
      if (block.index === null) {
        block.index = this.nextIndex++;
        this.emit('content_block_start', { index: block.index, content_block: block.content });
      }
      for (const [type, data] of block.events) this.emit(type, { index: block.index, ...data });
      block.events = [];
      if (!block.closed) return;
      this.emit('content_block_stop', { index: block.index });
      this.queue.shift();
    }
  }

  blockEvent(block, type, data) {
    block.events.push([type, data]);
    this.advance();
  }

  closeBlock(block) {
    block.closed = true;
    this.advance();
  }

  text(delta) {
    if (this.shimText !== null) this.shimText += delta;
    else this.emitText(delta);
  }

  emitText(delta) {
    if (this.textBlock === null) this.textBlock = this.openBlock({ type: 'text', text: '' });
    this.blockEvent(this.textBlock, 'content_block_delta', { delta: { type: 'text_delta', text: delta } });
  }

  stopText() {
    if (this.textBlock === null) return;
    this.closeBlock(this.textBlock);
    this.textBlock = null;
  }

  hasTool(key) {
    return this.toolBlocks.has(key);
  }

  tool(key, id, name) {
    if (this.toolBlocks.has(key)) return;
    this.stopText();
    this.toolBlocks.set(key, this.openBlock({ type: 'tool_use', id, name, input: {} }));
  }

  // Sends the held shim answer and returns the stop reason of the answer.
  emitShimAnswer(stopReason) {
    const parsed = textShim.parseToolShim(this.shimText);
    this.shimText = null;
    if (parsed.text !== '') this.emitText(parsed.text);
    for (const call of parsed.calls) {
      this.stopText();
      const block = this.openBlock({ type: 'tool_use', id: this.shimIds.toClient(`shim-${randomBytes(12).toString('hex')}`), name: call.name, input: {} });
      this.blockEvent(block, 'content_block_delta', { delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.input) } });
      this.closeBlock(block);
    }
    return parsed.calls.length > 0 ? 'tool_use' : stopReason;
  }

  toolArgs(key, partial) {
    const block = this.toolBlocks.get(key);
    if (block === undefined || typeof partial !== 'string' || partial === '') return;
    this.blockEvent(block, 'content_block_delta', { delta: { type: 'input_json_delta', partial_json: partial } });
  }

  closeAll() {
    for (const block of this.queue) block.closed = true;
    this.textBlock = null;
    this.advance();
  }

  finish(stopReason) {
    if (this.finished) return;
    const reason = this.shimText !== null ? this.emitShimAnswer(stopReason) : stopReason;
    this.closeAll();
    this.emit('message_delta', {
      delta: { stop_reason: reason, stop_sequence: null },
      usage: { input_tokens: this.inputTokens, output_tokens: this.outputTokens },
    });
    this.emit('message_stop', {});
    this.finished = true;
  }

  // A failure the provider reported inside the stream. A context overflow keeps the capability token, as the HTTP answer does.
  failUpstream(error) {
    const detail = isObject(error) ? error : {};
    const failure = classifyUpstreamError(502, JSON.stringify({ error: { code: detail.code, type: detail.type, message: messageOf(error) } }));
    this.abort(failure.error.message, failure.error.type);
  }

  // Emits the error event that ends the answer. The frames wait for take(), which push and end return.
  abort(message, type = 'api_error') {
    if (this.finished) return;
    this.closeAll();
    this.emit('error', { error: { type, message: this.redact(message) } });
    this.finished = true;
  }

  // Ends the answer with an error event. Returns the frames to send; once the answer has ended, nothing new is added.
  fail(message, type = 'api_error') {
    this.abort(message, type);
    return this.take();
  }
}

// Chat Completions chunks: text deltas, tool_calls with index and argument fragments, finish_reason, a usage
// chunk (when include_usage was sent) and the [DONE] line.
class ChatStream extends AnthropicEvents {
  constructor(model, ids, redact, shim) {
    super(model, redact, shim);
    this.ids = ids;
    this.parser = new SseParser();
    this.stopReason = null;
    this.lastToolKey = null;
  }

  push(text) {
    for (const data of this.parser.push(text)) this.chunk(data);
    return this.take();
  }

  end(text = '') {
    for (const data of this.parser.push(text)) this.chunk(data);
    for (const data of this.parser.flush()) this.chunk(data);
    if (!this.finished) {
      if (this.stopReason !== null) this.finish(this.stopReason);
      else this.abort('upstream stream ended before the answer completed');
    }
    return this.take();
  }

  chunk(data) {
    if (this.finished) return;
    if (data === '[DONE]') {
      this.finish(this.stopReason ?? 'end_turn');
      return;
    }
    let json;
    try {
      json = JSON.parse(data);
    } catch {
      this.abort('upstream stream carried invalid JSON');
      return;
    }
    if (isObject(json.error)) {
      this.failUpstream(json.error);
      return;
    }
    if (isObject(json.usage)) {
      this.inputTokens = count(json.usage.prompt_tokens);
      this.outputTokens = count(json.usage.completion_tokens);
    }
    const choice = Array.isArray(json.choices) ? json.choices[0] : undefined;
    if (!isObject(choice)) return;
    const delta = isObject(choice.delta) ? choice.delta : {};
    if (typeof delta.content === 'string' && delta.content !== '') this.text(delta.content);
    for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
      const hasId = typeof call.id === 'string' && call.id !== '';
      // The index names the call. Without an index a new id opens a call, and a fragment without id continues the last one.
      let key;
      if (Number.isInteger(call.index)) key = call.index;
      else if (hasId) key = `id:${call.id}`;
      else key = this.lastToolKey ?? 0;
      this.lastToolKey = key;
      if (!this.hasTool(key)) {
        if (!hasId) {
          this.abort('upstream tool call has no id');
          return;
        }
        this.tool(key, this.ids.toClient(call.id), typeof call.function?.name === 'string' ? call.function.name : '');
      }
      if (typeof call.function?.arguments === 'string') this.toolArgs(key, call.function.arguments);
    }
    if (choice.finish_reason) {
      this.stopReason = CHAT_STOP[choice.finish_reason] ?? 'end_turn';
      this.closeAll();
    }
  }
}

// Responses stream events, told apart by their type field.
class ResponsesStream extends AnthropicEvents {
  constructor(model, ids, redact, shim) {
    super(model, redact, shim);
    this.ids = ids;
    this.parser = new SseParser();
  }

  push(text) {
    for (const data of this.parser.push(text)) this.event(data);
    return this.take();
  }

  end(text = '') {
    for (const data of this.parser.push(text)) this.event(data);
    for (const data of this.parser.flush()) this.event(data);
    if (!this.finished) this.abort('upstream stream ended before the answer completed');
    return this.take();
  }

  event(data) {
    if (this.finished) return;
    let json;
    try {
      json = JSON.parse(data);
    } catch {
      this.abort('upstream stream carried invalid JSON');
      return;
    }
    switch (json.type) {
      case 'response.output_item.added': {
        const item = isObject(json.item) ? json.item : {};
        if (item.type === 'function_call') {
          if (typeof item.call_id !== 'string' || item.call_id === '') {
            this.abort('upstream tool call has no id');
            return;
          }
          this.tool(json.output_index, this.ids.toClient(item.call_id), typeof item.name === 'string' ? item.name : '');
        }
        return;
      }
      case 'response.output_text.delta':
        if (typeof json.delta === 'string' && json.delta !== '') this.text(json.delta);
        return;
      case 'response.function_call_arguments.delta':
        this.toolArgs(json.output_index, json.delta);
        return;
      case 'response.completed':
      case 'response.incomplete': {
        const response = isObject(json.response) ? json.response : {};
        const usage = isObject(response.usage) ? response.usage : {};
        this.inputTokens = count(usage.input_tokens);
        this.outputTokens = count(usage.output_tokens);
        this.finish(responsesStopReason(this.toolBlocks.size > 0, response.incomplete_details?.reason));
        return;
      }
      case 'response.failed':
      case 'error':
        this.failUpstream(json.response?.error ?? json.error ?? json);
        return;
      default:
        return;
    }
  }
}

// Translator for one streamed answer: start() once, push(text) for each provider chunk, end(rest) at the end of the
// provider stream, fail(message) when the stream breaks. Each call returns the Anthropic event text to send.
// options.toolShim: the model runs the tool shim, so the answer text is held back and read for calls.
function createStreamTranslator(wireApi, { model, ids, redact, toolShim = false }) {
  const shim = toolShim ? { ids } : null;
  if (wireApi === 'responses') return new ResponsesStream(model, ids, redact, shim);
  return new ChatStream(model, ids, redact, shim);
}

// --- errors ---------------------------------------------------------------------------------------

// The Anthropic error for a failed provider answer. A context overflow becomes a 400 invalid_request_error
// that carries the capability token the host recognizes. Any other error keeps its status and the provider's text.
function classifyUpstreamError(status, body) {
  const text = Buffer.isBuffer(body) ? body.toString('utf8') : String(body ?? '');
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  const error = isObject(json) && isObject(json.error) ? json.error : null;
  const message = (error && typeof error.message === 'string' && error.message !== '' ? error.message : null)
    ?? (isObject(json) && typeof json.error === 'string' && json.error !== '' ? json.error : null)
    ?? (isObject(json) && typeof json.message === 'string' && json.message !== '' ? json.message : null)
    ?? (text.trim().slice(0, 2000) || `upstream answered ${status}`);
  const code = error ? String(error.code ?? error.type ?? '') : '';
  if (isOverflow(code, message)) {
    return { status: 400, error: { type: 'invalid_request_error', message: `${PROMPT_TOO_LONG} ${message}` } };
  }
  return { status, error: { type: ERROR_TYPES[status] ?? 'api_error', message } };
}

module.exports = {
  WIRE_APIS,
  WireError,
  ToolIds,
  PING_FRAME,
  wireApiFor,
  toolShimFor,
  offersCalls,
  usesTranslation,
  prepareRequest,
  toAnthropicResponse,
  createStreamTranslator,
  classifyUpstreamError,
  SseParser,
};
