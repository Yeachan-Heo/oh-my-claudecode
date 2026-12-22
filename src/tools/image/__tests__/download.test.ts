/**
 * Downloads of an image from a URL (for input images). The HTTPS transport is replaced by a stub that serves canned
 * replies, so no request leaves the test. The checks themselves (address rules, redirects, size) run for real.
 */
import { EventEmitter } from 'node:events';
import https from 'node:https';
import type { IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { downloadImage, imageFromUrl } from '../download.js';
import { IMAGE_MAX_BYTES, IMAGE_TOTAL_TOO_LARGE_MESSAGE } from '../guard.js';

const PNG_BYTES = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('body')]);
const PUBLIC_ADDRESS = '93.184.216.34';
const MIB = 1024 * 1024;

interface Call {
  url: string;
  options: { lookup?: (hostname: string, options: unknown, callback: (...args: unknown[]) => void) => void };
}

let calls: Call[] = [];

/** A response with a status, headers and a body. The body is a stream, so a large body is read in chunks. */
function reply(status: number, headers: Record<string, string> = {}, body: Buffer | Iterable<Buffer> = Buffer.alloc(0)): IncomingMessage {
  const stream = Readable.from(Buffer.isBuffer(body) ? [body] : body);
  return Object.assign(stream, { statusCode: status, headers }) as unknown as IncomingMessage;
}

/** Replaces https.request: each request gets the reply that `respond` returns for its URL, in order. */
function serve(respond: (url: string, attempt: number) => IncomingMessage): void {
  let attempt = 0;
  vi.spyOn(https, 'request').mockImplementation(((url: string, options: Call['options'], callback: (res: IncomingMessage) => void) => {
    calls.push({ url, options });
    const current = attempt++;
    const request = new EventEmitter() as EventEmitter & { end: () => void; destroy: () => void };
    request.end = () => queueMicrotask(() => callback(respond(url, current)));
    request.destroy = () => undefined;
    return request;
  }) as unknown as typeof https.request);
}

/** A resolver that answers with the given addresses for every name. */
function resolverFor(...addresses: string[][]): (hostname: string) => Promise<string[]> {
  let answer = 0;
  return async () => addresses[Math.min(answer++, addresses.length - 1)];
}

afterEach(() => {
  vi.restoreAllMocks();
  calls = [];
});

describe('downloadImage: which URLs are fetched', () => {
  it('refuses plain http before any request', async () => {
    serve(() => reply(200, {}, PNG_BYTES));
    await expect(downloadImage('http://images.example.com/a.png', { resolver: resolverFor([PUBLIC_ADDRESS]) })).rejects.toThrow(
      'must start with https://',
    );
    expect(calls).toHaveLength(0);
  });

  it('refuses a name that resolves to a private address, before any request', async () => {
    serve(() => reply(200, {}, PNG_BYTES));
    await expect(downloadImage('https://images.example.com/a.png', { resolver: resolverFor(['10.0.0.5']) })).rejects.toThrow(
      'blocked internal/private address',
    );
    expect(calls).toHaveLength(0);
  });

  it('connects to the address that passed the check, not to a second answer of the name', async () => {
    serve(() => reply(200, { 'content-type': 'image/png' }, PNG_BYTES));
    const resolver = vi.fn(resolverFor([PUBLIC_ADDRESS], ['127.0.0.1']));
    await downloadImage('https://images.example.com/a.png', { resolver });

    expect(resolver).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(1);
    const address = await new Promise<unknown>((resolve) => {
      calls[0].options.lookup?.('images.example.com', {}, (_error: unknown, found: unknown) => resolve(found));
    });
    expect(address).toBe(PUBLIC_ADDRESS);
  });

  it('hands every checked address to a lookup that asks for all of them, so a connection can fall back to the next', async () => {
    serve(() => reply(200, { 'content-type': 'image/png' }, PNG_BYTES));
    await downloadImage('https://images.example.com/a.png', { resolver: resolverFor(['93.184.216.34', '93.184.216.35']) });
    const records = await new Promise<unknown>((resolve) => {
      calls[0].options.lookup?.('images.example.com', { all: true }, (_error: unknown, found: unknown) => resolve(found));
    });
    expect(records).toEqual([
      { address: '93.184.216.34', family: 4 },
      { address: '93.184.216.35', family: 4 },
    ]);
  });

  it('refuses a redirect to plain http on loopback, and makes no request to it', async () => {
    serve(() => reply(302, { location: 'http://127.0.0.1/a.png' }));
    await expect(downloadImage('https://images.example.com/a.png', { resolver: resolverFor([PUBLIC_ADDRESS]) })).rejects.toThrow(
      'must start with https://',
    );
    expect(calls).toHaveLength(1);
  });

  it('refuses a redirect to an https address on a private network', async () => {
    serve(() => reply(302, { location: 'https://10.1.2.3/a.png' }));
    await expect(downloadImage('https://images.example.com/a.png', { resolver: resolverFor([PUBLIC_ADDRESS]) })).rejects.toThrow(
      'blocked internal/private address',
    );
    expect(calls).toHaveLength(1);
  });

  it('follows five redirects and returns the image', async () => {
    serve((_url, attempt) =>
      attempt < 5 ? reply(301, { location: `https://cdn${attempt + 1}.example.com/a.png` }) : reply(200, {}, PNG_BYTES),
    );
    const image = await downloadImage('https://cdn0.example.com/a.png', { resolver: resolverFor([PUBLIC_ADDRESS]) });
    expect(image.mimeType).toBe('image/png');
    expect(Buffer.from(image.data, 'base64')).toEqual(PNG_BYTES);
    expect(calls).toHaveLength(6);
  });

  it('refuses a sixth redirect', async () => {
    serve((_url, attempt) => reply(302, { location: `https://cdn${attempt + 1}.example.com/a.png` }));
    await expect(downloadImage('https://cdn0.example.com/a.png', { resolver: resolverFor([PUBLIC_ADDRESS]) })).rejects.toThrow(
      'more than 5 redirects',
    );
    expect(calls).toHaveLength(6);
  });
});

describe('downloadImage: the budget of a call', () => {
  it('refuses a body that passes the bytes left of the call budget, with the total-size message', async () => {
    serve(() => reply(200, { 'content-type': 'image/png' }, Buffer.concat([PNG_BYTES, Buffer.alloc(2000)])));
    await expect(
      downloadImage('https://images.example.com/a.png', { resolver: resolverFor([PUBLIC_ADDRESS]), maxBytes: 1000 }),
    ).rejects.toThrow(IMAGE_TOTAL_TOO_LARGE_MESSAGE);
  });
});

describe('imageFromUrl: data URLs', () => {
  it('refuses a data URL whose decoded image passes 35 MiB, with the download size error', async () => {
    const url = `data:image/png;base64,${Buffer.alloc(IMAGE_MAX_BYTES + 1).toString('base64')}`;
    await expect(imageFromUrl(url)).rejects.toThrow('Image response exceeds the maximum size of 35 MiB.');
  });
});

describe('downloadImage: what is read', () => {
  it('refuses a body over 35 MiB and stops reading it', async () => {
    // Readable.from reads ahead of the consumer, so the count is the 36 chunks past the cap plus a small look-ahead.
    // A stream read to its end would pull all 200.
    let pulled = 0;
    const chunks = function* () {
      for (let index = 0; index < 200; index++) {
        pulled++;
        yield Buffer.alloc(MIB, 1);
      }
    };
    let response: IncomingMessage | undefined;
    serve(() => (response = reply(200, { 'content-type': 'image/png' }, chunks())));
    await expect(downloadImage('https://images.example.com/big.png', { resolver: resolverFor([PUBLIC_ADDRESS]) })).rejects.toThrow(
      'exceeds the maximum size of 35 MiB',
    );
    expect(response?.destroyed).toBe(true);
    expect(pulled).toBeLessThan(100);
  });

  it('refuses a body that is not a raster image', async () => {
    serve(() => reply(200, { 'content-type': 'image/png' }, Buffer.from('<html>not an image</html>')));
    await expect(downloadImage('https://images.example.com/a.png', { resolver: resolverFor([PUBLIC_ADDRESS]) })).rejects.toThrow(
      'not a png, jpeg, gif or webp image',
    );
  });

  it('refuses a non-200 status other than a redirect', async () => {
    serve(() => reply(404));
    await expect(downloadImage('https://images.example.com/a.png', { resolver: resolverFor([PUBLIC_ADDRESS]) })).rejects.toThrow(
      'HTTP 404',
    );
  });
});
