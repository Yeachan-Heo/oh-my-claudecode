/**
 * Colour reduction for the GIF encoder. The palette holds every colour of the frames when there are at most 256 of
 * them. Otherwise it is built by median cut: the box with the most colours is split at the weighted median of its
 * widest channel until there are 256 boxes, and each box gives the average colour of its pixels.
 */
export const MAX_PALETTE_COLORS = 256;
/** The RGB bytes of an image, alpha composited over white (a GIF has no partial transparency here). */
export function flattenOverWhite(image) {
    const count = image.width * image.height;
    const rgb = new Uint8Array(count * 3);
    for (let p = 0; p < count; p++) {
        const alpha = image.data[p * 4 + 3];
        for (let c = 0; c < 3; c++) {
            const value = image.data[p * 4 + c];
            rgb[p * 3 + c] = Math.round((value * alpha + 255 * (255 - alpha)) / 255);
        }
    }
    return rgb;
}
const channelOf = (key, axis) => (key >> (16 - axis * 8)) & 0xff;
/** The channel (0 red, 1 green, 2 blue) with the widest range in the box. */
function widestAxis(box) {
    let best = 0;
    let bestRange = -1;
    for (let axis = 0; axis < 3; axis++) {
        let min = 255;
        let max = 0;
        for (const entry of box) {
            const value = channelOf(entry.key, axis);
            if (value < min)
                min = value;
            if (value > max)
                max = value;
        }
        if (max - min > bestRange) {
            bestRange = max - min;
            best = axis;
        }
    }
    return best;
}
/** The palette (RGB bytes, at most 256 colours) for the frames, given as RGB bytes. */
export function buildPalette(frames) {
    const counts = new Map();
    for (const rgb of frames) {
        for (let i = 0; i < rgb.length; i += 3) {
            const key = (rgb[i] << 16) | (rgb[i + 1] << 8) | rgb[i + 2];
            counts.set(key, (counts.get(key) ?? 0) + 1);
        }
    }
    const boxes = [[...counts].map(([key, count]) => ({ key, count }))];
    while (boxes.length < MAX_PALETTE_COLORS) {
        let target = -1;
        for (let i = 0; i < boxes.length; i++) {
            if (boxes[i].length > 1 && (target < 0 || boxes[i].length > boxes[target].length))
                target = i;
        }
        if (target < 0)
            break;
        const box = boxes[target];
        const axis = widestAxis(box);
        box.sort((a, b) => channelOf(a.key, axis) - channelOf(b.key, axis));
        const total = box.reduce((sum, entry) => sum + entry.count, 0);
        let seen = 0;
        // Falls back to splitting off the last colour only when the dominant colour sorts last: the loop never reaches it.
        let cut = box.length - 1;
        for (let i = 0; i < box.length - 1; i++) {
            seen += box[i].count;
            if (seen * 2 >= total) {
                cut = i + 1;
                break;
            }
        }
        boxes.splice(target, 1, box.slice(0, cut), box.slice(cut));
    }
    const palette = new Uint8Array(boxes.length * 3);
    boxes.forEach((box, index) => {
        let total = 0;
        const sums = [0, 0, 0];
        for (const entry of box) {
            total += entry.count;
            for (let axis = 0; axis < 3; axis++)
                sums[axis] += channelOf(entry.key, axis) * entry.count;
        }
        for (let axis = 0; axis < 3; axis++)
            palette[index * 3 + axis] = Math.round(sums[axis] / total);
    });
    return palette;
}
/**
 * The palette index of every pixel: the exact colour when the palette has it, else the nearest colour by squared RGB
 * distance. `cache` maps a packed colour to its index, so each colour is searched once across the frames.
 */
export function indexPixels(rgb, palette, cache) {
    const entries = palette.length / 3;
    const indices = new Uint8Array(rgb.length / 3);
    for (let p = 0, i = 0; i < rgb.length; i += 3, p++) {
        const key = (rgb[i] << 16) | (rgb[i + 1] << 8) | rgb[i + 2];
        let index = cache.get(key);
        if (index === undefined) {
            index = 0;
            let best = Infinity;
            for (let e = 0; e < entries; e++) {
                const dr = rgb[i] - palette[e * 3];
                const dg = rgb[i + 1] - palette[e * 3 + 1];
                const db = rgb[i + 2] - palette[e * 3 + 2];
                const distance = dr * dr + dg * dg + db * db;
                if (distance < best) {
                    best = distance;
                    index = e;
                }
            }
            cache.set(key, index);
        }
        indices[p] = index;
    }
    return indices;
}
