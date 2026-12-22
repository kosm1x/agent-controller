/**
 * The refusals for a run nobody attends (operator rulings 2026-12-03 and
 * 2026-12-22): the auto-loaded classes, another project's folder, the error
 * texts, the trace label, no refusal outside a run or in an attended one, and
 * the place of the disk-copy check in the three file tools that write a
 * note's copy on disk.
 *
 * A real in-memory database with the note mirror in a throwaway folder. The
 * module is loaded inside each case so that a missing export fails the case.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { closeDatabase, getDatabase, initDatabase } from "../../db/index.js";
import { upsertFile } from "../../db/jarvis-fs.js";
import {
  TaskExecutionContext,
  runWithExecutionContext,
} from "../../inference/execution-context.js";
import { MC_PRIMARY_ROOT, MC_WORKTREE_ROOT } from "./immutable-core.js";

const load = () => import("./unattended-writes.js");

let kbDir: string;

beforeEach(() => {
  kbDir = mkdtempSync(join(tmpdir(), "mc-unattended-writes-test-"));
  process.env.JARVIS_KB_MIRROR_DIR = kbDir;
  initDatabase(":memory:");
});

afterEach(() => {
  closeDatabase();
  rmSync(kbDir, { recursive: true, force: true });
  delete process.env.JARVIS_KB_MIRROR_DIR;
});

const scheduled = new TaskExecutionContext("t-sched", false);
const backgroundAgent = new TaskExecutionContext("t-bgagent", true, { unattended: true });
const operatorChat = new TaskExecutionContext("t-op", true, { routerRoot: true, chatOrigin: true });

const inCtx = <T>(ctx: TaskExecutionContext | null, fn: () => T): T =>
  ctx ? runWithExecutionContext(ctx, fn) : fn();

const has = (path: string, cls: string) =>
  JSON.stringify({
    error: `a run nobody attends cannot change ${path}: its class ${cls} is loaded automatically`,
  });
const gives = (cls: string) =>
  JSON.stringify({ error: `a run nobody attends cannot give a note the class ${cls}` });
const SKILL = JSON.stringify({ error: "a run nobody attends cannot save a skill" });

/** The attrs of every refusal recorded for a task, oldest first. */
const refusals = (taskId: string): unknown[] =>
  (
    getDatabase()
      .prepare(
        "SELECT attrs FROM task_trace_events WHERE task_id = ? AND name = 'write.unattended_refused' ORDER BY id",
      )
      .all(taskId) as Array<{ attrs: string }>
  ).map((r) => JSON.parse(r.attrs));

describe("autoLoadedRefusal", () => {
  it("refuses a note that has, or would get, an auto-loaded class in a run nobody attends", async () => {
    const { autoLoadedRefusal } = await load();
    for (const ctx of [scheduled, backgroundAgent]) {
      for (const cls of ["enforce", "always-read", "conditional"]) {
        expect(inCtx(ctx, () => autoLoadedRefusal("notes/a.md", cls))).toBe(has("notes/a.md", cls));
        expect(inCtx(ctx, () => autoLoadedRefusal("notes/a.md", "reference", cls))).toBe(gives(cls));
        expect(inCtx(ctx, () => autoLoadedRefusal("notes/a.md", undefined, cls))).toBe(gives(cls));
      }
      // The class the note has is reported first.
      expect(inCtx(ctx, () => autoLoadedRefusal("notes/a.md", "always-read", "conditional"))).toBe(
        has("notes/a.md", "always-read"),
      );
    }
  });

  it("lets other classes through, and every class in an attended run or outside any run", async () => {
    const { autoLoadedRefusal } = await load();
    for (const cls of ["reference", "workspace", null, undefined]) {
      expect(inCtx(scheduled, () => autoLoadedRefusal("notes/a.md", cls, cls))).toBeNull();
    }
    for (const ctx of [operatorChat, null]) {
      for (const cls of ["enforce", "always-read", "conditional"]) {
        expect(inCtx(ctx, () => autoLoadedRefusal("notes/a.md", cls, cls))).toBeNull();
      }
    }
  });
});

describe("diskCopyRefusal", () => {
  it("refuses a disk copy whose note has an auto-loaded class, in a run nobody attends", async () => {
    const { diskCopyRefusal } = await load();
    upsertFile("knowledge/auto.md", "Auto", "body", [], "always-read");
    upsertFile("knowledge/cond.md", "Cond", "body", [], "conditional");
    upsertFile("knowledge/plain.md", "Plain", "body", [], "reference");
    for (const ctx of [scheduled, backgroundAgent]) {
      expect(inCtx(ctx, () => diskCopyRefusal("knowledge/auto.md"))).toBe(has("knowledge/auto.md", "always-read"));
      expect(inCtx(ctx, () => diskCopyRefusal("knowledge/cond.md"))).toBe(has("knowledge/cond.md", "conditional"));
      expect(inCtx(ctx, () => diskCopyRefusal("knowledge/plain.md"))).toBeNull();
      expect(inCtx(ctx, () => diskCopyRefusal("knowledge/missing.md"))).toBeNull();
      // Not a note's copy: the path is outside the notes, nothing to look up.
      expect(inCtx(ctx, () => diskCopyRefusal(null))).toBeNull();
    }
    for (const ctx of [operatorChat, null]) {
      expect(inCtx(ctx, () => diskCopyRefusal("knowledge/auto.md"))).toBeNull();
    }
  });
});

describe("skillSaveRefusal", () => {
  it("refuses only in a run nobody attends", async () => {
    const { skillSaveRefusal } = await load();
    expect(inCtx(scheduled, () => skillSaveRefusal())).toBe(SKILL);
    expect(inCtx(backgroundAgent, () => skillSaveRefusal())).toBe(SKILL);
    expect(inCtx(operatorChat, () => skillSaveRefusal())).toBeNull();
    expect(skillSaveRefusal()).toBeNull();
  });
});

describe("otherProjectRefusal", () => {
  /** Plain path strings under the projects root; nothing is written there. */
  const at = (rel: string): string => `${dirname(MC_PRIMARY_ROOT)}/${rel}`;
  const SITE = at("zz-synthetic-site/src/a.ts");
  const cannotWrite = (project: string) =>
    JSON.stringify({
      error: `a run nobody attends cannot write into another project's folder (${project}); report this instead of trying another way`,
    });

  it("refuses another project's folder in a run nobody attends, with one trace event", async () => {
    const { otherProjectRefusal } = await load();
    for (const ctx of [scheduled, backgroundAgent]) {
      expect(inCtx(ctx, () => otherProjectRefusal([SITE]))).toBe(cannotWrite("zz-synthetic-site"));
      expect(refusals(ctx.taskId)).toEqual([{ reason: "other_project", project: "zz-synthetic-site" }]);
    }
  });

  it("refuses nothing in an attended run or outside any run", async () => {
    const { otherProjectRefusal } = await load();
    for (const ctx of [operatorChat, null]) {
      expect(inCtx(ctx, () => otherProjectRefusal([SITE]))).toBeNull();
    }
    expect(refusals("t-op")).toEqual([]);
  });

  it("lets the assistant's checkouts, its notes root and paths outside the projects root through", async () => {
    const { otherProjectRefusal } = await load();
    const allowed = [`${MC_PRIMARY_ROOT}src/a.ts`, `${MC_WORKTREE_ROOT}src/a.ts`, "/tmp/zz-synthetic-site/a"];
    for (const path of allowed) {
      expect(inCtx(scheduled, () => otherProjectRefusal([path])), path).toBeNull();
    }
    const notes = at("zz-synthetic-notes");
    expect(inCtx(scheduled, () => otherProjectRefusal([`${notes}/a.md`], notes))).toBeNull();
    process.env.JARVIS_KB_MIRROR_DIR = notes;
    expect(inCtx(scheduled, () => otherProjectRefusal([`${notes}/a.md`]))).toBeNull();
    expect(inCtx(scheduled, () => otherProjectRefusal([]))).toBeNull();
    expect(refusals("t-sched")).toEqual([]);
  });

  it("looks at every path of the list", async () => {
    const { otherProjectRefusal } = await load();
    const short = ["/tmp/a", `${MC_WORKTREE_ROOT}src/a.ts`, SITE];
    expect(inCtx(scheduled, () => otherProjectRefusal(short))).toBe(cannotWrite("zz-synthetic-site"));
    const long = [...Array.from({ length: 3000 }, (_, i) => `/tmp/zz-synthetic/f${i}`), SITE];
    expect(inCtx(backgroundAgent, () => otherProjectRefusal(long))).toBe(cannotWrite("zz-synthetic-site"));
  });

  it("the first other-project path of the list names the folder", async () => {
    const { otherProjectRefusal } = await load();
    const paths = [SITE, at("zz-synthetic-app/b")];
    expect(inCtx(scheduled, () => otherProjectRefusal(paths))).toBe(cannotWrite("zz-synthetic-site"));
    expect(refusals("t-sched")).toHaveLength(1);
  });

  it("refuses a path one level below the projects root", async () => {
    const { otherProjectRefusal } = await load();
    expect(inCtx(scheduled, () => otherProjectRefusal([at("zz-synthetic-site")]))).toBe(cannotWrite("."));
    expect(refusals("t-sched")).toEqual([{ reason: "other_project", project: "." }]);
  });
});

describe("the trace event of a refusal", () => {
  it("records write.unattended_refused with the reason only, once per refusal and never for a pass", async () => {
    const { autoLoadedRefusal, diskCopyRefusal, skillSaveRefusal } = await load();
    upsertFile("knowledge/auto.md", "Auto", "body", [], "always-read");
    runWithExecutionContext(scheduled, () => {
      autoLoadedRefusal("notes/a.md", "enforce");
      autoLoadedRefusal("notes/a.md", "reference", "conditional");
      autoLoadedRefusal("notes/a.md", "reference", "reference");
      diskCopyRefusal("knowledge/auto.md");
      skillSaveRefusal();
    });
    runWithExecutionContext(operatorChat, () => {
      autoLoadedRefusal("notes/a.md", "enforce");
      skillSaveRefusal();
    });
    expect(refusals("t-sched")).toEqual([
      { reason: "has_class" },
      { reason: "sets_class" },
      { reason: "disk_copy" },
      { reason: "skill_save" },
    ]);
    expect(refusals("t-op")).toEqual([]);
  });
});

// The disk copy of a note is written by file_write, file_edit and
// project_update; each must check the note before the disk write, with the
// note path it hands to the registry upsert.
describe("the disk-copy check comes before the disk write", () => {
  const source = (file: string): string =>
    readFileSync(new URL(`./${file}`, import.meta.url), "utf-8");
  const onceAt = (text: string, needle: string): number => {
    expect(text.split(needle).length - 1, needle).toBe(1);
    return text.indexOf(needle);
  };

  it.each([
    [
      "file.ts",
      "const kbRel = kbRegistryPath(real);",
      "diskCopyRefusal(kbRel)",
      'writeFileSync(path, content, "utf-8")',
      "upsertFromDiskWrite(kbRel, content)",
    ],
    [
      "code-editing.ts",
      "const kbRel = kbRegistryPath(resolved);",
      "diskCopyRefusal(kbRel)",
      'writeFileSync(path, newContent, "utf-8")',
      "upsertFromDiskWrite(kbRel, newContent)",
    ],
    [
      "projects.ts",
      "const rel = projectRecordRelPath(slug);",
      // Only a change to the note's text is checked (row-only fields proceed).
      "diskCopyRefusal(next !== recordContent ? rel : null)",
      "upsertFromDiskWrite(rel, next)",
      "upsertFromDiskWrite(rel, next)",
    ],
  ])("%s", (file, notePath, check, diskWrite, upsert) => {
    const text = source(file);
    const mapped = onceAt(text, notePath);
    const checked = onceAt(text, check);
    const written = onceAt(text, diskWrite);
    expect(mapped).toBeLessThan(checked);
    expect(checked).toBeLessThan(written);
    expect(checked).toBeLessThan(onceAt(text, upsert));
    // The result is used: the next line returns it when it is a refusal.
    const escaped = check.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const used = new RegExp(`${escaped};\\n[ \\t]*if \\(noteRefused\\) return noteRefused;`, "g");
    expect(text.match(used) ?? [], `${file}: the check's result is returned`).toHaveLength(1);
  });
});
