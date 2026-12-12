import { describe, expect, it } from "vitest";
import { execFileSync } from "child_process";
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  truncateSync,
} from "fs";
import { join } from "path";
import { tmpdir } from "os";
import {
  PAYLOAD_CRITICAL_BYTES,
  PAYLOAD_WARNING_BYTES,
  createPayloadEstimate,
  estimatePayloadFromTranscriptPath,
  formatPayloadEstimateLabel,
} from "../../hud/payload-estimate.js";

function writeJsonl(path: string, lines: string[]): void {
  writeFileSync(path, `${lines.join("\n")}\n`);
}

describe("HUD payload estimate", () => {
  it("formats approximate MB labels without claiming exact bytes", () => {
    expect(formatPayloadEstimateLabel(22_400_000)).toBe(
      "payload est ~22 MB / 32 MB",
    );
    expect(formatPayloadEstimateLabel(1_500_000)).toBe(
      "payload est ~1.5 MB / 32 MB",
    );
  });

  it("classifies warning and critical thresholds at 22MB and 26MB", () => {
    expect(createPayloadEstimate(PAYLOAD_WARNING_BYTES - 1)?.pressure).toBe(
      "normal",
    );
    expect(createPayloadEstimate(PAYLOAD_WARNING_BYTES)?.pressure).toBe(
      "warning",
    );
    expect(createPayloadEstimate(PAYLOAD_CRITICAL_BYTES)?.pressure).toBe(
      "critical",
    );
  });

  it("estimates from available transcript file size and ignores missing files", () => {
    const dir = mkdtempSync(join(tmpdir(), "omc-payload-est-"));
    try {
      const transcriptPath = join(dir, "transcript.jsonl");
      writeFileSync(transcriptPath, "");
      truncateSync(transcriptPath, PAYLOAD_WARNING_BYTES);

      expect(estimatePayloadFromTranscriptPath(transcriptPath)).toMatchObject({
        estimatedBytes: PAYLOAD_WARNING_BYTES,
        pressure: "warning",
      });
      expect(
        estimatePayloadFromTranscriptPath(join(dir, "missing.jsonl")),
      ).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses whole transcript size when no compact boundary exists", () => {
    const dir = mkdtempSync(join(tmpdir(), "omc-payload-est-"));
    try {
      const transcriptPath = join(dir, "transcript.jsonl");
      writeJsonl(transcriptPath, [
        JSON.stringify({ type: "message", content: "before" }),
        JSON.stringify({ type: "message", content: "after" }),
      ]);

      expect(
        estimatePayloadFromTranscriptPath(transcriptPath)?.estimatedBytes,
      ).toBe(readFileSync(transcriptPath).length);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("excludes Claude Code local API request records from payload estimates", () => {
    const dir = mkdtempSync(join(tmpdir(), "omc-payload-est-"));
    try {
      const transcriptPath = join(dir, "transcript.jsonl");
      const liveLine = JSON.stringify({ type: "message", content: "live" });
      writeJsonl(transcriptPath, [
        JSON.stringify({
          type: "api-request",
          params: "x".repeat(PAYLOAD_WARNING_BYTES),
        }),
        JSON.stringify({ type: "api-request-blob", blob: "local" }),
        JSON.stringify({ type: "api-request-shape", shape: "local" }),
        liveLine,
      ]);

      expect(estimatePayloadFromTranscriptPath(transcriptPath)).toMatchObject({
        estimatedBytes: Buffer.byteLength(`${liveLine}\n`),
        pressure: "normal",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("counts ordinary transcript content that quotes the local-record prefix", () => {
    const dir = mkdtempSync(join(tmpdir(), "omc-payload-est-"));
    try {
      const transcriptPath = join(dir, "transcript.jsonl");
      const quotedLine = JSON.stringify({
        type: "message",
        content: 'quoted text: {"type":"api-request',
      });
      writeJsonl(transcriptPath, [quotedLine]);

      expect(
        estimatePayloadFromTranscriptPath(transcriptPath)?.estimatedBytes,
      ).toBe(Buffer.byteLength(`${quotedLine}\n`));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("excludes local API request records only after the latest compact boundary", () => {
    const dir = mkdtempSync(join(tmpdir(), "omc-payload-est-"));
    try {
      const transcriptPath = join(dir, "transcript.jsonl");
      const liveLine = JSON.stringify({ type: "message", content: "live" });
      writeFileSync(
        transcriptPath,
        `${JSON.stringify({ type: "message", content: "old" })}\n` +
          `${JSON.stringify({ type: "compact_boundary" })}\n` +
          `${JSON.stringify({ type: "api-request", params: "local" })}\n` +
          `${liveLine}\n` +
          JSON.stringify({ type: "api-request-blob", blob: "local" }),
      );

      expect(
        estimatePayloadFromTranscriptPath(transcriptPath)?.estimatedBytes,
      ).toBe(Buffer.byteLength(`${liveLine}\n`));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not treat message content mentioning compact_boundary as a boundary", () => {
    const dir = mkdtempSync(join(tmpdir(), "omc-payload-est-"));
    try {
      const transcriptPath = join(dir, "transcript.jsonl");
      writeJsonl(transcriptPath, [
        JSON.stringify({
          type: "message",
          content: "literal compact_boundary text",
        }),
        JSON.stringify({ type: "message", content: "after" }),
      ]);

      expect(
        estimatePayloadFromTranscriptPath(transcriptPath)?.estimatedBytes,
      ).toBe(readFileSync(transcriptPath).length);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("markers at the start of the last 64 KiB chunk", () => {
    const padding = 64 * 1024 - 'compact_boundary"}\n'.length;
    const boundary = `${JSON.stringify({ type: "compact_boundary" })}\n`;
    const message = (delta: number) =>
      JSON.stringify({
        type: "user",
        text: "quick compact_boundary" + " ".repeat(padding + delta),
      }) + "\n";

    // A synchronous scan that stops making progress also blocks Vitest's timer.
    function estimateInChild(transcript: string): number {
      const dir = mkdtempSync(join(tmpdir(), "omc-payload-est-"));
      try {
        const path = join(dir, "transcript.jsonl");
        writeFileSync(path, transcript);
        const output = execFileSync(
          process.execPath,
          [
            "--import",
            "tsx",
            "--input-type=module",
            "-e",
            `import { estimatePayloadFromTranscriptPath } from "./src/hud/payload-estimate.ts";
             console.log(estimatePayloadFromTranscriptPath(process.argv[1])?.estimatedBytes);`,
            path,
          ],
          { encoding: "utf8", timeout: 10_000 },
        );
        return Number(output);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    it.each([-1, 0, 1])(
      "counts the whole message with padding delta %i",
      (delta) => {
        const text = message(delta);
        expect(estimateInChild(text)).toBe(Buffer.byteLength(text));
      },
    );

    it("accepts a real boundary at chunk offset zero", () => {
      const live = '{"type":"user","text":"live"}'.padEnd(padding - 1) + "\n";
      expect(estimateInChild(boundary + live)).toBe(Buffer.byteLength(live));
    });

    it("searches earlier chunks after rejecting a message at offset zero", () => {
      const live = message(0);
      expect(estimateInChild(boundary + live)).toBe(Buffer.byteLength(live));
    });
  });

  it("subtracts bytes before and including the last compact boundary", () => {
    const dir = mkdtempSync(join(tmpdir(), "omc-payload-est-"));
    try {
      const transcriptPath = join(dir, "transcript.jsonl");
      const liveEpoch = `${JSON.stringify({ type: "message", content: "live" })}\n`;
      writeFileSync(
        transcriptPath,
        `${JSON.stringify({ type: "message", content: "old" })}\n` +
          `${JSON.stringify({ type: "compact_boundary" })}\n` +
          liveEpoch,
      );

      expect(
        estimatePayloadFromTranscriptPath(transcriptPath)?.estimatedBytes,
      ).toBe(Buffer.byteLength(liveEpoch));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses the latest compact boundary when multiple boundaries exist", () => {
    const dir = mkdtempSync(join(tmpdir(), "omc-payload-est-"));
    try {
      const transcriptPath = join(dir, "transcript.jsonl");
      const liveEpoch = `${JSON.stringify({ type: "message", content: "latest" })}\n`;
      writeFileSync(
        transcriptPath,
        `${JSON.stringify({ type: "message", content: "old" })}\n` +
          `${JSON.stringify({ type: "compact_boundary" })}\n` +
          `${JSON.stringify({ type: "message", content: "middle" })}\n` +
          `${JSON.stringify({ type: "compact_boundary" })}\n` +
          liveEpoch,
      );

      expect(
        estimatePayloadFromTranscriptPath(transcriptPath)?.estimatedBytes,
      ).toBe(Buffer.byteLength(liveEpoch));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not throw on malformed JSONL lines while finding boundaries", () => {
    const dir = mkdtempSync(join(tmpdir(), "omc-payload-est-"));
    try {
      const transcriptPath = join(dir, "transcript.jsonl");
      const liveEpoch = `{malformed after boundary}\n`;
      writeFileSync(
        transcriptPath,
        `{malformed before compact_boundary}\n` +
          `${JSON.stringify({ type: "compact_boundary" })}\n` +
          liveEpoch,
      );

      expect(() =>
        estimatePayloadFromTranscriptPath(transcriptPath),
      ).not.toThrow();
      expect(
        estimatePayloadFromTranscriptPath(transcriptPath)?.estimatedBytes,
      ).toBe(Buffer.byteLength(liveEpoch));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
