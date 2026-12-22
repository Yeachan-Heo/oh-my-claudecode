/**
 * Downloads an image from an https URL, for the input images of an edit.
 *
 * Each address is checked with validatePublicHttpUrl (src/utils/ssrf-guard.ts) before its request, and at every
 * redirect. The request then connects only to the addresses that passed the check: its lookup returns only those, so the
 * name is not resolved a second time between the check and the connection.
 */

import https from 'node:https';
import type { IncomingMessage } from 'node:http';
import { isIP, type LookupFunction } from 'node:net';
import { validatePublicHttpUrl, type AddressResolver } from '../../utils/ssrf-guard.js';
import { IMAGE_MAX_BYTES, IMAGE_MAX_REDIRECTS, IMAGE_TOTAL_TOO_LARGE_MESSAGE } from './guard.js';
import { inlineImageOf, MIME_BY_RASTER_FORMAT, rasterFormatOf } from './bytes.js';
import type { InlineImage } from './types.js';

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface DownloadOptions {
  signal?: AbortSignal;
  /** Resolves a host name for the address check. The default is the system resolver. */
  resolver?: AddressResolver;
  /** The most bytes this image may take: the bytes left of a call's total input budget. The default is IMAGE_MAX_BYTES. */
  maxBytes?: number;
}

/**
 * A lookup that returns only the addresses that passed the check, whatever name the request asks for. When the caller
 * asks for all of them, it gets every one, so Node can move on to the next address when one does not connect.
 */
function lookupTo(addresses: string[]): LookupFunction {
  return (_hostname, options, callback) => {
    if (typeof options === 'object' && options.all) {
      callback(null, addresses.map((address) => ({ address, family: isIP(address) })));
    } else {
      callback(null, addresses[0], isIP(addresses[0]));
    }
  };
}

/** One GET to `url` that connects only to the checked `addresses`. Resolves with the response, whatever its status. */
function requestOnce(url: string, addresses: string[], signal: AbortSignal | undefined): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const request = https.request(
      url,
      {
        method: 'GET',
        headers: { accept: 'image/png, image/jpeg, image/gif, image/webp', 'accept-encoding': 'identity' },
        lookup: lookupTo(addresses),
        signal,
      },
      resolve,
    );
    request.on('error', reject);
    request.end();
  });
}

/**
 * The refusal of an image over `limit` bytes: the cap of one image, or the bytes left of a call's total input budget when
 * that is the smaller limit.
 */
function tooLarge(limit: number): Error {
  return new Error(
    limit < IMAGE_MAX_BYTES ? IMAGE_TOTAL_TOO_LARGE_MESSAGE : 'Image response exceeds the maximum size of 35 MiB.',
  );
}

/** The body as bytes. Refused, and the stream stopped, as soon as it passes `limit`. */
async function readBounded(response: IncomingMessage, limit: number): Promise<Buffer> {
  if (Number(response.headers['content-length'] ?? 0) > limit) {
    response.destroy();
    throw tooLarge(limit);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of response) {
    const buffer = chunk as Buffer;
    total += buffer.length;
    if (total > limit) {
      response.destroy();
      throw tooLarge(limit);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

const DATA_URL_PATTERN = /^data:[^;,]+;base64,([A-Za-z0-9+/=]+)$/;

/**
 * An image that a provider reply names by URL: a base64 data URL is decoded here, anything else is downloaded with the
 * checks of downloadImage.
 */
export async function imageFromUrl(url: string, options: DownloadOptions = {}): Promise<InlineImage> {
  const data = DATA_URL_PATTERN.exec(url)?.[1];
  if (data !== undefined) {
    // The decoded size follows from the base64 length, so an oversized image is refused before it is decoded or kept.
    if (Buffer.byteLength(data, 'base64') > IMAGE_MAX_BYTES) throw tooLarge(IMAGE_MAX_BYTES);
    return inlineImageOf(data);
  }
  return downloadImage(url, options);
}

/** The image at `url` as base64 data. Its MIME type comes from its bytes, not from the reply headers. */
export async function downloadImage(url: string, options: DownloadOptions = {}): Promise<InlineImage> {
  const limit = Math.min(IMAGE_MAX_BYTES, options.maxBytes ?? IMAGE_MAX_BYTES);
  let current = url;
  for (let redirects = 0; ; redirects++) {
    let parsed: URL;
    try {
      parsed = new URL(current);
    } catch {
      throw new Error('Image URL is not a valid URL.');
    }
    if (parsed.protocol !== 'https:') throw new Error('Image URL must start with https://.');

    const check = await validatePublicHttpUrl(current, { resolver: options.resolver });
    if (!check.allowed) throw new Error(`Image URL refused: ${check.reason}`);

    const response = await requestOnce(current, check.addresses, options.signal);
    const status = response.statusCode ?? 0;
    if (REDIRECT_STATUSES.has(status)) {
      response.resume();
      if (redirects >= IMAGE_MAX_REDIRECTS) {
        throw new Error(`Image download followed more than ${IMAGE_MAX_REDIRECTS} redirects.`);
      }
      const location = response.headers.location;
      if (!location) throw new Error('Image download redirect has no Location header.');
      try {
        current = new URL(location, current).toString();
      } catch {
        throw new Error('Image download redirect has an invalid Location header.');
      }
      continue;
    }
    if (status !== 200) {
      response.resume();
      throw new Error(`Image download failed with HTTP ${status}.`);
    }

    const bytes = await readBounded(response, limit);
    const format = rasterFormatOf(bytes);
    if (!format) throw new Error('Image response is not a png, jpeg, gif or webp image.');
    return { data: bytes.toString('base64'), mimeType: MIME_BY_RASTER_FORMAT[format] };
  }
}
