import { describe, expect, it, vi } from "vitest";
import {
  commitDeliveredStartBlocks,
  fitStartBlocks,
} from "../../scripts/lib/start-blocks.mjs";

const joined = (texts) => texts.join("\n");

describe("fitStartBlocks (SessionStart shared block budget)", () => {
  it("delivers the full form when it fits the budget", () => {
    const full = "<block-a>\nfull form\n</block-a>";
    const short = "<block-a>short</block-a>";
    const delivered = fitStartBlocks(
      ["[PROJECT MEMORY] existing"],
      [{ id: "a", full, short, commit: vi.fn() }],
      6000,
    );
    expect(delivered).toEqual([full]);
  });

  it("falls back to the short form when only the short form fits", () => {
    const full = "F".repeat(500);
    const short = "S".repeat(80);
    const delivered = fitStartBlocks(
      [],
      [{ id: "a", full, short, commit: vi.fn() }],
      100,
    );
    expect(delivered).toEqual([short]);
  });

  it("delivers nothing when neither form fits", () => {
    const delivered = fitStartBlocks(
      [],
      [{ id: "a", full: "F".repeat(500), short: "S".repeat(250), commit: vi.fn() }],
      200,
    );
    expect(delivered).toEqual([]);
  });

  it("counts the messages already present, with one separator between texts", () => {
    const messages = ["x".repeat(150)];
    const block = { id: "a", full: "F".repeat(100), short: "S".repeat(20), commit: vi.fn() };
    // 150 + 1 separator + 20 = 171 fits 200, but the 100-char form would make 251.
    const delivered = fitStartBlocks(messages, [block], 200);
    expect(delivered).toEqual(["S".repeat(20)]);
    expect(joined([...messages, ...delivered]).length).toBeLessThanOrEqual(200);
  });

  it("keeps the joined context within the budget for several blocks", () => {
    const messages = ["m".repeat(300)];
    const blocks = [
      { id: "one", full: "1".repeat(900), short: "1".repeat(60), commit: vi.fn() },
      { id: "two", full: "2".repeat(900), short: "2".repeat(60), commit: vi.fn() },
      { id: "three", full: "3".repeat(900), short: "3".repeat(60), commit: vi.fn() },
    ];
    const delivered = fitStartBlocks(messages, blocks, 1000);
    // Each 900-char form overflows 1000 next to the 300-char message; each short form still fits in order.
    expect(delivered).toEqual(["1".repeat(60), "2".repeat(60), "3".repeat(60)]);
    expect(joined([...messages, ...delivered]).length).toBeLessThanOrEqual(1000);
  });

  it("never returns a text for a block that does not fit at all", () => {
    expect(fitStartBlocks([], [{ id: "a", full: "", short: "", commit: vi.fn() }], 10)).toEqual([]);
  });
});

describe("commitDeliveredStartBlocks", () => {
  it("commits only the blocks whose delivered text is in the final context", () => {
    const commitA = vi.fn();
    const commitB = vi.fn();
    const blockA = { id: "a", full: '<a path="/x">\nfull', short: '<a path="/x">s', commit: commitA };
    const blockB = { id: "b", full: "<b>\nfull", short: "<b>s", commit: commitB };
    const delivered = ['<a path="/x">\nfull'];
    commitDeliveredStartBlocks([blockA, blockB], delivered, `intro\n${delivered[0]}`);
    expect(commitA).toHaveBeenCalledTimes(1);
    expect(commitB).not.toHaveBeenCalled();
  });

  it("does not commit a block whose first line was cut from the final context", () => {
    const commit = vi.fn();
    const block = { id: "a", full: '<a path="/x">\nfull', short: '<a path="/x">s', commit };
    commitDeliveredStartBlocks([block], ['<a path="/x">\nfull'], "unrelated context");
    expect(commit).not.toHaveBeenCalled();
  });

  it("does not commit a block whose text was cut after its first line", () => {
    const commit = vi.fn();
    const block = { id: "a", full: '<a path="/x">\nfull', short: '<a path="/x">s', commit };
    commitDeliveredStartBlocks([block], ['<a path="/x">\nfull'], '<a path="/x">\nfu');
    expect(commit).not.toHaveBeenCalled();
  });

  it("does not commit a block whose headline survives but whose tail was cut from the final context", () => {
    const commit = vi.fn();
    const full = '<a path="/x">\nfirst line\nlast line\n</a>';
    const block = { id: "a", full, short: '<a path="/x">s', commit };
    const cutContext = '<a path="/x">\nfirst line\n...[truncated to preserve SessionStart context budget]';
    commitDeliveredStartBlocks([block], [full], `intro\n${cutContext}`);
    expect(commit).not.toHaveBeenCalled();
  });

  it("commits the short form when the short form is wholly in the final context", () => {
    const commit = vi.fn();
    const short = '<a path="/x">s';
    const block = { id: "a", full: '<a path="/x">\nfull', short, commit };
    commitDeliveredStartBlocks([block], [short], `intro\n${short}`);
    expect(commit).toHaveBeenCalledWith(short);
  });
});
