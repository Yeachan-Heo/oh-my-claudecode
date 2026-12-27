import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyMedia, readMediaKind, type MediaKind } from "../media-classify.js";

const latin1 = (text: string) => Buffer.from(text, "latin1");

const SIGNATURES: Array<[MediaKind, Buffer]> = [
  ["png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00])],
  ["jpeg", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])],
  ["gif", latin1("GIF89a\x01\x00")],
  ["gif", latin1("GIF87a\x01\x00")],
  ["webp", latin1("RIFF\x24\x00\x00\x00WEBPVP8 ")],
  ["wav", latin1("RIFF\x24\x00\x00\x00WAVEfmt ")],
  ["mp4", latin1("\x00\x00\x00\x18ftypisom")],
  ["ogg", latin1("OggS\x00\x02")],
  ["pdf", latin1("%PDF-1.7\n")],
];

describe("classifyMedia", () => {
  it.each(SIGNATURES)("recognises %s by its leading bytes", (kind, head) => {
    expect(classifyMedia(head)).toBe(kind);
  });

  it("refuses a Windows executable header under any name", () => {
    expect(classifyMedia(Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]))).toBeNull();
  });

  it("refuses empty input and a signature cut short", () => {
    expect(classifyMedia(Buffer.alloc(0))).toBeNull();
    expect(classifyMedia(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a]))).toBeNull();
  });

  it("does not take a RIFF container for webp or wav without the form type", () => {
    expect(classifyMedia(latin1("RIFF\x24\x00\x00\x00AVI LIST"))).toBeNull();
  });

  it("does not take an ftyp box without the brand position for mp4", () => {
    expect(classifyMedia(latin1("\x00\x00\x00\x18moov"))).toBeNull();
  });
});

describe("readMediaKind", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "omc-media-classify-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads the kind from the file's first bytes, whatever its name", () => {
    const path = join(dir, "notes.bin");
    writeFileSync(path, latin1("%PDF-1.4 body"));

    expect(readMediaKind(path)).toBe("pdf");
  });

  it("returns null for an executable renamed to an image", () => {
    const path = join(dir, "a.jpg");
    writeFileSync(path, Buffer.from([0x4d, 0x5a, 0x90, 0x00]));

    expect(readMediaKind(path)).toBeNull();
  });
});
