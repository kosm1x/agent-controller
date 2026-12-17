import { describe, expect, it } from "vitest";
import { ratedCaseTaskId } from "./rated-case-source.js";

describe("ratedCaseTaskId", () => {
  it("automatic form: the id in the case id, with the automatic origin or none", () => {
    expect(
      ratedCaseTaskId("flywheel-auto-task-zz-1", "flywheel:excelente:task-zz-1"),
    ).toBe("task-zz-1");
    expect(ratedCaseTaskId("flywheel-auto-task-zz-1", null)).toBe("task-zz-1");
  });

  it("automatic form: the case id wins over a different id in the origin", () => {
    expect(
      ratedCaseTaskId("flywheel-auto-task-zz-1", "flywheel:excelente:task-zz-9"),
    ).toBe("task-zz-1");
  });

  it("hand-made form: the id in the origin, whatever the case id", () => {
    expect(ratedCaseTaskId("flywheel-zz-pin", "flywheel:task:task-zz-2")).toBe(
      "task-zz-2",
    );
    expect(
      ratedCaseTaskId("flywheel-auto-task-zz-1", "flywheel:task:task-zz-2"),
    ).toBe("task-zz-2");
  });

  it("an empty rest gives null in both forms", () => {
    expect(ratedCaseTaskId("flywheel-zz-pin", "flywheel:task:")).toBeNull();
    expect(ratedCaseTaskId("flywheel-auto-", null)).toBeNull();
    expect(ratedCaseTaskId("flywheel-auto-", "flywheel:excelente:x")).toBeNull();
    // An empty hand-made rest does not fall through to the case id.
    expect(ratedCaseTaskId("flywheel-auto-task-zz-1", "flywheel:task:")).toBeNull();
  });

  it("a prefix in another letter case gives null", () => {
    expect(ratedCaseTaskId("flywheel-zz-pin", "Flywheel:Task:task-zz-2")).toBeNull();
    expect(ratedCaseTaskId("FLYWHEEL-AUTO-task-zz-1", null)).toBeNull();
    expect(
      ratedCaseTaskId("flywheel-auto-task-zz-1", "FLYWHEEL:EXCELENTE:task-zz-1"),
    ).toBeNull();
  });

  it("an unrelated origin with an automatic case id gives null", () => {
    expect(ratedCaseTaskId("flywheel-auto-task-zz-1", "flywheel:manual")).toBeNull();
    expect(ratedCaseTaskId("flywheel-auto-task-zz-1", "")).toBeNull();
  });

  it("a case id of neither form with no origin gives null", () => {
    expect(ratedCaseTaskId("flywheel-zz-pin", null)).toBeNull();
    expect(ratedCaseTaskId("mined-positive-zz-1", null)).toBeNull();
  });
});
