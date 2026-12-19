import { describe, it, expect } from "vitest";
import { SpendMeter, spendCounted, sumSpend } from "./spend.js";

describe("sumSpend", () => {
  it("returns b unchanged when a is absent", () => {
    const b = { promptTokens: 3, completionTokens: 1 };
    expect(sumSpend(undefined, b)).toBe(b);
  });

  it("adds field by field; cache and cost only when a side carries them; model b's else a's", () => {
    expect(
      sumSpend(
        { promptTokens: 10, completionTokens: 2, cacheReadTokens: 5, actualModel: "m-a" },
        { promptTokens: 1, completionTokens: 1, actualCostUsd: 0.5 },
      ),
    ).toEqual({
      promptTokens: 11,
      completionTokens: 3,
      cacheReadTokens: 5,
      actualModel: "m-a",
      actualCostUsd: 0.5,
    });
    const plain = sumSpend(
      { promptTokens: 1, completionTokens: 1 },
      { promptTokens: 1, completionTokens: 1, actualModel: "m-b" },
    );
    expect(plain).toEqual({ promptTokens: 2, completionTokens: 2, actualModel: "m-b" });
    expect("cacheReadTokens" in plain).toBe(false);
    expect("actualCostUsd" in plain).toBe(false);
  });

  it("an empty model on the later side keeps the earlier model", () => {
    expect(
      sumSpend(
        { promptTokens: 1, completionTokens: 1, actualModel: "m-zz-early" },
        { promptTokens: 2, completionTokens: 2, actualModel: "" },
      ),
    ).toEqual({ promptTokens: 3, completionTokens: 3, actualModel: "m-zz-early" });
  });

  it("an empty model on both sides leaves no model field", () => {
    const both = sumSpend(
      { promptTokens: 1, completionTokens: 1, actualModel: "" },
      { promptTokens: 2, completionTokens: 2, actualModel: "" },
    );
    expect(both).toEqual({ promptTokens: 3, completionTokens: 3 });
    expect("actualModel" in both).toBe(false);
  });
});

describe("spendCounted", () => {
  it("is undefined when no token and no cost was counted", () => {
    expect(spendCounted({ promptTokens: 0, completionTokens: 0, cacheReadTokens: 0 })).toBeUndefined();
  });

  it("keeps a zero-token spend that reports a cost, and drops zero cache fields", () => {
    expect(
      spendCounted({ promptTokens: 0, completionTokens: 0, cacheReadTokens: 0, actualCostUsd: 0 }),
    ).toEqual({ promptTokens: 0, completionTokens: 0, actualCostUsd: 0 });
  });
});

describe("SpendMeter", () => {
  it("reads zero tokens and counts nothing before any reply is added", () => {
    const m = new SpendMeter();
    expect(m.read()).toEqual({ promptTokens: 0, completionTokens: 0 });
    expect(m.counted()).toBeUndefined();
  });

  it("sums every added reply exactly once: tokens, cache, cost; the model is the last one reported", () => {
    const m = new SpendMeter();
    m.add({ promptTokens: 100, completionTokens: 20, cacheReadTokens: 50, actualModel: "opus", actualCostUsd: 0.25 });
    m.add({ promptTokens: 10, completionTokens: 2, cacheCreationTokens: 7, actualCostUsd: 0.5 });
    m.add({ promptTokens: 1, completionTokens: 1, actualModel: "sonnet" });
    const expected = {
      promptTokens: 111,
      completionTokens: 23,
      cacheReadTokens: 50,
      cacheCreationTokens: 7,
      actualModel: "sonnet",
      actualCostUsd: 0.75,
    };
    expect(m.read()).toEqual(expected);
    expect(m.counted()).toEqual(expected);
    // Reading does not add anything.
    expect(m.read()).toEqual(expected);
  });

  it("leaves the cost undefined when no reply reported one", () => {
    const m = new SpendMeter();
    m.add({ promptTokens: 4, completionTokens: 2 });
    expect("actualCostUsd" in m.read()).toBe(false);
  });

  it("never reports an empty model, even when the only reply carried one", () => {
    const m = new SpendMeter();
    m.add({ promptTokens: 4, completionTokens: 2, actualModel: "" });
    expect("actualModel" in m.read()).toBe(false);
    expect(m.counted()).toEqual({ promptTokens: 4, completionTokens: 2 });
  });
});
