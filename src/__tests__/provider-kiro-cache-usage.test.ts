// Kiro cache counts: the metadata event's cache reads and writes reach the usage of the Anthropic answer, streamed and aggregated.
// Uses hand-built event stream frames only.
import { describe, expect, it } from 'vitest';
import { Buffer } from 'node:buffer';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const PROVIDER_LIB = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'provider', 'lib');
const kiro = require(join(PROVIDER_LIB, 'kiro-wire.cjs'));
const wire = require(join(PROVIDER_LIB, 'wire.cjs'));

// Builds one AWS event stream frame with string headers, as the service sends them.
function frame(headers: Record<string, string>, payload: Buffer = Buffer.alloc(0)): Buffer {
  const parts: Buffer[] = [];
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

const event = (type: string, body: unknown): Buffer =>
  frame({ ':message-type': 'event', ':event-type': type, ':content-type': 'application/json' }, Buffer.from(JSON.stringify(body)));

describe('kiro cache usage', () => {
  // Uncached input 10 is the input_tokens; the 300 read and 40 written from cache are reported apart from it.
  const stream = Buffer.concat([
    event('assistantResponseEvent', { content: 'Hi' }),
    event('metadataEvent', { tokenUsage: { uncachedInputTokens: 10, cacheReadInputTokens: 300, cacheWriteInputTokens: 40, outputTokens: 4 } }),
  ]);
  const usage = { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 300, cache_creation_input_tokens: 40 };

  it('puts the cache counts into the usage of message_delta and of the aggregated answer', () => {
    const translator = new kiro.KiroStream('auto', new wire.ToolIds());
    const text: string = translator.start() + translator.push(stream) + translator.end('');
    const events = new wire.SseParser().push(text).map((data: string) => JSON.parse(data)) as Array<{ type: string; usage?: unknown }>;
    expect(events.find((item) => item.type === 'message_delta')?.usage).toEqual(usage);

    const message = kiro.aggregate(stream, 'auto', new wire.ToolIds(), (value: string) => value);
    expect(message.usage).toEqual(usage);
  });
});
