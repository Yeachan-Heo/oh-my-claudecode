/**
 * Nostr primitives: BIP-340 Schnorr signatures for event ids (secp256k1, BigInt arithmetic, since node:crypto has no
 * Schnorr), NIP-04 direct-message encryption (ECDH on secp256k1 through node:crypto, AES-256-CBC), and event ids and
 * signature checks. This is not constant-time; it signs only with keys the owner configures locally.
 */

import { createCipheriv, createDecipheriv, createECDH, createHash, randomBytes } from "node:crypto";

const P = BigInt("0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2F");
const N = BigInt("0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141");
const G: Point = {
  x: BigInt("0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798"),
  y: BigInt("0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8"),
};

type Point = { x: bigint; y: bigint } | null;

function mod(a: bigint, m: bigint = P): bigint {
  const r = a % m;
  return r < 0n ? r + m : r;
}

function powMod(base: bigint, exponent: bigint, m: bigint): bigint {
  let result = 1n;
  let b = mod(base, m);
  let e = exponent;
  while (e > 0n) {
    if (e & 1n) result = (result * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return result;
}

function add(p: Point, q: Point): Point {
  if (p === null) return q;
  if (q === null) return p;
  if (p.x === q.x) {
    if (mod(p.y + q.y) === 0n) return null;
    const s = mod(3n * p.x * p.x * powMod(2n * p.y, P - 2n, P));
    const x = mod(s * s - 2n * p.x);
    return { x, y: mod(s * (p.x - x) - p.y) };
  }
  const s = mod((q.y - p.y) * powMod(q.x - p.x, P - 2n, P));
  const x = mod(s * s - p.x - q.x);
  return { x, y: mod(s * (p.x - x) - p.y) };
}

function multiply(k: bigint, p: Point): Point {
  let result: Point = null;
  let addend = p;
  let scalar = k;
  while (scalar > 0n) {
    if (scalar & 1n) result = add(result, addend);
    addend = add(addend, addend);
    scalar >>= 1n;
  }
  return result;
}

function taggedHash(tag: string, ...parts: Buffer[]): Buffer {
  const tagHash = createHash("sha256").update(tag, "utf-8").digest();
  return createHash("sha256").update(tagHash).update(tagHash).update(Buffer.concat(parts)).digest();
}

function toBigInt(bytes: Buffer): bigint {
  return BigInt(`0x${bytes.toString("hex")}`);
}

function toBytes32(value: bigint): Buffer {
  return Buffer.from(value.toString(16).padStart(64, "0"), "hex");
}

/** The y coordinate with an even value for the x coordinate, or null when x is not on the curve. */
function evenY(x: bigint): bigint | null {
  const c = mod(x * x * x + 7n);
  let y = powMod(c, (P + 1n) / 4n, P);
  if (mod(y * y) !== c) return null;
  if (y % 2n !== 0n) y = P - y;
  return y;
}

/** The 32-byte x-only public key of a 32-byte secret key. */
export function schnorrPublicKey(secretKey: Buffer): Buffer {
  const point = multiply(toBigInt(secretKey), G);
  if (point === null) throw new Error("invalid secret key");
  return toBytes32(point.x);
}

/** BIP-340 signature of a 32-byte message. The aux bytes make the nonce unique; tests fix them to check the vectors. */
export function schnorrSign(message: Buffer, secretKey: Buffer, aux: Buffer = randomBytes(32)): Buffer {
  let d = toBigInt(secretKey);
  if (d <= 0n || d >= N) throw new Error("invalid secret key");
  const point = multiply(d, G);
  if (point === null) throw new Error("invalid secret key");
  if (point.y % 2n !== 0n) d = N - d;
  const px = toBytes32(point.x);
  const auxHash = taggedHash("BIP0340/aux", aux);
  const masked = Buffer.from(toBytes32(d).map((byte, index) => byte ^ auxHash[index]));
  let k = toBigInt(taggedHash("BIP0340/nonce", masked, px, message)) % N;
  if (k === 0n) throw new Error("nonce is zero");
  const r = multiply(k, G);
  if (r === null) throw new Error("nonce point is infinity");
  if (r.y % 2n !== 0n) k = N - k;
  const rx = toBytes32(r.x);
  const e = toBigInt(taggedHash("BIP0340/challenge", rx, px, message)) % N;
  return Buffer.concat([rx, toBytes32((k + e * d) % N)]);
}

/** BIP-340 verification of a signature by an x-only public key. */
export function schnorrVerify(message: Buffer, publicKey: Buffer, signature: Buffer): boolean {
  if (publicKey.length !== 32 || signature.length !== 64) return false;
  const px = toBigInt(publicKey);
  const r = toBigInt(signature.subarray(0, 32));
  const s = toBigInt(signature.subarray(32));
  if (px >= P || r >= P || s >= N) return false;
  const py = evenY(px);
  if (py === null) return false;
  const e = toBigInt(taggedHash("BIP0340/challenge", signature.subarray(0, 32), publicKey, message)) % N;
  const point = add(multiply(s, G), multiply(N - e, { x: px, y: py }));
  return point !== null && point.y % 2n === 0n && point.x === r;
}

/** The shared secret of NIP-04: the x coordinate of the ECDH point of our key and the peer's x-only key. */
function sharedSecret(secretKey: Buffer, peerPublicKey: string): Buffer {
  const ecdh = createECDH("secp256k1");
  ecdh.setPrivateKey(secretKey);
  return ecdh.computeSecret(Buffer.from(`02${peerPublicKey}`, "hex"));
}

export function nip04Encrypt(plaintext: string, secretKey: Buffer, peerPublicKey: string): string {
  const iv = randomBytes(16);
  const cipher = createCipheriv("aes-256-cbc", sharedSecret(secretKey, peerPublicKey), iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf-8"), cipher.final()]);
  return `${encrypted.toString("base64")}?iv=${iv.toString("base64")}`;
}

export function nip04Decrypt(content: string, secretKey: Buffer, peerPublicKey: string): string {
  const match = /^([A-Za-z0-9+/=]+)\?iv=([A-Za-z0-9+/=]+)$/.exec(content);
  if (!match) throw new Error("not a NIP-04 payload");
  const decipher = createDecipheriv(
    "aes-256-cbc",
    sharedSecret(secretKey, peerPublicKey),
    Buffer.from(match[2], "base64"),
  );
  return Buffer.concat([decipher.update(Buffer.from(match[1], "base64")), decipher.final()]).toString("utf-8");
}

export interface NostrEvent {
  id: string;
  pubkey: string;
  created_at: number;
  kind: number;
  tags: string[][];
  content: string;
  sig: string;
}

export function nostrEventId(event: Omit<NostrEvent, "id" | "sig">): string {
  const serialized = JSON.stringify([0, event.pubkey, event.created_at, event.kind, event.tags, event.content]);
  return createHash("sha256").update(serialized, "utf-8").digest("hex");
}

export function signNostrEvent(
  unsigned: Omit<NostrEvent, "id" | "sig" | "pubkey"> & { pubkey?: string },
  secretKey: Buffer,
): NostrEvent {
  const pubkey = schnorrPublicKey(secretKey).toString("hex");
  const base = { ...unsigned, pubkey };
  const id = nostrEventId(base);
  const sig = schnorrSign(Buffer.from(id, "hex"), secretKey).toString("hex");
  return { ...base, id, sig };
}

/** True when the id matches the content and the signature is valid for the author. */
export function verifyNostrEvent(event: NostrEvent): boolean {
  if (nostrEventId(event) !== event.id) return false;
  return schnorrVerify(Buffer.from(event.id, "hex"), Buffer.from(event.pubkey, "hex"), Buffer.from(event.sig, "hex"));
}
