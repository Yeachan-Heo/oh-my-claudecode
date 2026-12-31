'use strict';
// Kiro wire format for a profile model whose wireApi is "kiro". Kiro is an AWS JSON 1.0 service: the request is a
// conversationState with history and tools, and the answer is a binary event stream (application/vnd.amazon.eventstream).
// Ported from oh-my-pi (MIT, packages/ai/LICENSE): packages/ai/src/providers/kiro/transform.ts (request),
// packages/ai/src/providers/kiro/stream.ts (event handling, exception status), packages/ai/src/providers/aws-eventstream.ts
// (frame decoder), packages/catalog/src/wire/kiro.ts (credential prefix, runtime host) and
// packages/catalog/src/wire/kiro-cli.ts (service headers). Pure functions and a stream translator: no I/O, no key. The one timer is the
// optional deadline that the caller passes to peekException.

const { randomUUID } = require('node:crypto');
const { PassThrough } = require('node:stream');
const wire = require('./wire.cjs');

const KIRO_API_KEY_PREFIX = 'ksk_';
const KIRO_APP_VERSION = '3.2.0';
const KIRO_CLI_APP = 'app/AmazonQ-For-CLI';
const KIRO_ORIGIN = 'KIRO_CLI';
// Content-sharing opt-out (the one deliberate deviation from the CLI headers in the source).
const KIRO_CODEWHISPERER_OPTOUT = 'true';
// The request is posted to the runtime host root; the operation name travels in x-amz-target.
const RUNTIME_PATH = '/';
const MAX_FRAME_BYTES = 24 * 1024 * 1024;
// The body text of Kiro's context-window rejection (the Kiro CLI treats any error body with it as an overflow).
const INPUT_TOO_LONG = 'Input is too long.';
// Kiro's HTTP-equivalent status of in-stream exception shapes (stream.ts STREAM_EXCEPTION_STATUS).
const EXCEPTION_STATUS = Object.freeze({
  accessdeniedexception: 403,
  internalserverexception: 500,
  internalservererror: 500,
  modeltimeoutexception: 408,
  serviceunavailableexception: 503,
  throttlingerror: 429,
  throttlingexception: 429,
});
const IMAGE_FORMATS = Object.freeze({
  'image/jpeg': 'jpeg', 'image/jpg': 'jpeg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp',
});
const OPERATIONS = Object.freeze({
  GenerateAssistantResponse: { target: 'AmazonCodeWhispererStreamingService.GenerateAssistantResponse', api: 'api/codewhispererstreaming/0.1.19636', features: 'F', appVersion: true },
  ListAvailableModels: { target: 'KiroControlPlaneBearerService.ListAvailableModels', api: 'api/kirocontrolplanebearer/0.1.0', features: 'F,C', appVersion: true },
  GetUsageLimits: { target: 'AmazonCodeWhispererService.GetUsageLimits', api: 'api/codewhispererruntime/0.1.19636', features: 'F', appVersion: true },
});

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// --- CRC32 (IEEE), table driven ---------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// --- event stream frames ----------------------------------------------------------------------------

// A frame that cannot be decoded. kind "truncated" means the body ended inside a frame.
class FrameError extends Error {
  constructor(message, kind = 'frame') {
    super(message);
    this.name = 'KiroFrameError';
    this.kind = kind;
  }
}

// Surfaces every header value as a string, as the source does (Kiro sends string headers in practice).
function parseHeaders(buf) {
  const out = {};
  let p = 0;
  const need = (n, what) => {
    if (p + n > buf.length) throw new FrameError(`header ${what} overruns the header block`);
  };
  while (p < buf.length) {
    need(1, 'name length');
    const nameLen = buf.readUInt8(p);
    p += 1;
    need(nameLen + 1, 'name');
    const name = buf.subarray(p, p + nameLen).toString('utf8');
    p += nameLen;
    const type = buf.readUInt8(p);
    p += 1;
    if (type === 0 || type === 1) {
      out[name] = type === 0 ? 'true' : 'false';
    } else if (type === 2) {
      need(1, 'byte value');
      out[name] = String(buf.readInt8(p));
      p += 1;
    } else if (type === 3) {
      need(2, 'short value');
      out[name] = String(buf.readInt16BE(p));
      p += 2;
    } else if (type === 4) {
      need(4, 'integer value');
      out[name] = String(buf.readInt32BE(p));
      p += 4;
    } else if (type === 5 || type === 8) {
      need(8, 'long value');
      const big = buf.readBigInt64BE(p);
      out[name] = type === 5 ? big.toString() : new Date(Number(big)).toISOString();
      p += 8;
    } else if (type === 6 || type === 7) {
      need(2, 'length');
      const len = buf.readUInt16BE(p);
      p += 2;
      need(len, 'value');
      const value = buf.subarray(p, p + len);
      out[name] = type === 6 ? value.toString('base64') : value.toString('utf8');
      p += len;
    } else if (type === 9) {
      need(16, 'uuid value');
      const hex = buf.subarray(p, p + 16).toString('hex');
      out[name] = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
      p += 16;
    } else {
      throw new FrameError(`unknown header value type ${type}`);
    }
  }
  return out;
}

// Decodes one whole frame whose length is known. Checks the message CRC.
function decodeFrame(frame) {
  const total = frame.length;
  const headersLen = frame.readUInt32BE(4);
  if (headersLen > total - 16) throw new FrameError(`headers length ${headersLen} exceeds message length ${total}`);
  if (crc32(frame.subarray(0, total - 4)) !== frame.readUInt32BE(total - 4)) throw new FrameError('message CRC mismatch');
  return {
    headers: parseHeaders(frame.subarray(12, 12 + headersLen)),
    payload: frame.subarray(12 + headersLen, total - 4),
  };
}

// Push decoder: feed bytes as they arrive, get the complete frames back. Validates each prelude before buffering its body.
class EventStreamDecoder {
  constructor() {
    this.buffered = Buffer.alloc(0);
  }

  push(chunk) {
    this.buffered = this.buffered.length === 0 ? chunk : Buffer.concat([this.buffered, chunk]);
    const frames = [];
    while (this.buffered.length >= 12) {
      if (crc32(this.buffered.subarray(0, 8)) !== this.buffered.readUInt32BE(8)) throw new FrameError('prelude CRC mismatch');
      const total = this.buffered.readUInt32BE(0);
      if (total < 16) throw new FrameError(`total length ${total} below minimum`);
      if (total > MAX_FRAME_BYTES) throw new FrameError(`total length ${total} exceeds maximum`);
      if (this.buffered.length < total) break;
      frames.push(decodeFrame(this.buffered.subarray(0, total)));
      this.buffered = this.buffered.subarray(total);
    }
    return frames;
  }

  end() {
    if (this.buffered.length > 0) throw new FrameError('truncated message at end of stream', 'truncated');
  }
}

// The HTTP-style failure of an exception or error frame: { status, message, permanent }. Unknown types and shapes are 502 and permanent.
function exceptionOf(frame) {
  const payload = parsePayload(frame.payload);
  const code = frame.headers[':exception-type'] ?? frame.headers[':error-code'] ?? (payload && (payload.__type || payload.code)) ?? 'KIRO_EVENTSTREAM_ERROR';
  const detail = (payload && typeof payload.message === 'string' && payload.message) || frame.headers[':error-message'];
  const reason = payload && payload.reason;
  const message = `${code}${detail ? `: ${detail}` : ''}${typeof reason === 'string' && reason ? ` (${reason})` : ''}`;
  // The context-window rejection is final whatever the frame type: the client must shorten its request, not retry it.
  if (message.includes(INPUT_TOO_LONG)) return { status: 400, message };
  const known = EXCEPTION_STATUS[String(code).toLowerCase()] ?? (reason === 'INSUFFICIENT_MODEL_CAPACITY' ? 429 : null);
  // A type the proxy does not know is permanent: the same request would fail the same way, so it is answered once, not retried.
  if (known === null) return { status: 502, message, permanent: true };
  return { status: known, message };
}

function parsePayload(bytes) {
  if (!bytes || bytes.length === 0) return null;
  try {
    const value = JSON.parse(bytes.toString('utf8'));
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

const isExceptionFrame = (frame) => frame.headers[':message-type'] === 'exception' || frame.headers[':message-type'] === 'error';

// Reads the first frames of a 200 answer before any byte reaches the client. A Kiro exception frame there is a failed
// request: the result carries its { status, message }, and the caller answers with that status so the retry loop sees it.
// A stream that breaks before its first frame fails the same way with 502. Otherwise the result carries a relay (see
// relayOf) that replays the bytes already read, followed by the rest of the provider response.
function peekException(upstream, timeoutMs = 0) {
  return new Promise((done) => {
    const decoder = new EventStreamDecoder();
    const chunks = [];
    let settled = false;
    let timer = null;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      upstream.removeListener('data', onData);
      upstream.removeListener('end', onEnd);
      upstream.removeListener('error', onError);
      done(value);
    };
    const onData = (chunk) => {
      chunks.push(chunk);
      let frames;
      try {
        frames = decoder.push(chunk);
      } catch (error) {
        upstream.pause();
        finish({ error: { status: 502, message: error.message } });
        return;
      }
      if (frames.length === 0) return;
      upstream.pause();
      if (isExceptionFrame(frames[0])) finish({ error: exceptionOf(frames[0]) });
      else finish({ error: null, relay: relayOf(upstream, chunks) });
    };
    const onEnd = () => finish({ error: { status: 502, message: 'Kiro answered without events' } });
    const onError = () => finish({ error: { status: 502, message: 'Kiro stream failed before its first event' } });
    // A stall before the first frame ends with 504 at the deadline, as a response-header timeout does.
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        finish({ error: { status: 504, message: 'Kiro answered no event before the response-header timeout' } });
        upstream.on('error', () => {});
        upstream.destroy();
      }, timeoutMs);
    }
    upstream.on('data', onData);
    upstream.once('end', onEnd);
    upstream.once('error', onError);
  });
}

// A response for the consumers of the proxy (status, headers, stream, destroy): it replays the bytes already read, then
// pipes the rest of the provider response. Attaching a consumer resumes it, as it does for a response that was never read.
function relayOf(upstream, chunks) {
  const relay = new PassThrough();
  relay.statusCode = upstream.statusCode;
  relay.statusMessage = upstream.statusMessage;
  relay.headers = upstream.headers;
  relay.rawHeaders = upstream.rawHeaders;
  relay.destroy = (error) => {
    upstream.destroy();
    return PassThrough.prototype.destroy.call(relay, error);
  };
  for (const chunk of chunks) relay.write(chunk);
  upstream.on('error', (error) => relay.destroy(error));
  upstream.pipe(relay);
  return relay;
}

// The body an exception answer carries to the retry loop and the client: the Anthropic error text the classifier reads.
function exceptionBody(error) {
  return Buffer.from(JSON.stringify({ type: 'error', error: { type: 'api_error', message: error.message } }));
}

// --- request ----------------------------------------------------------------------------------------

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter((b) => isObject(b) && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
}

// The images of a content list that Kiro takes. An image of another media type is a 400 of the whole request, except inside a tool result
// (inToolResult): there it is left out and its placeholder text stays in the result (resultTextOf).
function imagesOf(content, inToolResult = false) {
  if (!Array.isArray(content)) return [];
  const out = [];
  for (const block of content) {
    if (!isObject(block) || block.type !== 'image' || !isObject(block.source)) continue;
    const format = IMAGE_FORMATS[String(block.source.media_type ?? '').toLowerCase()];
    if (!format) {
      if (inToolResult) continue;
      throw new wire.WireError(`Kiro does not support image type: ${block.source.media_type}`);
    }
    out.push({ format, source: { bytes: String(block.source.data ?? '') } });
  }
  return out;
}

// The text of a tool result's content blocks: text as it is, an image as a placeholder; the image itself goes to the user turn (toolResultImagesOf).
// A block Kiro cannot carry becomes the shared placeholder text (wire.knownBlocks), as on the other translated wires.
function resultTextOf(content) {
  if (!Array.isArray(content)) return '';
  return wire.knownBlocks(wire.blocksOf(content), ['text', 'image'])
    .map((b) => (b.type === 'image' ? '[image]' : textOf([b])))
    .filter((text) => text.length > 0)
    .join('\n');
}

// Tool results of one user message. Their content is text or blocks; images inside results are sent as text placeholders.
function toolResultsOf(content, ids) {
  if (!Array.isArray(content)) return [];
  return content
    .filter((b) => isObject(b) && b.type === 'tool_result')
    .map((b) => {
      const text = typeof b.content === 'string' ? b.content : resultTextOf(b.content);
      return {
        content: [{ text: text.length > 0 ? text : '(empty)' }],
        status: b.is_error === true ? 'error' : 'success',
        toolUseId: ids.toProvider(String(b.tool_use_id ?? '')),
      };
    });
}

// Images inside tool results. Kiro takes no images in a result, so they travel in the user turn that carries the result; an image of another media type
// or source is left out, its placeholder stays in the result.
function toolResultImagesOf(content) {
  if (!Array.isArray(content)) return [];
  return content
    .filter((b) => isObject(b) && b.type === 'tool_result' && Array.isArray(b.content))
    .flatMap((b) => imagesOf(b.content, true));
}

function toolUsesOf(content, ids) {
  if (!Array.isArray(content)) return [];
  return content
    .filter((b) => isObject(b) && b.type === 'tool_use')
    .map((b) => ({ name: String(b.name ?? ''), toolUseId: ids.toProvider(String(b.id ?? '')), input: isObject(b.input) ? b.input : {} }));
}

// Messages become alternating turns: consecutive turns of one role merge, and the conversation opens and closes on a user turn.
function toTurns(messages, ids) {
  const turns = [];
  for (const message of messages) {
    if (!isObject(message)) continue;
    const role = message.role === 'assistant' ? 'assistant' : 'user';
    const blocks = wire.knownBlocks(wire.blocksOf(message.content), role === 'assistant' ? ['text', 'tool_use'] : ['text', 'image', 'tool_result']);
    const turn = {
      role,
      text: textOf(blocks),
      images: role === 'user' ? [...imagesOf(message.content), ...toolResultImagesOf(message.content)] : [],
      toolResults: role === 'user' ? toolResultsOf(message.content, ids) : [],
      toolUses: role === 'assistant' ? toolUsesOf(message.content, ids) : [],
    };
    const last = turns[turns.length - 1];
    if (last && last.role === role) {
      last.text = [last.text, turn.text].filter((t) => t !== '').join('\n\n');
      last.images.push(...turn.images);
      last.toolResults.push(...turn.toolResults);
      last.toolUses.push(...turn.toolUses);
    } else {
      turns.push(turn);
    }
  }
  if (turns.length === 0 || turns[0].role !== 'user') turns.unshift({ role: 'user', text: '(conversation start)', images: [], toolResults: [], toolUses: [] });
  if (turns[turns.length - 1].role !== 'user') turns.push({ role: 'user', text: 'Continue.', images: [], toolResults: [], toolUses: [] });
  return turns;
}

function userEntry(turn, modelId, extra) {
  const message = { content: turn.text.length > 0 ? turn.text : '(empty)', modelId, origin: KIRO_ORIGIN };
  if (turn.images.length > 0) message.images = turn.images;
  const context = { ...extra };
  if (turn.toolResults.length > 0) context.toolResults = turn.toolResults;
  if (Object.keys(context).length > 0) message.userInputMessageContext = context;
  return message;
}

// The Kiro request for an Anthropic Messages body. `model` is the profile's model id; the system prompt leads the first user turn.
function prepareRequest(body, ids, options = {}) {
  // The provider's name of the model: without the context-window suffix and the local/ prefix, as on the other translated wires.
  const modelId = String(wire.providerModel(body.model) ?? '');
  const system = typeof body.system === 'string' ? body.system : Array.isArray(body.system) ? textOf(body.system) : '';
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const turns = toTurns(messages, ids);
  if (system !== '') turns[0].text = turns[0].text === '' ? system : `${system}\n\n${turns[0].text}`;
  // Server tools are refused here (wire.functionToolsOf), as on the other translated wires.
  const tools = wire.functionToolsOf(body)
    .filter((tool) => typeof tool.name === 'string')
    .map((tool) => ({
      toolSpecification: {
        name: tool.name,
        description: typeof tool.description === 'string' ? tool.description : '',
        inputSchema: { json: isObject(tool.input_schema) ? tool.input_schema : { type: 'object', properties: {} } },
      },
    }));
  const current = turns[turns.length - 1];
  const history = turns.slice(0, -1).map((turn) => (turn.role === 'user'
    ? { userInputMessage: userEntry(turn, modelId, {}) }
    : { assistantResponseMessage: turn.toolUses.length > 0 ? { content: turn.text || ' ', toolUses: turn.toolUses } : { content: turn.text || ' ' } }));
  const state = {
    chatTriggerType: 'MANUAL',
    agentTaskType: 'vibe',
    conversationId: options.conversationId ?? randomUUID(),
    currentMessage: { userInputMessage: userEntry(current, modelId, tools.length > 0 ? { tools } : {}) },
  };
  if (history.length > 0) state.history = history;
  const request = { agentMode: 'vibe', conversationState: state };
  if (options.profileArn) request.profileArn = options.profileArn;
  return request;
}

// The runtime request for a translated body: path relative to the runtime base URL, and the Kiro JSON body.
function prepareRuntimeRequest(body, ids, options) {
  return { path: RUNTIME_PATH, body: prepareRequest(body, ids, options) };
}

// --- headers ----------------------------------------------------------------------------------------

const OS_FAMILY = ({ linux: 'linux', darwin: 'macos', win32: 'windows' })[process.platform] ?? 'other';

function userAgents(client) {
  const base = `aws-sdk-rust/1.6.0 ua/2.1 ${client.api} os/${OS_FAMILY} lang/rust/1.94.1`;
  return {
    'user-agent': client.appVersion ? `${base} md/appVersion-${KIRO_APP_VERSION} ${KIRO_CLI_APP}` : `${base} m/${client.features} ${KIRO_CLI_APP}`,
    'x-amz-user-agent': `${base} m/${client.features} ${KIRO_CLI_APP}`,
  };
}

// Headers of one attempt of a bearer-authenticated AWS JSON 1.0 call. A ksk_ key also carries tokentype: API_KEY.
function serviceHeaders(operation, token, attempt = { attempt: 1, maxAttempts: 1 }) {
  const client = OPERATIONS[operation];
  if (!client) throw new Error(`unknown Kiro operation ${operation}`);
  return {
    'content-type': 'application/x-amz-json-1.0',
    'x-amz-target': client.target,
    ...userAgents(client),
    'x-amzn-codewhisperer-optout': KIRO_CODEWHISPERER_OPTOUT,
    ...(operation === 'GenerateAssistantResponse'
      ? { 'x-amzn-kiro-attempt': `${attempt.attempt};max=${attempt.maxAttempts}`, 'x-amzn-kiro-fallback': '0;max=0' }
      : {}),
    authorization: `Bearer ${token}`,
    ...(token.startsWith(KIRO_API_KEY_PREFIX) ? { tokentype: 'API_KEY' } : {}),
    'amz-sdk-request': `attempt=${attempt.attempt}; max=${attempt.maxAttempts}`,
    'amz-sdk-invocation-id': randomUUID(),
    accept: '*/*',
  };
}

// --- answers ----------------------------------------------------------------------------------------

const isDone = (state) => state.done === true;

// Translates Kiro's event stream into Anthropic events. Text and tool calls stream as they arrive; metadata gives usage.
// Exception frames end the answer with an error event (after output) or are read by peekException (before output).
class KiroStream extends wire.AnthropicEvents {
  constructor(model, ids, mask) {
    super(model, mask);
    this.ids = ids;
    this.binary = true;
    this.decoder = new EventStreamDecoder();
    this.sawTool = false;
    this.failure = null;
    this.failStatus = null;
    this.done = false;
    this.cacheReadInputTokens = null;
    this.cacheCreationInputTokens = null;
  }

  push(chunk) {
    if (isDone(this)) return this.take();
    let frames;
    try {
      frames = this.decoder.push(chunk);
    } catch (error) {
      this.abort(error.message);
      this.done = true;
      return this.take();
    }
    for (const frame of frames) {
      this.frame(frame);
      if (isDone(this)) break;
    }
    return this.take();
  }

  frame(frame) {
    if (isExceptionFrame(frame)) {
      const { status, message } = exceptionOf(frame);
      this.failStatus = status;
      this.failUpstream({ message });
      this.done = true;
      return;
    }
    if (frame.headers[':message-type'] !== 'event') return;
    const type = frame.headers[':event-type'];
    const payload = parsePayload(frame.payload);
    if (!payload) return;
    if (type === 'assistantResponseEvent') {
      if (typeof payload.content === 'string' && payload.content !== '') this.text(payload.content);
    } else if (type === 'toolUseEvent') {
      this.toolEvent(payload);
    } else if (type === 'metadataEvent') {
      const usage = isObject(payload.tokenUsage) ? payload.tokenUsage : {};
      this.inputTokens = Number.isFinite(usage.uncachedInputTokens) ? usage.uncachedInputTokens : this.inputTokens;
      this.outputTokens = Number.isFinite(usage.outputTokens) ? usage.outputTokens : this.outputTokens;
      if (Number.isFinite(usage.cacheReadInputTokens)) this.cacheReadInputTokens = usage.cacheReadInputTokens;
      if (Number.isFinite(usage.cacheWriteInputTokens)) this.cacheCreationInputTokens = usage.cacheWriteInputTokens;
    }
  }

  // Kiro reports its cached input apart from uncachedInputTokens; the cache counts go out only when Kiro reported them.
  usage() {
    const usage = super.usage();
    if (this.cacheReadInputTokens !== null) usage.cache_read_input_tokens = this.cacheReadInputTokens;
    if (this.cacheCreationInputTokens !== null) usage.cache_creation_input_tokens = this.cacheCreationInputTokens;
    return usage;
  }

  toolEvent(payload) {
    const id = typeof payload.toolUseId === 'string' ? payload.toolUseId : '';
    if (id === '') return;
    // One client id per tool call: it is minted on the frame that opens the call, not on every later fragment.
    if (!this.toolBlocks.has(id)) {
      if (typeof payload.name !== 'string' || payload.name === '') return;
      this.tool(id, this.ids.toClient(id), payload.name);
      this.sawTool = true;
    }
    if (typeof payload.input === 'string') this.toolArgs(id, payload.input);
    else if (isObject(payload.input)) this.toolArgs(id, JSON.stringify(payload.input));
    if (payload.stop === true) this.stopTool(id);
  }

  stopTool(key) {
    const block = this.toolBlocks.get(key);
    if (block !== undefined) this.closeBlock(block);
  }

  end(rest) {
    if (rest) this.push(rest);
    if (isDone(this)) return this.take();
    try {
      this.decoder.end();
    } catch (error) {
      this.abort(error.message);
      return this.take();
    }
    this.finish(this.sawTool ? 'tool_use' : 'end_turn');
    return this.take();
  }
}

// The Anthropic message of a complete Kiro answer, for a request that is not streamed.
function aggregate(buffer, model, ids, mask) {
  const stream = new KiroStream(model, ids, mask);
  const text = stream.start() + stream.push(buffer) + stream.end('');
  const message = { id: null, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } };
  const blocks = new Map();
  const partials = new Map();
  const parser = new wire.SseParser();
  const blockAt = (index) => {
    const block = blocks.get(index);
    if (!block) throw new wire.WireError('Kiro answer has a block without a start', 502);
    return block;
  };
  for (const data of parser.push(text)) {
    const event = JSON.parse(data);
    if (event.type === 'message_start') message.id = event.message.id;
    else if (event.type === 'content_block_start') blocks.set(event.index, { ...event.content_block });
    else if (event.type === 'content_block_delta') {
      const block = blockAt(event.index);
      if (event.delta.type === 'text_delta') block.text += event.delta.text;
      else if (event.delta.type === 'input_json_delta') partials.set(event.index, (partials.get(event.index) ?? '') + event.delta.partial_json);
    } else if (event.type === 'content_block_stop') {
      const block = blockAt(event.index);
      if (block.type === 'tool_use') block.input = partials.has(event.index) ? toolInputOf(partials.get(event.index)) : {};
      message.content.push(block);
    } else if (event.type === 'message_delta') {
      message.stop_reason = event.delta.stop_reason;
      message.usage = { ...event.usage };
    } else if (event.type === 'error') {
      throw new wire.WireError(event.error.message, stream.failStatus ?? 502);
    }
  }
  return message;
}

// The input of a tool call as Kiro streamed it; text that is not JSON is a failed answer.
function toolInputOf(text) {
  try {
    return JSON.parse(text);
  } catch {
    throw new wire.WireError('Kiro tool input is not JSON', 502);
  }
}

module.exports = {
  KIRO_API_KEY_PREFIX,
  KIRO_ORIGIN,
  EXCEPTION_STATUS,
  FrameError,
  EventStreamDecoder,
  crc32,
  prepareRuntimeRequest,
  prepareRequest,
  serviceHeaders,
  peekException,
  exceptionBody,
  KiroStream,
  aggregate,
};
