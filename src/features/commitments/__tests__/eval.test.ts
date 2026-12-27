import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { evaluate, loadSamples, type EvalSample } from "../eval.js";
import { CommitmentError } from "../store.js";

const fixture = fileURLToPath(new URL("./fixtures/eval-samples.json", import.meta.url));

describe("follow-through eval", () => {
  it("scores the four recorded samples by hand-counted precision and recall", () => {
    const report = evaluate(loadSamples(readFileSync(fixture, "utf8")));
    expect(report).toEqual({
      samples: 4,
      invalidAnswers: 0,
      expected: 4,
      predicted: 4,
      truePositives: 3,
      precision: 0.75,
      recall: 0.75,
    });
  });

  it("counts an answer that fails the answer check as invalid and proposes nothing from it", () => {
    const sample: EvalSample = {
      messages: [{ source: "tg:1:42", sender: "42", fromOwner: true, text: "wyślę", ts: "t" }],
      modelOutput: "no json here",
      expected: ["tg:1:42"],
    };
    expect(evaluate([sample])).toMatchObject({ invalidAnswers: 1, predicted: 0, truePositives: 0, recall: 0, precision: null });
  });

  it("returns null ratios when there is nothing to divide by", () => {
    expect(evaluate([])).toMatchObject({ samples: 0, precision: null, recall: null });
  });

  it("refuses a samples file without a samples array or with a sample missing a field", () => {
    expect(() => loadSamples('{"items":[]}')).toThrow(CommitmentError);
    expect(() => loadSamples('{"samples":[{"messages":[],"expected":[]}]}')).toThrow(CommitmentError);
  });
});
