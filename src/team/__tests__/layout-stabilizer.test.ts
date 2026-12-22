import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const tmuxExecAsyncMock = vi.hoisted(() => vi.fn());
const tmuxCmdAsyncMock = vi.hoisted(() => vi.fn());

vi.mock("../../cli/tmux-utils.js", () => ({
  tmuxExecAsync: tmuxExecAsyncMock,
  tmuxCmdAsync: tmuxCmdAsyncMock,
}));

import { LayoutStabilizer } from "../layout-stabilizer.js";

describe("LayoutStabilizer.flush", () => {
  let releaseFirstCall: () => void = () => {};
  let stabilizer: LayoutStabilizer | null = null;

  beforeEach(() => {
    tmuxCmdAsyncMock.mockReset();
    tmuxCmdAsyncMock.mockResolvedValue({ stdout: "120\n", stderr: "" });

    // The first tmux call of the first layout run blocks until released,
    // so a second flush() arrives while that run is still in flight.
    let blockFirstCall = true;
    const firstCallGate = new Promise<void>((resolve) => {
      releaseFirstCall = resolve;
    });
    tmuxExecAsyncMock.mockReset();
    tmuxExecAsyncMock.mockImplementation(async () => {
      if (blockFirstCall) {
        blockFirstCall = false;
        await firstCallGate;
      }
      return { stdout: "", stderr: "" };
    });
  });

  afterEach(() => {
    stabilizer?.dispose();
    stabilizer = null;
  });

  it("resolves only after a layout queued during an in-flight layout has run", async () => {
    stabilizer = new LayoutStabilizer({
      sessionTarget: "sess:0",
      leaderPaneId: "%1",
      debounceMs: 150,
    });

    const firstRun = stabilizer.flush();
    const queuedFlush = stabilizer.flush();
    releaseFirstCall();

    await queuedFlush;

    const selectPaneCalls = tmuxExecAsyncMock.mock.calls.filter(
      ([args]) => args[0] === "select-pane",
    ).length;
    expect(selectPaneCalls).toBe(2);
    expect(stabilizer.isPending).toBe(false);

    await firstRun;
  });
});
