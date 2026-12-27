import { beforeEach, describe, expect, it, vi } from "vitest";
import { runFfmpeg } from "../telegram-voice.js";

// Records the options of each ffmpeg start and ends it with exit code 0.
const started = vi.hoisted(() => ({ options: [] as Array<Record<string, unknown>> }));

vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  const { EventEmitter } = await import("node:events");
  type Emitter = InstanceType<typeof EventEmitter>;
  return {
    ...actual,
    spawn: (_cmd: string, _args: string[], options: Record<string, unknown>) => {
      started.options.push(options);
      const child = new EventEmitter() as Emitter & { stderr: Emitter & { setEncoding(enc: string): void } };
      child.stderr = Object.assign(new EventEmitter(), { setEncoding: () => {} });
      setImmediate(() => child.emit("close", 0));
      return child;
    },
  };
});

describe("runFfmpeg", () => {
  beforeEach(() => {
    started.options.length = 0;
  });

  it("starts ffmpeg with no console window", async () => {
    await runFfmpeg(["-i", "in.wav", "out.ogg"], {});

    expect(started.options).toHaveLength(1);
    expect(started.options[0]).toMatchObject({ windowsHide: true });
  });
});
