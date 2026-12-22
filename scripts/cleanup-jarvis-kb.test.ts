/**
 * Tests for the pure classification logic of cleanup-jarvis-kb.ts — the
 * functions that decide what gets deleted from / moved within production.
 */
import { describe, it, expect } from "vitest";
import { resolve } from "node:path";
import { deleteReason, moveTarget, restoreHint } from "./cleanup-jarvis-kb.js";

describe("cleanup-jarvis-kb — deleteReason", () => {
  it("flags a workspace [AUTO-PERSIST] dump by content marker", () => {
    expect(
      deleteReason({
        path: "workspace/procede-plan-2026-05-02.md",
        content: "[AUTO-PERSIST task=abc]\nUser: ...",
      }),
    ).toBe("workspace auto-persist dump");
  });

  it("KEEPS a real workspace note that has a date in its name but no marker", () => {
    // The exact pre-existing bug a filename-date heuristic would have caused.
    expect(
      deleteReason({
        path: "workspace/claude-code-panorama-2026-04-23.md",
        content: "# Panorama\nReal content.",
      }),
    ).toBeNull();
  });

  it("flags an execution-patterns tuning-hash file", () => {
    expect(
      deleteReason({
        path: "knowledge/execution-patterns/2026-04-25-66cfe010.md",
        content: "# Pattern",
      }),
    ).toBe("execution-patterns tuning hash");
  });

  it("KEEPS a named file inside execution-patterns (algebra-progress.md)", () => {
    expect(
      deleteReason({
        path: "knowledge/execution-patterns/algebra-progress.md",
        content: "# Álgebra",
      }),
    ).toBeNull();
  });

  it("does NOT match an uppercase-hex name — regex is lowercase-only (safe direction)", () => {
    expect(
      deleteReason({
        path: "knowledge/execution-patterns/2026-04-25-ABCDEF.md",
        content: "x",
      }),
    ).toBeNull();
  });

  it("flags dead session logs and compaction snapshots", () => {
    expect(
      deleteReason({ path: "logs/sessions/2026-04-02-x.md", content: "x" }),
    ).toBe("dead session log");
    expect(
      deleteReason({ path: "compaction/2026-04-09T05-06.md", content: "x" }),
    ).toBe("machine compaction snapshot");
  });

  it("NEVER flags protected namespaces, even with a noise-shaped payload", () => {
    expect(
      deleteReason({ path: "NorthStar/goal.md", content: "[AUTO-PERSIST]" }),
    ).toBeNull();
    expect(
      deleteReason({ path: "directives/rule.md", content: "[AUTO-PERSIST]" }),
    ).toBeNull();
  });

  it("keeps an ordinary knowledge file", () => {
    expect(
      deleteReason({
        path: "knowledge/people/fede-reference.md",
        content: "x",
      }),
    ).toBeNull();
  });
});

describe("cleanup-jarvis-kb — moveTarget", () => {
  it("relocates knowledge-base/ into knowledge/", () => {
    expect(moveTarget("knowledge-base/denue-intel/foo.md")).toBe(
      "knowledge/denue-intel/foo.md",
    );
  });

  it("relocates mexiconecesario/ and data-intelligence/", () => {
    expect(moveTarget("mexiconecesario/plan.md")).toBe(
      "projects/mexico-necesario-ac/docs/plan.md",
    );
    expect(moveTarget("data-intelligence/Fase_1.md")).toBe(
      "projects/data-intelligence/Fase_1.md",
    );
  });

  it("rescues algebra-progress.md out of execution-patterns", () => {
    expect(moveTarget("knowledge/execution-patterns/algebra-progress.md")).toBe(
      "knowledge/learning/algebra-progress.md",
    );
  });

  it("returns null for a row that is not misplaced", () => {
    expect(moveTarget("knowledge/people/fede-reference.md")).toBeNull();
    expect(moveTarget("workspace/farmacia-score-query.md")).toBeNull();
  });

  it("never moves protected namespaces", () => {
    expect(moveTarget("NorthStar/x.md")).toBeNull();
    expect(moveTarget("directives/x.md")).toBeNull();
  });
});

describe("cleanup-jarvis-kb — restoreHint", () => {
  const saved = "/made-up/saved/copy.db";
  const live = "/made-up/live/store.db";

  it("names the saved file, the live file and both side files of the live file", () => {
    const words = restoreHint(saved, live).split(/\s+/);
    expect(words).toEqual(
      expect.arrayContaining([saved, live, `${live}-wal`, `${live}-shm`]),
    );
  });

  it("removes the side files before it copies the saved file over the live one", () => {
    const hint = restoreHint(saved, live);
    const removal = hint.indexOf("rm ");
    const copy = hint.indexOf(`cp ${saved} ${live}`);
    expect(removal).toBeGreaterThan(-1);
    for (const side of [`${live}-wal`, `${live}-shm`]) {
      expect(hint.indexOf(side), side).toBeGreaterThan(removal);
      expect(hint.indexOf(side), side).toBeLessThan(copy);
    }
  });

  it("says the service must be stopped", () => {
    expect(restoreHint(saved, live)).toContain("with the service stopped");
  });

  it("prints absolute paths when it is given relative ones", () => {
    const from = resolve("saved/copy.db");
    const to = resolve("./live/store.db");
    expect([from[0], to[0]]).toEqual(["/", "/"]);
    const hint = restoreHint("saved/copy.db", "./live/store.db");
    expect(hint.slice(hint.indexOf("rm "))).toBe(
      `rm -f ${to}-wal ${to}-shm && cp ${from} ${to}`,
    );
  });
});
