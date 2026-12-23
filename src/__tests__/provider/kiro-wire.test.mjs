// Kiro codec: request transform, event stream decoding and translation to Anthropic events. Uses hand-built frames only.
import { describe, expect, it } from 'vitest';
import { Buffer } from 'node:buffer';
import { createRequire } from 'node:module';
import { PassThrough } from 'node:stream';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const PROVIDER_LIB = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'scripts', 'provider', 'lib');
const kiro = require(join(PROVIDER_LIB, 'kiro-wire.cjs'));
const wire = require(join(PROVIDER_LIB, 'wire.cjs'));

// Builds one AWS event stream frame with string headers, as the service sends them.
function frame(headers, payload = Buffer.alloc(0)) {
  const parts = [];
  for (const [name, value] of Object.entries(headers)) {
    const nameBytes = Buffer.from(name, 'utf8');
    const valueBytes = Buffer.from(value, 'utf8');
    const head = Buffer.alloc(1 + nameBytes.length + 1 + 2);
    head.writeUInt8(nameBytes.length, 0);
    nameBytes.copy(head, 1);
    head.writeUInt8(7, 1 + nameBytes.length);
    head.writeUInt16BE(valueBytes.length, 2 + nameBytes.length);
    parts.push(head, valueBytes);
  }
  const headerBlock = Buffer.concat(parts);
  const total = 12 + headerBlock.length + payload.length + 4;
  const out = Buffer.alloc(total);
  out.writeUInt32BE(total, 0);
  out.writeUInt32BE(headerBlock.length, 4);
  out.writeUInt32BE(kiro.crc32(out.subarray(0, 8)), 8);
  headerBlock.copy(out, 12);
  payload.copy(out, 12 + headerBlock.length);
  out.writeUInt32BE(kiro.crc32(out.subarray(0, total - 4)), total - 4);
  return out;
}

const event = (type, body) => frame({ ':message-type': 'event', ':event-type': type, ':content-type': 'application/json' }, Buffer.from(JSON.stringify(body)));

// Feeds the bytes in pieces of `size` bytes, so every frame crosses chunk boundaries.
function slices(bytes, size) {
  const out = [];
  for (let at = 0; at < bytes.length; at += size) out.push(bytes.subarray(at, at + size));
  return out;
}

const MODEL = { id: 'auto' };

describe('kiro request transform', () => {
  it('builds conversationState with system text, history, tool results and tool specs', () => {
    const ids = new wire.ToolIds();
    ids.toClient('kiro-tool-1');
    const body = {
      model: 'auto',
      system: 'Be brief.',
      tools: [{ name: 'Read', description: 'Reads a file', input_schema: { type: 'object', properties: { file_path: { type: 'string' } } } }],
      messages: [
        { role: 'user', content: 'Read README.md' },
        { role: 'assistant', content: [{ type: 'text', text: 'Reading.' }, { type: 'tool_use', id: ids.toClient('kiro-tool-1'), name: 'Read', input: { file_path: 'README.md' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: ids.toClient('kiro-tool-1'), content: '# Title' }] },
      ],
    };
    const request = kiro.prepareRequest(body, ids, { conversationId: 'conv-1' });
    const state = request.conversationState;
    expect(state.chatTriggerType).toBe('MANUAL');
    expect(state.conversationId).toBe('conv-1');
    expect(state.history).toHaveLength(2);
    expect(state.history[0].userInputMessage.content).toBe('Be brief.\n\nRead README.md');
    expect(state.history[0].userInputMessage.origin).toBe('KIRO_CLI');
    expect(state.history[1].assistantResponseMessage.toolUses).toEqual([
      { name: 'Read', toolUseId: 'kiro-tool-1', input: { file_path: 'README.md' } },
    ]);
    const current = state.currentMessage.userInputMessage;
    expect(current.userInputMessageContext.toolResults).toEqual([
      { content: [{ text: '# Title' }], status: 'success', toolUseId: 'kiro-tool-1' },
    ]);
    expect(current.userInputMessageContext.tools[0].toolSpecification.name).toBe('Read');
    expect(current.modelId).toBe('auto');
  });

  it('opens on a user turn and closes on one', () => {
    const request = kiro.prepareRequest({ model: 'auto', messages: [{ role: 'assistant', content: 'Hi' }] }, new wire.ToolIds());
    expect(request.conversationState.history[0].userInputMessage.content).toBe('(conversation start)');
    expect(request.conversationState.currentMessage.userInputMessage.content).toBe('Continue.');
  });

  it('rejects an image type Kiro does not take', () => {
    const body = {
      model: 'auto',
      messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/bmp', data: 'AA==' } }] }],
    };
    expect(() => kiro.prepareRequest(body, new wire.ToolIds())).toThrow(/does not support image type/);
  });

  it('sends an image inside a tool result as a placeholder, not as an empty result', () => {
    const ids = new wire.ToolIds();
    const body = {
      model: 'auto',
      messages: [
        { role: 'user', content: 'Take a screenshot' },
        { role: 'assistant', content: [{ type: 'tool_use', id: ids.toClient('kiro-tool-2'), name: 'Shot', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: ids.toClient('kiro-tool-2'), content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }] }] },
      ],
    };
    const current = kiro.prepareRequest(body, ids).conversationState.currentMessage.userInputMessage;
    expect(current.userInputMessageContext.toolResults).toEqual([{ content: [{ text: '[image]' }], status: 'success', toolUseId: 'kiro-tool-2' }]);
    expect(current.images).toEqual([{ format: 'png', source: { bytes: 'AA==' } }]);
  });

  it('an image of an unsupported type or source inside a tool result is left out, its placeholder stays, and the request is not refused', () => {
    const ids = new wire.ToolIds();
    const body = {
      model: 'auto',
      messages: [
        { role: 'user', content: 'Take a screenshot' },
        { role: 'assistant', content: [{ type: 'tool_use', id: ids.toClient('kiro-tool-3'), name: 'Shot', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: ids.toClient('kiro-tool-3'), content: [
          { type: 'image', source: { type: 'url', url: 'https://example.invalid/shot.png' } },
          { type: 'image', source: { type: 'base64', media_type: 'image/bmp', data: 'AA==' } },
        ] }] },
      ],
    };
    const current = kiro.prepareRequest(body, ids).conversationState.currentMessage.userInputMessage;
    expect(current.userInputMessageContext.toolResults).toEqual([{ content: [{ text: '[image]\n[image]' }], status: 'success', toolUseId: 'kiro-tool-3' }]);
    expect(current.images).toBeUndefined();
  });
});

describe('kiro translated-wire parity', () => {
  it('refuses a request whose only tool is a server tool, or that forces one, and leaves a server tool out beside the functions', () => {
    const webSearch = { type: 'web_search_20250305', name: 'web_search' };
    const messages = [{ role: 'user', content: 'Search' }];
    expect(() => kiro.prepareRequest({ model: 'auto', messages, tools: [webSearch] }, new wire.ToolIds())).toThrow(/server tools/);
    const forced = { model: 'auto', messages, tools: [{ name: 'Read', input_schema: { type: 'object' } }, webSearch], tool_choice: { type: 'tool', name: 'web_search' } };
    expect(() => kiro.prepareRequest(forced, new wire.ToolIds())).toThrow(/server tools/);
    const request = kiro.prepareRequest({ model: 'auto', messages, tools: [{ name: 'Read', input_schema: { type: 'object' } }, webSearch] }, new wire.ToolIds());
    const names = request.conversationState.currentMessage.userInputMessage.userInputMessageContext.tools.map((tool) => tool.toolSpecification.name);
    expect(names).toEqual(['Read']);
  });

  it('a block Kiro cannot carry becomes the shared placeholder text in its turn; a thinking block is dropped as on the other wires', () => {
    const body = {
      model: 'auto',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Read this' }, { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'AA==' } }] },
        { role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm', signature: 'x' }, { type: 'text', text: 'Done.' }] },
        { role: 'user', content: 'Thanks' },
      ],
    };
    const state = kiro.prepareRequest(body, new wire.ToolIds()).conversationState;
    expect(state.history[0].userInputMessage.content).toBe('Read this\n[content block "document" has no equivalent in this wire format; its content was not sent]');
    expect(state.history[1].assistantResponseMessage.content).toBe('Done.');
    expect(state.currentMessage.userInputMessage.content).toBe('Thanks');
  });

  it('a block of a tool result that Kiro cannot carry is named in the result text', () => {
    const ids = new wire.ToolIds();
    const body = {
      model: 'auto',
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: ids.toClient('kiro-tool-2'), name: 'Fetch', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: ids.toClient('kiro-tool-2'), content: [{ type: 'text', text: 'ok' }, { type: 'document', source: {} }] }] },
      ],
    };
    const current = kiro.prepareRequest(body, ids).conversationState.currentMessage.userInputMessage;
    expect(current.userInputMessageContext.toolResults[0].content).toEqual([
      { text: 'ok\n[content block "document" has no equivalent in this wire format; its content was not sent]' },
    ]);
  });

  it('sends the provider model name: the local/ prefix and the context-window suffix are dropped', () => {
    const body = { model: 'local/auto[1m]', messages: [{ role: 'user', content: 'Hi' }] };
    expect(kiro.prepareRequest(body, new wire.ToolIds()).conversationState.currentMessage.userInputMessage.modelId).toBe('auto');
  });
});

describe('kiro event stream', () => {
  const stream = Buffer.concat([
    event('assistantResponseEvent', { content: 'Hel' }),
    event('assistantResponseEvent', { content: 'lo' }),
    event('toolUseEvent', { toolUseId: 'tu_1', name: 'Read', input: '{"file_path":' }),
    event('toolUseEvent', { toolUseId: 'tu_1', input: '"a"}', stop: true }),
    event('metadataEvent', { tokenUsage: { uncachedInputTokens: 10, outputTokens: 4 } }),
    event('contextUsageEvent', { contextUsagePercentage: 3 }),
  ]);

  // Runs the whole stream through a translator in 7-byte pieces and returns the Anthropic events it produced.
  const run = (ids) => {
    const translator = new kiro.KiroStream(MODEL, ids);
    let text = translator.start();
    for (const piece of slices(stream, 7)) text += translator.push(piece);
    text += translator.end('');
    return new wire.SseParser().push(text).map((data) => JSON.parse(data));
  };

  it('translates split frames into Anthropic events in order', () => {
    const ids = new wire.ToolIds();
    const minted = [];
    const mintClientId = ids.toClient.bind(ids);
    ids.toClient = (providerId) => {
      minted.push(providerId);
      return mintClientId(providerId);
    };
    const events = run(ids);
    const types = events.map((e) => e.type);
    expect(types).toEqual([
      'message_start',
      'content_block_start', 'content_block_delta', 'content_block_delta', 'content_block_stop',
      'content_block_start', 'content_block_delta', 'content_block_delta', 'content_block_stop',
      'message_delta', 'message_stop',
    ]);
    expect(events[1].content_block).toEqual({ type: 'text', text: '' });
    expect(events[2].delta.text).toBe('Hel');
    expect(events[5].content_block.type).toBe('tool_use');
    // The client id is shaped toolu_... and maps back to the provider id; the call's two frames mint it once.
    const toolId = events[5].content_block.id;
    expect(toolId).toMatch(/^toolu_[0-9a-f]{24}$/);
    expect(ids.toProvider(toolId)).toBe('tu_1');
    expect(minted).toEqual(['tu_1']);
    expect(events[9].delta.stop_reason).toBe('tool_use');
    expect(events[9].usage).toEqual({ input_tokens: 10, output_tokens: 4 });
  });

  it('routes a tool result back to the provider id of the streamed call', () => {
    const ids = new wire.ToolIds();
    const toolId = run(ids)[5].content_block.id;
    const body = {
      model: 'auto',
      messages: [
        { role: 'user', content: 'Read a' },
        { role: 'assistant', content: [{ type: 'tool_use', id: toolId, name: 'Read', input: { file_path: 'a' } }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, content: 'contents' }] },
      ],
    };
    const state = kiro.prepareRequest(body, ids).conversationState;
    expect(state.history[1].assistantResponseMessage.toolUses[0].toolUseId).toBe('tu_1');
    expect(state.currentMessage.userInputMessage.userInputMessageContext.toolResults[0].toolUseId).toBe('tu_1');
  });

  it('aggregates a complete answer into one Anthropic message', () => {
    const message = kiro.aggregate(stream, MODEL, new wire.ToolIds());
    expect(message.content[0]).toEqual({ type: 'text', text: 'Hello' });
    expect(message.content[1].type).toBe('tool_use');
    expect(message.content[1].input).toEqual({ file_path: 'a' });
    expect(message.stop_reason).toBe('tool_use');
  });

  it('turns an exception frame into an error event with its status', () => {
    const bytes = frame({ ':message-type': 'exception', ':exception-type': 'throttlingException' }, Buffer.from('{"message":"slow down"}'));
    const translator = new kiro.KiroStream(MODEL, new wire.ToolIds());
    const text = translator.start() + translator.push(bytes) + translator.end('');
    expect(text).toContain('event: error');
    expect(text).toContain('throttlingException: slow down');
  });

  it('rejects a frame whose message CRC does not match', () => {
    const bytes = Buffer.from(event('assistantResponseEvent', { content: 'x' }));
    bytes[bytes.length - 6] ^= 0xff;
    expect(() => new kiro.EventStreamDecoder().push(bytes)).toThrow(/CRC/);
  });

  it('reports a body that ends inside a frame as truncated', () => {
    const decoder = new kiro.EventStreamDecoder();
    decoder.push(event('assistantResponseEvent', { content: 'x' }).subarray(0, 20));
    let caught = null;
    try {
      decoder.end();
    } catch (error) {
      caught = error;
    }
    expect(caught).not.toBeNull();
    expect(caught.kind).toBe('truncated');
  });

  it('peeks a first-frame exception and hands a normal stream back intact', async () => {
    const bad = new PassThrough();
    bad.end(frame({ ':message-type': 'exception', ':exception-type': 'ThrottlingException' }, Buffer.from('{}')));
    expect(await kiro.peekException(bad)).toEqual({ error: { status: 429, message: 'ThrottlingException' } });

    const good = new PassThrough();
    const bytes = event('assistantResponseEvent', { content: 'ok' });
    good.end(bytes);
    const peeked = await kiro.peekException(good);
    expect(peeked.error).toBeNull();
    const chunks = [];
    for await (const chunk of peeked.relay) chunks.push(chunk);
    expect(Buffer.concat(chunks).equals(bytes)).toBe(true);
  });

  it('a stalled answer with no first frame ends at the deadline with a 504 and no relay', async () => {
    const stalled = new PassThrough();
    const peeked = await kiro.peekException(stalled, 20);
    expect(peeked.error.status).toBe(504);
    expect(peeked.relay).toBeUndefined();
  });

  it('maps the context-window text to the capability token the host reads', () => {
    const result = wire.classifyUpstreamError(400, Buffer.from(JSON.stringify({ error: { message: 'Input is too long.' } })));
    expect(result.status).toBe(400);
    expect(result.error.type).toBe('invalid_request_error');
    expect(result.error.message).toContain('capability_rejected: prompt_too_long');
  });
});

describe('kiro service headers', () => {
  it('sends the API key token type and the generate operation target', () => {
    const headers = kiro.serviceHeaders('GenerateAssistantResponse', 'ksk_test');
    expect(headers['x-amz-target']).toBe('AmazonCodeWhispererStreamingService.GenerateAssistantResponse');
    expect(headers.authorization).toBe('Bearer ksk_test');
    expect(headers.tokentype).toBe('API_KEY');
    expect(headers['x-amzn-kiro-fallback']).toBe('0;max=0');
  });
});
