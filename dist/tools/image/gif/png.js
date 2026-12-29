/**
 * PNG codec for the GIF tools. The decoder reads 8-bit, non-interlaced PNG files of every colour type and inflates them
 * with zlib. The encoder writes RGBA with filter 0 on every row. Chunk checksums are checked on read.
 */
import { deflateSync, inflateSync } from 'node:zlib';
const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** The most pixels a decoded PNG may hold (4096 by 4096). The tools also refuse sides over 1024 px. */
const MAX_PIXELS = 4096 * 4096;
const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++)
            c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        table[n] = c >>> 0;
    }
    return table;
})();
/** CRC-32 of the PNG chunk type and data. */
function crc32(bytes) {
    let c = 0xffffffff;
    for (const byte of bytes)
        c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
}
/** The chunks of a PNG file, each checked against its checksum. */
function readChunks(bytes) {
    if (bytes.length < SIGNATURE.length || !bytes.subarray(0, SIGNATURE.length).equals(SIGNATURE)) {
        throw new Error('Not a PNG file.');
    }
    const chunks = [];
    let pos = SIGNATURE.length;
    while (pos < bytes.length) {
        if (pos + 12 > bytes.length)
            throw new Error('PNG file ends inside a chunk.');
        const length = bytes.readUInt32BE(pos);
        const type = bytes.toString('ascii', pos + 4, pos + 8);
        const end = pos + 8 + length;
        if (end + 4 > bytes.length)
            throw new Error(`PNG ${type} chunk runs past the end of the file.`);
        if (crc32(bytes.subarray(pos + 4, end)) !== bytes.readUInt32BE(end)) {
            throw new Error(`PNG ${type} chunk has a bad checksum.`);
        }
        chunks.push({ type, data: bytes.subarray(pos + 8, end) });
        pos = end + 4;
        if (type === 'IEND')
            break;
    }
    return chunks;
}
/** Channels per pixel for each colour type; 8-bit samples only. */
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
function paeth(left, up, upLeft) {
    const p = left + up - upLeft;
    const pa = Math.abs(p - left);
    const pb = Math.abs(p - up);
    const pc = Math.abs(p - upLeft);
    if (pa <= pb && pa <= pc)
        return left;
    return pb <= pc ? up : upLeft;
}
/** Reverses the per-row filters of the inflated data; returns the unfiltered rows, one byte per sample. */
function unfilter(raw, width, height, channels) {
    const stride = width * channels;
    if (raw.length !== height * (stride + 1))
        throw new Error('PNG image data has the wrong length.');
    const out = new Uint8Array(height * stride);
    for (let y = 0; y < height; y++) {
        const filter = raw[y * (stride + 1)];
        const src = y * (stride + 1) + 1;
        const row = y * stride;
        const prev = row - stride;
        for (let x = 0; x < stride; x++) {
            const value = raw[src + x];
            const left = x >= channels ? out[row + x - channels] : 0;
            const up = y > 0 ? out[prev + x] : 0;
            const upLeft = y > 0 && x >= channels ? out[prev + x - channels] : 0;
            let predicted;
            switch (filter) {
                case 0:
                    predicted = 0;
                    break;
                case 1:
                    predicted = left;
                    break;
                case 2:
                    predicted = up;
                    break;
                case 3:
                    predicted = (left + up) >> 1;
                    break;
                case 4:
                    predicted = paeth(left, up, upLeft);
                    break;
                default:
                    throw new Error(`PNG row uses unknown filter ${filter}.`);
            }
            out[row + x] = (value + predicted) & 0xff;
        }
    }
    return out;
}
/** Decodes a PNG file to RGBA. Palette alpha (tRNS) and a colour key on gray or RGB images are applied. */
/** The width and height of a PNG, read from its IHDR chunk without decoding the pixels; null when the bytes are not a PNG. */
export function pngSize(bytes) {
    if (bytes.length < 24 || !Buffer.from(bytes.subarray(0, 8)).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
        return null;
    }
    const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    return { width: view.readUInt32BE(16), height: view.readUInt32BE(20) };
}
export function decodePng(bytes) {
    const chunks = readChunks(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    const header = chunks.find((chunk) => chunk.type === 'IHDR');
    if (!header || header.data.length < 13)
        throw new Error('PNG file has no IHDR chunk.');
    const width = header.data.readUInt32BE(0);
    const height = header.data.readUInt32BE(4);
    const bitDepth = header.data[8];
    const colorType = header.data[9];
    const interlace = header.data[12];
    const channels = CHANNELS[colorType];
    if (channels === undefined)
        throw new Error(`PNG colour type ${colorType} is not supported.`);
    if (bitDepth !== 8)
        throw new Error(`PNG bit depth ${bitDepth} is not supported; use 8 bits.`);
    if (interlace !== 0)
        throw new Error('Interlaced PNG files are not supported.');
    if (width === 0 || height === 0 || width * height > MAX_PIXELS)
        throw new Error('PNG image size is not supported.');
    const idat = Buffer.concat(chunks.filter((chunk) => chunk.type === 'IDAT').map((chunk) => chunk.data));
    const raw = inflateSync(idat, { maxOutputLength: height * (width * channels + 1) });
    const samples = unfilter(raw, width, height, channels);
    const data = new Uint8Array(width * height * 4);
    const palette = chunks.find((chunk) => chunk.type === 'PLTE')?.data;
    const transparency = chunks.find((chunk) => chunk.type === 'tRNS')?.data;
    if (colorType === 3 && !palette)
        throw new Error('PNG palette image has no PLTE chunk.');
    for (let p = 0; p < width * height; p++) {
        const s = p * channels;
        const d = p * 4;
        switch (colorType) {
            case 0: {
                const key = transparency && transparency.length >= 2 ? transparency.readUInt16BE(0) : -1;
                const gray = samples[s];
                data.set([gray, gray, gray, samples[s] === key ? 0 : 255], d);
                break;
            }
            case 2: {
                const key = transparency && transparency.length >= 6 ? [0, 2, 4].map((o) => transparency.readUInt16BE(o)) : null;
                const r = samples[s];
                const g = samples[s + 1];
                const b = samples[s + 2];
                const keyed = key !== null && r === key[0] && g === key[1] && b === key[2];
                data.set([r, g, b, keyed ? 0 : 255], d);
                break;
            }
            case 3: {
                const index = samples[s];
                if (!palette || index * 3 + 2 >= palette.length)
                    throw new Error('PNG pixel index is outside the palette.');
                const alpha = transparency && index < transparency.length ? transparency[index] : 255;
                data.set([palette[index * 3], palette[index * 3 + 1], palette[index * 3 + 2], alpha], d);
                break;
            }
            case 4: {
                const gray = samples[s];
                data.set([gray, gray, gray, samples[s + 1]], d);
                break;
            }
            default:
                data.set(samples.subarray(s, s + 4), d);
        }
    }
    return { width, height, data };
}
function chunk(type, data) {
    const typed = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    typed.copy(out, 4);
    out.writeUInt32BE(crc32(typed), 8 + data.length);
    return out;
}
/** Encodes RGBA pixels as an 8-bit RGBA PNG with filter 0 on every row. */
export function encodePng(image) {
    const { width, height, data } = image;
    const stride = width * 4;
    const raw = Buffer.alloc((stride + 1) * height);
    for (let y = 0; y < height; y++) {
        raw.set(data.subarray(y * stride, (y + 1) * stride), y * (stride + 1) + 1);
    }
    const header = Buffer.alloc(13);
    header.writeUInt32BE(width, 0);
    header.writeUInt32BE(height, 4);
    header[8] = 8;
    header[9] = 6;
    return Buffer.concat([
        SIGNATURE,
        chunk('IHDR', header),
        chunk('IDAT', deflateSync(raw)),
        chunk('IEND', Buffer.alloc(0)),
    ]);
}
