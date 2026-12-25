// Colour clustering for the design-extract skill: CIEDE2000 distance, a merge of
// near-duplicates (delta E below 2) and k-means++ seeding (k = 8 by default).
//
// Input is computed-style colours (#rgb, #rrggbb, rgb() or rgba(), channels 0-255),
// for example collected from a browser MCP. Translucent colours (alpha below 1) are
// skipped and counted, because a transparent background would otherwise read as black.
// Clusters are inferred from computed styles, not declared in code, so each one
// carries confidence 0.6.
//
// The CIEDE2000 formulas follow Sharma, Wu and Dalal (2005) as published by the
// authors. The reference pair in the tests comes from that paper.

import console from 'node:console';
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { assertWriteInside } from './lib/atomic-write.mjs';
import { hardenWindowsExeSearch } from './lib/windows-search.mjs';

hardenWindowsExeSearch();

const DEFAULT_K = 8;
const DUPLICATE_DELTA_E = 2;
const COMPUTED_CONFIDENCE = 0.6;
const MAX_ITERATIONS = 100;
const SEED = 0x5eed;
const D65 = [95.047, 100, 108.883];

const rad = (degrees) => (degrees * Math.PI) / 180;
const degrees = (radians) => (radians * 180) / Math.PI;

function hueAngle(b, a) {
  if (a === 0 && b === 0) return 0;
  const h = degrees(Math.atan2(b, a));
  return h >= 0 ? h : h + 360;
}

export function ciede2000(lab1, lab2) {
  const [L1, a1, b1] = lab1;
  const [L2, a2, b2] = lab2;
  const C1 = Math.hypot(a1, b1);
  const C2 = Math.hypot(a2, b2);
  const Cbar = (C1 + C2) / 2;
  const G = 0.5 * (1 - Math.sqrt(Cbar ** 7 / (Cbar ** 7 + 25 ** 7)));
  const a1p = (1 + G) * a1;
  const a2p = (1 + G) * a2;
  const C1p = Math.hypot(a1p, b1);
  const C2p = Math.hypot(a2p, b2);
  const h1p = hueAngle(b1, a1p);
  const h2p = hueAngle(b2, a2p);
  const chromaProduct = C1p * C2p;

  const dLp = L2 - L1;
  const dCp = C2p - C1p;
  let dhp = 0;
  if (chromaProduct !== 0) {
    dhp = h2p - h1p;
    if (dhp > 180) dhp -= 360;
    else if (dhp < -180) dhp += 360;
  }
  const dHp = 2 * Math.sqrt(chromaProduct) * Math.sin(rad(dhp) / 2);

  const Lbarp = (L1 + L2) / 2;
  const Cbarp = (C1p + C2p) / 2;
  let hbarp = h1p + h2p;
  if (chromaProduct !== 0) {
    if (Math.abs(h1p - h2p) <= 180) hbarp = (h1p + h2p) / 2;
    else hbarp = h1p + h2p < 360 ? (h1p + h2p + 360) / 2 : (h1p + h2p - 360) / 2;
  }
  const T = 1
    - 0.17 * Math.cos(rad(hbarp - 30))
    + 0.24 * Math.cos(rad(2 * hbarp))
    + 0.32 * Math.cos(rad(3 * hbarp + 6))
    - 0.2 * Math.cos(rad(4 * hbarp - 63));
  const dTheta = 30 * Math.exp(-(((hbarp - 275) / 25) ** 2));
  const RC = 2 * Math.sqrt(Cbarp ** 7 / (Cbarp ** 7 + 25 ** 7));
  const SL = 1 + (0.015 * (Lbarp - 50) ** 2) / Math.sqrt(20 + (Lbarp - 50) ** 2);
  const SC = 1 + 0.045 * Cbarp;
  const SH = 1 + 0.015 * Cbarp * T;
  const RT = -Math.sin(rad(2 * dTheta)) * RC;

  const termL = dLp / SL;
  const termC = dCp / SC;
  const termH = dHp / SH;
  return Math.sqrt(termL ** 2 + termC ** 2 + termH ** 2 + RT * termC * termH);
}

function srgbToLinear(channel) {
  const v = channel / 255;
  return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

function linearToSrgb(value) {
  const c = value <= 0.0031308 ? 12.92 * value : 1.055 * value ** (1 / 2.4) - 0.055;
  return Math.round(Math.min(1, Math.max(0, c)) * 255);
}

export function rgbToLab([r, g, b]) {
  const R = srgbToLinear(r);
  const G = srgbToLinear(g);
  const B = srgbToLinear(b);
  const X = (0.4124564 * R + 0.3575761 * G + 0.1804375 * B) * 100;
  const Y = (0.2126729 * R + 0.7151522 * G + 0.072175 * B) * 100;
  const Z = (0.0193339 * R + 0.119192 * G + 0.9503041 * B) * 100;
  const f = (t) => (t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116);
  const fx = f(X / D65[0]);
  const fy = f(Y / D65[1]);
  const fz = f(Z / D65[2]);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

export function labToRgb([L, a, b]) {
  const fy = (L + 16) / 116;
  const fx = fy + a / 500;
  const fz = fy - b / 200;
  const finv = (t) => (t > 6 / 29 ? t ** 3 : (116 * t - 16) / (24389 / 27));
  const X = (finv(fx) * D65[0]) / 100;
  const Y = finv(fy) * D65[1] / 100;
  const Z = (finv(fz) * D65[2]) / 100;
  const R = 3.2404542 * X - 1.5371385 * Y - 0.4985314 * Z;
  const G = -0.969266 * X + 1.8760108 * Y + 0.041556 * Z;
  const B = 0.0556434 * X - 0.2040259 * Y + 1.0572252 * Z;
  return [linearToSrgb(R), linearToSrgb(G), linearToSrgb(B)];
}

export function parseColour(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  const hex = /^#([\da-f]{3}|[\da-f]{6})$/i.exec(text);
  if (hex) {
    const digits = hex[1].length === 3 ? [...hex[1]].map((c) => c + c).join('') : hex[1];
    return [0, 2, 4].map((i) => Number.parseInt(digits.slice(i, i + 2), 16));
  }
  const rgb = /^rgba?\(\s*(\d{1,3})\s*[, ]\s*(\d{1,3})\s*[, ]\s*(\d{1,3})\s*(?:[,/]\s*([\d.]+)(%?)\s*)?\)$/i.exec(text);
  if (!rgb) return null;
  const channels = rgb.slice(1, 4).map(Number);
  if (!channels.every((n) => n <= 255)) return null;
  const alpha = rgb[4] === undefined ? 1 : Number(rgb[4]) / (rgb[5] ? 100 : 1);
  return alpha >= 1 ? channels : null;
}

const toHex = ([r, g, b]) => `#${[r, g, b].map((n) => n.toString(16).padStart(2, '0')).join('')}`;

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function nearest(lab, centroids) {
  let best = 0;
  let bestDistance = Infinity;
  centroids.forEach((centroid, index) => {
    const distance = ciede2000(lab, centroid);
    if (distance < bestDistance) {
      best = index;
      bestDistance = distance;
    }
  });
  return best;
}

function meanLab(points) {
  const sum = [0, 0, 0];
  for (const point of points) {
    for (let i = 0; i < 3; i += 1) sum[i] += point.lab[i];
  }
  return sum.map((value) => value / points.length);
}

function seedCentroids(points, k, random) {
  const centroids = [points[Math.floor(random() * points.length)].lab];
  while (centroids.length < k) {
    const squared = points.map((point) => {
      const distance = Math.min(...centroids.map((centroid) => ciede2000(point.lab, centroid)));
      return distance * distance;
    });
    const total = squared.reduce((sum, value) => sum + value, 0);
    if (total === 0) break;
    let threshold = random() * total;
    let chosen = 0;
    for (; chosen < points.length - 1; chosen += 1) {
      threshold -= squared[chosen];
      if (threshold <= 0) break;
    }
    centroids.push(points[chosen].lab);
  }
  return centroids;
}

export function clusterColors(values, { k = DEFAULT_K } = {}) {
  if (!Number.isInteger(k) || k < 1) throw new Error('k must be a positive integer');
  let skipped = 0;
  const unique = [];
  for (const value of values) {
    const rgb = parseColour(value);
    if (!rgb) {
      skipped += 1;
      continue;
    }
    const lab = rgbToLab(rgb);
    const twin = unique.find((point) => ciede2000(point.lab, lab) < DUPLICATE_DELTA_E);
    if (twin) twin.members += 1;
    else unique.push({ rgb, lab, members: 1 });
  }

  let clusters = [];
  if (unique.length > 0) {
    const random = mulberry32(SEED);
    let centroids = seedCentroids(unique, Math.min(k, unique.length), random);
    let assignment = [];
    for (let iteration = 0; iteration < MAX_ITERATIONS; iteration += 1) {
      const next = unique.map((point) => nearest(point.lab, centroids));
      if (next.every((index, i) => index === assignment[i])) break;
      assignment = next;
      centroids = centroids.map((centroid, index) => {
        const members = unique.filter((_, i) => assignment[i] === index);
        return members.length === 0 ? centroid : meanLab(members);
      });
    }
    for (let index = 0; index < centroids.length; index += 1) {
      const members = unique.filter((_, i) => assignment[i] === index);
      if (members.length === 0) continue;
      clusters.push({
        hex: toHex(labToRgb(centroids[index])),
        members: members.reduce((sum, point) => sum + point.members, 0),
        confidence: COMPUTED_CONFIDENCE,
      });
    }
    clusters = clusters.sort((a, b) => b.members - a.members || (a.hex < b.hex ? -1 : a.hex > b.hex ? 1 : 0));
  }

  return {
    method: 'ciede2000-kmeans++',
    k,
    duplicateDeltaE: DUPLICATE_DELTA_E,
    input: values.length,
    skipped,
    clusters,
  };
}

function valuesOf(json) {
  const list = Array.isArray(json) ? json : Array.isArray(json?.colors) ? json.colors : null;
  if (!list) throw new Error('input must be a JSON array of colours or an object with a colors array');
  return list.map((item) => (typeof item === 'string' ? item : item && typeof item === 'object' ? item.value : undefined));
}

// Refuses a path that is a link: writeFileSync would follow it and write outside the output folder.
function refuseLinkAt(path) {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  if (stat.isSymbolicLink()) throw new Error(`refusing to write ${path}: it is a link`);
}

function main(argv) {
  const { values } = parseArgs({
    args: argv,
    options: { in: { type: 'string' }, out: { type: 'string' }, k: { type: 'string', default: String(DEFAULT_K) } },
  });
  if (!values.in || !values.out) throw new Error('usage: cluster-colors.mjs --in <colors.json> --out <clusters.json> [--k 8]');
  const result = clusterColors(valuesOf(JSON.parse(readFileSync(values.in, 'utf8'))), { k: Number(values.k) });
  const out = resolve(values.out);
  const outRoot = dirname(out);
  // The folder of the output file is the output folder. Both checks run before the first write; nothing is written before them.
  mkdirSync(outRoot, { recursive: true });
  assertWriteInside(outRoot, out);
  refuseLinkAt(out);
  writeFileSync(out, `${JSON.stringify(result, null, 2)}\n`);
  console.log(`colours: ${result.input}, skipped: ${result.skipped}, clusters: ${result.clusters.length}`);
}

const isMain = (() => {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();
if (isMain) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`cluster-colors: ${error.message}`);
    process.exitCode = 1;
  }
}
