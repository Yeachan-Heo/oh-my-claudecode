import { describe, it, expect, afterEach, beforeEach } from "vitest";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  NO_PROJECT_REFUSAL,
  classifyMedia,
  fileRefusalText,
  readDocumentKind,
  readMediaKind,
  type MediaKind,
} from "../media-classify.js";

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
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), "omc-media-classify-")));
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

describe("readDocumentKind", () => {
  let dir: string;

  beforeEach(() => {
    dir = realpathSync.native(mkdtempSync(join(tmpdir(), "omc-document-kind-")));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it.each(["notes.txt", "run.log", "readme.md", "table.csv", "data.json", "conf.yaml", "conf.yml", "feed.xml"])(
    "takes valid UTF-8 text named %s, Polish and Japanese characters included",
    (name) => {
      const path = join(dir, name);
      writeFileSync(path, Buffer.from("zażółć 日本語\n", "utf8"));

      expect(readDocumentKind(path, name)).toBe("text");
    },
  );

  it("takes text whatever the case of its extension", () => {
    const path = join(dir, "NOTES.TXT");
    writeFileSync(path, "plain");

    expect(readDocumentKind(path, "NOTES.TXT")).toBe("text");
  });

  it("refuses text with a NUL byte in its first 4096 bytes", () => {
    const path = join(dir, "binary.txt");
    writeFileSync(path, Buffer.from([0x61, 0x00, 0x62]));

    expect(readDocumentKind(path, "binary.txt")).toBeNull();
  });

  it("refuses text that is not valid UTF-8", () => {
    const path = join(dir, "latin.txt");
    writeFileSync(path, Buffer.from([0x61, 0xff, 0x62]));

    expect(readDocumentKind(path, "latin.txt")).toBeNull();
  });

  it("takes an Office file that starts with the zip header", () => {
    const path = join(dir, "deck.pptx");
    writeFileSync(path, Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14]));

    expect(readDocumentKind(path, "deck.pptx")).toBe("office");
  });

  it("refuses an Office name without the zip header, a zip file and an extension on no list", () => {
    const pdfAsDocx = join(dir, "fake.docx");
    writeFileSync(pdfAsDocx, latin1("%PDF-1.7\n"));
    const archive = join(dir, "archive.zip");
    writeFileSync(archive, Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    const script = join(dir, "run.sh");
    writeFileSync(script, "echo hi\n");

    expect(readDocumentKind(pdfAsDocx, "fake.docx")).toBeNull();
    expect(readDocumentKind(archive, "archive.zip")).toBeNull();
    expect(readDocumentKind(script, "run.sh")).toBeNull();
  });
});

describe("fileRefusalText", () => {
  it("gives no text for parts that are not refusals", () => {
    expect(fileRefusalText(["[attachment: omitted]", "[voice] hello", "[attachment: /p/.omc/inbox/1/a.jpg]"])).toBeNull();
    expect(fileRefusalText([])).toBeNull();
  });

  it("gives each refusal once, one line each, with the limit named by its part", () => {
    expect(
      fileRefusalText([
        "[attachment: unavailable]",
        "[attachment: unavailable]",
        "[attachment: type not recognized]",
        "[attachment: skipped: too large (limit 8388608)]",
        "[attachment: skipped: too large (limit 20971520)]",
        "[attachment: skipped 2]",
      ]),
    ).toBe(
      [
        "File not taken: the download failed, please send it again.",
        "File not taken: this type is not supported. Send an image, MP4, PDF, text or Office file.",
        "File not taken: it is larger than 8 MB.",
        "File not taken: it is larger than 20 MB.",
        "Only 5 files per message are taken, 2 left out.",
      ].join("\n"),
    );
  });

  it("names the session without a project folder", () => {
    expect(NO_PROJECT_REFUSAL).toBe("File not taken: this session has no project folder.");
  });
});
