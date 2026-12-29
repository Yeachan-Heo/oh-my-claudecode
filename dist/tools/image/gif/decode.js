/**
 * GIF decoder for gif_frames. It reads GIF87a and GIF89a. Each frame is drawn on a canvas that starts clear: a frame's
 * sub-rectangle is placed at its offset, a pixel with the transparent index keeps what was drawn before, and interlaced
 * rows are put back in order. Disposal method 2 clears the frame's area and 3 restores the canvas from before the frame; 0 and 1 leave the canvas as it is.
 */
import { GIF_MAX_FRAMES, checkSide } from './limits.js';
const truncated = () => new Error('GIF file is truncated.');
class ByteReader {
    bytes;
    pos = 0;
    constructor(bytes) {
        this.bytes = bytes;
    }
    byte() {
        if (this.pos >= this.bytes.length)
            throw truncated();
        return this.bytes[this.pos++];
    }
    u16() {
        const low = this.byte();
        return low | (this.byte() << 8);
    }
    take(count) {
        if (this.pos + count > this.bytes.length)
            throw truncated();
        const part = this.bytes.subarray(this.pos, this.pos + count);
        this.pos += count;
        return part;
    }
    /** The data of a run of sub-blocks, joined, up to the zero block that ends them. */
    subBlocks() {
        const parts = [];
        let size = this.byte();
        while (size !== 0) {
            parts.push(this.take(size));
            size = this.byte();
        }
        const data = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
        let at = 0;
        for (const part of parts) {
            data.set(part, at);
            at += part.length;
        }
        return data;
    }
}
/** LZW-decodes the image data of a frame into palette indices. The data may stop at its end code or at its last byte. */
function lzwDecode(data, minCodeSize, pixelCount) {
    if (minCodeSize < 2 || minCodeSize > 8)
        throw new Error('GIF LZW minimum code size is not supported.');
    const clear = 1 << minCodeSize;
    const end = clear + 1;
    const prefix = new Int32Array(4096).fill(-1);
    const suffix = new Uint8Array(4096);
    const length = new Uint16Array(4096);
    for (let code = 0; code < clear; code++) {
        suffix[code] = code;
        length[code] = 1;
    }
    const out = new Uint8Array(pixelCount);
    let outPos = 0;
    let width = minCodeSize + 1;
    let next = end + 1;
    let previous = -1;
    let bitBuffer = 0;
    let bitCount = 0;
    let pos = 0;
    const readCode = () => {
        while (bitCount < width) {
            if (pos >= data.length)
                return -1;
            bitBuffer |= data[pos++] << bitCount;
            bitCount += 8;
        }
        const code = bitBuffer & ((1 << width) - 1);
        bitBuffer >>>= width;
        bitCount -= width;
        return code;
    };
    const firstOf = (code) => {
        let c = code;
        while (prefix[c] >= 0)
            c = prefix[c];
        return suffix[c];
    };
    const emit = (code) => {
        let c = code;
        for (let k = length[code] - 1; k >= 0; k--) {
            if (outPos + k < out.length)
                out[outPos + k] = suffix[c];
            c = prefix[c];
        }
        outPos += length[code];
    };
    for (;;) {
        const code = readCode();
        if (code < 0 || code === end)
            break;
        if (code === clear) {
            width = minCodeSize + 1;
            next = end + 1;
            previous = -1;
            continue;
        }
        if (previous < 0) {
            if (code >= clear)
                throw new Error('GIF LZW data starts with a bad code.');
            emit(code);
            previous = code;
            continue;
        }
        if (code > next)
            throw new Error('GIF LZW code is out of range.');
        const first = code < next ? firstOf(code) : firstOf(previous);
        if (next < 4096) {
            prefix[next] = previous;
            suffix[next] = first;
            length[next] = length[previous] + 1;
            next++;
        }
        emit(code);
        if (next === 1 << width && width < 12)
            width++;
        previous = code;
    }
    if (outPos < pixelCount)
        throw truncated();
    return out;
}
/** The stored row order of an interlaced frame: every eighth row from 0, then 4, then 2 and 1 in steps of four and two. */
function interlaceOrder(height) {
    const order = [];
    for (const [start, step] of [
        [0, 8],
        [4, 8],
        [2, 4],
        [1, 2],
    ]) {
        for (let y = start; y < height; y += step)
            order.push(y);
    }
    return order;
}
/** Sets the pixels of an area of the canvas to transparent black. */
function clearArea(canvas, width, area) {
    const height = canvas.length / 4 / width;
    for (let y = area.top; y < Math.min(area.top + area.height, height); y++) {
        for (let x = area.left; x < Math.min(area.left + area.width, width); x++) {
            canvas.fill(0, (y * width + x) * 4, (y * width + x) * 4 + 4);
        }
    }
}
/**
 * Decodes every frame of a GIF to RGBA on the logical screen. The side and frame limits of the GIF tools are checked
 * while decoding, before the canvas and the frames are allocated from sizes the file gives.
 */
export function decodeGif(bytes) {
    const head = Buffer.from(bytes.subarray(0, 6)).toString('ascii');
    if (head !== 'GIF87a' && head !== 'GIF89a')
        throw new Error('Not a GIF file.');
    const reader = new ByteReader(bytes);
    reader.pos = 6;
    const width = reader.u16();
    const height = reader.u16();
    const screenPacked = reader.byte();
    reader.byte(); // background colour index
    reader.byte(); // pixel aspect ratio
    if (width === 0 || height === 0)
        throw new Error('GIF logical screen is empty.');
    checkSide(width, height);
    const globalTable = screenPacked & 0x80 ? reader.take(3 * (1 << ((screenPacked & 7) + 1))) : undefined;
    const canvas = new Uint8Array(width * height * 4);
    const frames = [];
    let delayMs = 0;
    let transparent = -1;
    let disposal = 0;
    let previousDisposal = 0;
    let previousArea = { left: 0, top: 0, width: 0, height: 0 };
    let restoreTo = null;
    for (;;) {
        const block = reader.byte();
        if (block === 0x3b)
            break;
        if (block === 0x21) {
            const label = reader.byte();
            const data = reader.subBlocks();
            if (label === 0xf9 && data.length >= 4) {
                delayMs = (data[1] | (data[2] << 8)) * 10;
                transparent = data[0] & 1 ? data[3] : -1;
                disposal = (data[0] >> 2) & 7;
            }
            continue;
        }
        if (block !== 0x2c)
            throw new Error(`GIF has an unknown block at byte ${reader.pos - 1}.`);
        if (frames.length === GIF_MAX_FRAMES) {
            throw new Error(`A GIF has 2-16 frames; this one has ${GIF_MAX_FRAMES + 1} or more.`);
        }
        const left = reader.u16();
        const top = reader.u16();
        const frameWidth = reader.u16();
        const frameHeight = reader.u16();
        checkSide(frameWidth, frameHeight);
        const framePacked = reader.byte();
        const table = framePacked & 0x80 ? reader.take(3 * (1 << ((framePacked & 7) + 1))) : globalTable;
        if (!table)
            throw new Error('GIF frame has no colour table.');
        const minCodeSize = reader.byte();
        const indices = lzwDecode(reader.subBlocks(), minCodeSize, frameWidth * frameHeight);
        // The previous frame's disposal comes first: 2 clears its area, 3 restores the canvas from before it.
        if (previousDisposal === 2)
            clearArea(canvas, width, previousArea);
        if (previousDisposal === 3 && restoreTo !== null)
            canvas.set(restoreTo);
        restoreTo = disposal === 3 ? canvas.slice() : null;
        previousDisposal = disposal;
        previousArea = { left, top, width: frameWidth, height: frameHeight };
        const rowOrder = framePacked & 0x40 ? interlaceOrder(frameHeight) : null;
        for (let row = 0; row < frameHeight; row++) {
            const y = top + (rowOrder ? rowOrder[row] : row);
            if (y >= height)
                continue;
            for (let col = 0; col < frameWidth; col++) {
                const x = left + col;
                if (x >= width)
                    continue;
                const index = indices[row * frameWidth + col];
                if (index === transparent)
                    continue;
                if (index * 3 + 2 >= table.length)
                    throw new Error('GIF pixel index is outside the colour table.');
                canvas.set([table[index * 3], table[index * 3 + 1], table[index * 3 + 2], 255], (y * width + x) * 4);
            }
        }
        frames.push({ image: { width, height, data: canvas.slice() }, delayMs });
        delayMs = 0;
        transparent = -1;
        disposal = 0;
    }
    return { width, height, frames };
}
