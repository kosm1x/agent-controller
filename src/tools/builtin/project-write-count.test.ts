/**
 * The count of writes into other projects' folders: where a path lies, what
 * one record holds, the per-run cap, the write-target paths the command check
 * collects, and the real trace writer read back with the count queries.
 * Folder names are synthetic.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const emit = vi.hoisted(() => ({ fail: false }));
const boundary = vi.hoisted(() => ({ inputs: [] as string[] }));
const kbRead = vi.hoisted(() => ({ fail: false }));

vi.mock("../../db/kb-root.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../db/kb-root.js")>();
  return {
    ...actual,
    getJarvisKbRoot: () => {
      if (kbRead.fail) throw new Error("kb root unreadable");
      return actual.getJarvisKbRoot();
    },
  };
});
vi.mock("./write-boundary.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./write-boundary.js")>();
  return {
    ...actual,
    checkWriteBoundary: (...args: Parameters<typeof actual.checkWriteBoundary>) => {
      boundary.inputs.push(args[0]);
      return actual.checkWriteBoundary(...args);
    },
  };
});
vi.mock("../../observability/task-trace.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../observability/task-trace.js")>();
  return {
    ...actual,
    emitTraceEvent: (ev: Parameters<typeof actual.emitTraceEvent>[0]) => {
      if (emit.fail) throw new Error("trace store down");
      actual.emitTraceEvent(ev);
    },
  };
});

import { closeDatabase, getDatabase, initDatabase } from "../../db/index.js";
import { ATTRS_MAX_CHARS } from "../../observability/task-trace.js";
import {
  runWithExecutionContext,
  TaskExecutionContext,
} from "../../inference/execution-context.js";
import { MC_PRIMARY_ROOT, MC_WORKTREE_ROOT } from "./immutable-core.js";
import {
  placeOf,
  recordProjectWrite,
  recordShellProjectNames,
  recordShellWrites,
} from "./project-write-count.js";
import { validateShellCommand } from "./shell-check.js";
import { fileDeleteTool, fileWriteTool } from "./file.js";
import { fileEditTool } from "./code-editing.js";

/** The projects root: the folder that holds the primary checkout. */
const ROOT = `${dirname(MC_PRIMARY_ROOT)}/`;
const KB = "/kb-synthetic";
const at = (rel: string): string => `${ROOT}${rel}`;
const flush = (): Promise<void> => new Promise((r) => setImmediate(r));

type Row = { task_id: string; tool: string; attrs: Record<string, unknown> };
function rows(): Row[] {
  return (
    getDatabase()
      .prepare(
        "SELECT task_id, tool, attrs FROM task_trace_events WHERE name = 'write.project_folder' ORDER BY id",
      )
      .all() as { task_id: string; tool: string; attrs: string }[]
  ).map((r) => ({ ...r, attrs: JSON.parse(r.attrs) as Record<string, unknown> }));
}
const chat = (id: string): TaskExecutionContext =>
  new TaskExecutionContext(id, true, { chatOrigin: true });

let tmp = "";
beforeEach(() => {
  initDatabase(":memory:");
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "pwc-")));
  kbRead.fail = false;
  emit.fail = false;
  boundary.inputs = [];
});
afterEach(() => {
  closeDatabase();
  rmSync(tmp, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("placeOf", () => {
  it("names the project folder and, below it, the second folder", () => {
    expect(placeOf(at("alpha-site/src/a.ts"), KB)).toEqual({ place: "other", project: "alpha-site", sub: "src" });
    expect(placeOf(at("alpha-site/a.ts"), KB)).toEqual({ place: "other", project: "alpha-site" });
  });

  it("a file directly in the projects root is project '.'", () => {
    expect(placeOf(at("notes.txt"), KB)).toEqual({ place: "other", project: "." });
  });

  it("the knowledge base is the agent's own, also when it sits under the projects root", () => {
    expect(placeOf(at("kb-alpha/x/y.md"), at("kb-alpha")).place).toBe("own");
  });

  it("the agent's checkouts are its own", () => {
    expect(placeOf(`${MC_WORKTREE_ROOT}src/x.ts`, KB).place).toBe("own");
    expect(placeOf(`${MC_PRIMARY_ROOT}src/x.ts`, KB).place).toBe("own");
    expect(placeOf(MC_WORKTREE_ROOT.slice(0, -1), KB).place).toBe("own");
    expect(placeOf(MC_PRIMARY_ROOT.slice(0, -1), KB).place).toBe("own");
  });

  it("a sibling folder whose name begins with the projects root's name is outside", () => {
    expect(placeOf(`${ROOT.slice(0, -1)}-sibling/alpha-site/a.ts`, KB).place).toBe("outside");
  });

  it("a path outside the projects root is outside", () => {
    expect(placeOf(join(tmp, "x.txt"), KB).place).toBe("outside");
  });
});

describe("recordProjectWrite", () => {
  it("kind: chat, unattended (no user, or a background run), other", () => {
    const cases: [TaskExecutionContext, string][] = [
      [chat("t-chat"), "chat"],
      [new TaskExecutionContext("t-sched", false), "unattended"],
      [new TaskExecutionContext("t-bg", true, { unattended: true }), "unattended"],
      [new TaskExecutionContext("t-api", true), "other"],
    ];
    for (const [ctx] of cases) {
      runWithExecutionContext(ctx, () => recordProjectWrite("file_write", "write", at("alpha-site/src/a.ts"), KB));
    }
    expect(rows().map((r) => [r.task_id, r.attrs.kind])).toEqual(cases.map(([c, k]) => [c.taskId, k]));
    expect(rows()[0]).toEqual({
      task_id: "t-chat",
      tool: "file_write",
      attrs: { kind: "chat", op: "write", place: "other", project: "alpha-site", sub: "src", first: true },
    });
  });

  it("an own write is recorded only as the run's first record", () => {
    runWithExecutionContext(chat("t-own"), () => {
      recordProjectWrite("file_edit", "edit", join(tmp, "a.txt"), KB);
      recordProjectWrite("file_edit", "edit", join(tmp, "b.txt"), KB);
    });
    expect(rows().map((r) => r.attrs)).toEqual([{ kind: "chat", op: "edit", place: "outside", first: true }]);
  });

  it("an own write after the run's first record is not recorded", () => {
    runWithExecutionContext(chat("t-after"), () => {
      recordProjectWrite("file_write", "write", at("alpha-site/src/a.ts"), KB);
      recordProjectWrite("file_write", "write", join(tmp, "a.txt"), KB);
    });
    expect(rows().map((r) => r.attrs.place)).toEqual(["other"]);
  });

  it("a knowledge-base root that cannot be read loses the count, not the write", () => {
    kbRead.fail = true;
    expect(() =>
      runWithExecutionContext(chat("t-kb"), () => recordProjectWrite("file_write", "write", at("alpha-site/src/a.ts"))),
    ).not.toThrow();
    expect(rows()).toHaveLength(0);
  });

  it("after 200 other-project records, one record per 100 more", () => {
    runWithExecutionContext(chat("t-cap"), () => {
      for (let i = 0; i < 400; i++) recordProjectWrite("file_write", "write", at("beta-app/lib/f.ts"), KB);
    });
    const all = rows();
    expect(all).toHaveLength(202);
    expect(all.filter((r) => r.attrs.batch === 100)).toHaveLength(2);
    expect(all.reduce((n, r) => n + ((r.attrs.batch as number | undefined) ?? 1), 0)).toBe(400);
  });

  it("outside a run a file tool records nothing", () => {
    recordProjectWrite("file_write", "write", at("alpha-site/src/a.ts"), KB);
    expect(rows()).toHaveLength(0);
  });

  it("outside a run a command records nothing", async () => {
    recordShellWrites([at("alpha-site/src/a.ts")], 0);
    await flush();
    expect(rows()).toHaveLength(0);
  });

  it("a failing trace store leaves file_write's result unchanged", async () => {
    const path = join(tmp, "same.txt");
    const ok = await runWithExecutionContext(chat("t-ok"), () => fileWriteTool.execute({ path, content: "x" }));
    emit.fail = true;
    const failed = await runWithExecutionContext(chat("t-fail"), () => fileWriteTool.execute({ path, content: "x" }));
    expect(failed).toBe(ok);
    expect(JSON.parse(failed)).toEqual({ path, bytes_written: 1 });
  });

  it("the largest record stays under the stored-attrs cap", () => {
    const long = (c: string) => c.repeat(1200);
    runWithExecutionContext(chat("t-big"), () =>
      recordProjectWrite("file_write", "write", at(`${long('"')}/${long("\\")}/f`), KB),
    );
    const stored = getDatabase()
      .prepare("SELECT attrs FROM task_trace_events WHERE name = 'write.project_folder'")
      .get() as { attrs: string };
    expect(stored.attrs.length).toBeLessThan(ATTRS_MAX_CHARS);
    expect(JSON.parse(stored.attrs).truncated).toBeUndefined();
    expect(JSON.parse(stored.attrs).project).toHaveLength(64);
  });
});

describe("the file tools record through the real trace writer", () => {
  const K = `SELECT json_extract(attrs,'$.kind') AS kind, json_extract(attrs,'$.op') AS op,
       json_extract(attrs,'$.place') AS place, json_extract(attrs,'$.first') AS first, tool
     FROM task_trace_events WHERE name = 'write.project_folder' AND json_valid(attrs)`;

  it("file_write", async () => {
    await runWithExecutionContext(chat("t-fw"), () => fileWriteTool.execute({ path: join(tmp, "w.txt"), content: "w" }));
    expect(getDatabase().prepare(K).all()).toEqual([
      { kind: "chat", op: "write", place: "outside", first: 1, tool: "file_write" },
    ]);
  });

  it("file_edit", async () => {
    writeFileSync(join(tmp, "e.txt"), "before");
    await runWithExecutionContext(chat("t-fe"), () =>
      fileEditTool.execute({ path: join(tmp, "e.txt"), old_string: "before", new_string: "after" }),
    );
    expect(readFileSync(join(tmp, "e.txt"), "utf-8")).toBe("after");
    expect(getDatabase().prepare(K).all()).toEqual([
      { kind: "chat", op: "edit", place: "outside", first: 1, tool: "file_edit" },
    ]);
  });

  it("file_delete", async () => {
    writeFileSync(join(tmp, "d.txt"), "d");
    await runWithExecutionContext(chat("t-fd"), () => fileDeleteTool.execute({ path: join(tmp, "d.txt") }));
    expect(getDatabase().prepare(K).all()).toEqual([
      { kind: "chat", op: "delete", place: "outside", first: 1, tool: "file_delete" },
    ]);
  });

  it("a write that fails is not recorded", async () => {
    mkdirSync(join(tmp, "adir"));
    const out = await runWithExecutionContext(chat("t-fail"), () =>
      fileWriteTool.execute({ path: join(tmp, "adir"), content: "x" }),
    );
    expect(JSON.parse(out).error).toBeTruthy();
    expect(rows()).toHaveLength(0);
  });
});

describe("the command check's write-target collector", () => {
  it("holds, in order, exactly the paths the check handed to the write boundary", () => {
    writeFileSync(join(tmp, "s.txt"), "s");
    writeFileSync(join(tmp, "m.txt"), "m");
    const command = [
      "printf x > a.txt",
      `printf x >> ${tmp}/b.txt`,
      `printf x | tee ${tmp}/c.txt ${tmp}/d.txt`,
      `cp ${tmp}/s.txt ${tmp}/dir/`,
      `mv ${tmp}/m.txt ${tmp}/dir2/`,
      `ls ${tmp} 2>/dev/null`,
    ].join("; ");
    const writeTargets: string[] = [];
    expect(validateShellCommand(command, { cwd: tmp, writeTargets }).allowed).toBe(true);
    expect(boundary.inputs.length).toBeGreaterThanOrEqual(6);
    expect(writeTargets).toEqual(boundary.inputs);
    expect(writeTargets).toContain(join(tmp, "a.txt"));
    expect(writeTargets).toContain(join(tmp, "d.txt"));
    expect(writeTargets).toContain(join(tmp, "m.txt"));
  });

  it("a discard sink is not collected", () => {
    const writeTargets: string[] = [];
    expect(validateShellCommand(`ls ${tmp} 2>/dev/null; printf x > ${tmp}/k.txt`, { cwd: tmp, writeTargets }).allowed).toBe(true);
    expect(writeTargets).toEqual([join(tmp, "k.txt")]);
  });

  it("the verdict is the same with and without a collector", () => {
    writeFileSync(join(tmp, "s.txt"), "s");
    const commands = [
      "echo synthetic",
      `ls ${tmp}`,
      `cat ${tmp}/s.txt`,
      `printf x > ${tmp}/a.txt`,
      `printf x >> ${tmp}/a.txt`,
      `printf x | tee ${tmp}/t1 ${tmp}/t2`,
      `cp ${tmp}/s.txt ${tmp}/c/`,
      `mv ${tmp}/s.txt ${tmp}/m/`,
      `rm ${tmp}/s.txt`,
      `mkdir -p ${tmp}/n && touch ${tmp}/n/f`,
      `ls 2>/dev/null > ${tmp}/l.txt`,
      `bash -c "printf x > ${tmp}/inner.txt"`,
      "printf x > /etc/synthetic-x",
      "printf x > /usr/local/synthetic-x",
      "echo $(id)",
      "cat <(echo x)",
      `printf x > ~nobody-synthetic/f; printf y > ${tmp}/ok.txt`,
      `bash -c "printf x > /etc/synthetic-y"`,
      "cp /etc/hostname /etc/synthetic-z",
      "mv /etc/synthetic-a /etc/synthetic-b",
      "rm -rf /etc/synthetic-dir",
      "printf x > /var/synthetic-x",
    ];
    const seen = { allowed: 0, refused: 0 };
    for (const command of commands) {
      const plain = validateShellCommand(command, { cwd: tmp });
      const collected = validateShellCommand(command, { cwd: tmp, writeTargets: [] });
      expect(collected, command).toEqual(plain);
      seen[plain.allowed ? "allowed" : "refused"]++;
    }
    expect(seen.allowed).toBeGreaterThan(5);
    expect(seen.refused).toBeGreaterThan(5);
  });

  it("a write inside nested shell text reaches the collector", () => {
    const writeTargets: string[] = [];
    const inner = join(tmp, "inner.txt");
    expect(validateShellCommand(`bash -c "printf x > ${inner}"`, { cwd: tmp, writeTargets }).allowed).toBe(true);
    expect(writeTargets).toContain(inner);
    for (const p of writeTargets) expect(boundary.inputs).toContain(p);
  });
});

describe("recordShellWrites", () => {
  it("one record per other-project (project, sub) pair, with its target count", async () => {
    const paths = [at("alpha-site/src/a.ts"), at("alpha-site/src/b.ts"), at("alpha-site/src/c.ts"), at("beta-app/lib/d.ts")];
    runWithExecutionContext(chat("t-pairs"), () => recordShellWrites(paths, 0));
    await flush();
    expect(rows().map((r) => ({ tool: r.tool, ...r.attrs }))).toEqual([
      { tool: "shell_exec", kind: "chat", op: "shell", place: "other", project: "alpha-site", sub: "src", targets: 3, exit: 0, first: true },
      { tool: "shell_exec", kind: "chat", op: "shell", place: "other", project: "beta-app", sub: "lib", targets: 1, exit: 0 },
    ]);
  });

  it("the same path handed over twice in one command counts once", async () => {
    const paths = [at("alpha-site/src/a.ts"), at("alpha-site/src/a.ts"), at("alpha-site/src/b.ts")];
    runWithExecutionContext(chat("t-dup"), () => recordShellWrites(paths, 0));
    await flush();
    expect(rows().map((r) => r.attrs.targets)).toEqual([2]);
  });

  it("targets is cut at 999", async () => {
    const paths = Array.from({ length: 1200 }, (_, i) => at(`alpha-site/src/f${i}`));
    runWithExecutionContext(chat("t-many"), () => recordShellWrites(paths, 0));
    await flush();
    expect(rows().map((r) => r.attrs.targets)).toEqual([999]);
  });

  it("file tools and commands share one cap per run", async () => {
    const ctx = chat("t-shared");
    runWithExecutionContext(ctx, () => {
      for (let i = 0; i < 150; i++) recordProjectWrite("file_write", "write", at("alpha-site/src/f.ts"), KB);
    });
    runWithExecutionContext(ctx, () => recordShellWrites(Array.from({ length: 60 }, (_, i) => at(`beta-app/s${i}/f`)), 0));
    await flush();
    expect(rows()).toHaveLength(200);
    runWithExecutionContext(ctx, () => recordShellWrites(Array.from({ length: 90 }, (_, i) => at(`beta-app/t${i}/f`)), 1));
    await flush();
    const all = rows();
    expect(all).toHaveLength(201);
    expect(all[200].attrs.batch).toBe(100);
  });

  it("only the first PATHS_MAX collected paths of a command are grouped", async () => {
    const paths = [
      ...Array.from({ length: 2000 }, (_, i) => at(`alpha-site/src/f${i}`)),
      ...Array.from({ length: 5 }, (_, i) => at(`beta-app/lib/g${i}`)),
    ];
    runWithExecutionContext(chat("t-bound"), () => recordShellWrites(paths, 0));
    await flush();
    expect(rows().map((r) => [r.attrs.project, r.attrs.targets])).toEqual([["alpha-site", 999]]);
  });

  it("the bound counts collected paths, repeats included", async () => {
    const paths = [...Array.from({ length: 2000 }, () => at("alpha-site/src/a.ts")), at("beta-app/lib/b.ts")];
    runWithExecutionContext(chat("t-bound-dup"), () => recordShellWrites(paths, 0));
    await flush();
    expect(rows().map((r) => r.attrs.project)).toEqual(["alpha-site"]);
  });

  it("only collected paths within PATH_CHARS_MAX characters in total are grouped", async () => {
    const paths = [
      ...Array.from({ length: 3 }, (_, i) => at(`alpha-site/src/${"x".repeat(400_000)}${i}`)),
      at("beta-app/lib/b.ts"),
    ];
    runWithExecutionContext(chat("t-chars"), () => recordShellWrites(paths, 0));
    await flush();
    expect(rows().map((r) => [r.attrs.project, r.attrs.targets])).toEqual([["alpha-site", 2]]);
  });

  it("20,000 paths over 500 folders: the records obey the cap and the grouping finishes", async () => {
    const paths = Array.from({ length: 20_000 }, (_, i) => at(`alpha-site/s${i % 500}/f${i}`));
    runWithExecutionContext(chat("t-cost"), () => recordShellWrites(paths, 0));
    await flush();
    const all = rows();
    // The first 2,000 paths cycle through all 500 folders, 4 paths each.
    expect(all).toHaveLength(203);
    expect(all.filter((r) => r.attrs.batch === 100)).toHaveLength(3);
    expect(all.every((r) => r.attrs.targets === 4)).toBe(true);
  });

  it("a command whose targets are all own or outside records only as the run's first", async () => {
    const ctx = chat("t-own-shell");
    runWithExecutionContext(ctx, () => recordShellWrites([join(tmp, "a.txt")], 2));
    await flush();
    runWithExecutionContext(ctx, () => recordShellWrites([join(tmp, "a.txt")], 0));
    await flush();
    expect(rows().map((r) => r.attrs)).toEqual([
      { kind: "chat", op: "shell", place: "outside", exit: 2, first: true },
    ]);
  });

  it("a failure inside the deferred grouping records nothing and throws nothing", async () => {
    const broken = {
      [Symbol.iterator]() {
        throw new Error("synthetic");
      },
    } as unknown as readonly string[];
    runWithExecutionContext(chat("t-throw"), () => recordShellWrites(broken, 0));
    await flush();
    expect(rows()).toHaveLength(0);
  });

  it("a failure before the grouping is scheduled does not reach the command", () => {
    const real = globalThis.setImmediate;
    globalThis.setImmediate = (() => {
      throw new Error("no scheduler");
    }) as unknown as typeof setImmediate;
    try {
      expect(() => runWithExecutionContext(chat("t-sched"), () => recordShellWrites([at("alpha-site/src/a.ts")], 0))).not.toThrow();
    } finally {
      globalThis.setImmediate = real;
    }
  });

  it("records after the tool result, on a later turn", async () => {
    runWithExecutionContext(chat("t-later"), () => recordShellWrites([at("alpha-site/src/a.ts")], 0));
    expect(rows()).toHaveLength(0);
    await flush();
    expect(rows()).toHaveLength(1);
  });

  it("a command with no collected target records nothing", async () => {
    runWithExecutionContext(chat("t-none"), () => recordShellWrites([], 0));
    await flush();
    expect(rows()).toHaveLength(0);
  });

  it("the real trace writer stores a command record the count query reads back", async () => {
    runWithExecutionContext(new TaskExecutionContext("t-k", false), () =>
      recordShellWrites([at("alpha-site/src/a.ts"), at("alpha-site/src/b.ts")], 3),
    );
    await flush();
    const row = getDatabase()
      .prepare(
        `SELECT length(attrs) AS len, json_extract(attrs,'$.kind') AS kind, json_extract(attrs,'$.project') AS project,
                json_extract(attrs,'$.sub') AS sub, json_type(attrs,'$.targets') AS targets_type,
                json_extract(attrs,'$.targets') AS targets,
                json_type(attrs,'$.exit') AS exit_type, json_extract(attrs,'$.exit') AS exit
         FROM task_trace_events WHERE name = 'write.project_folder' AND json_valid(attrs)
           AND json_extract(attrs,'$.place') = 'other'`,
      )
      .get() as Record<string, unknown>;
    expect(row.len as number).toBeLessThan(ATTRS_MAX_CHARS);
    expect({ ...row, len: undefined }).toEqual({
      len: undefined,
      kind: "unattended",
      project: "alpha-site",
      sub: "src",
      targets_type: "integer",
      targets: 2,
      exit_type: "integer",
      exit: 3,
    });
  });
});

describe("recordShellProjectNames", () => {
  const unattended = (id: string): TaskExecutionContext => new TaskExecutionContext(id, false);
  /** The attrs recorded for one command in a run nobody attends. */
  const named = (command: string): unknown[] => {
    runWithExecutionContext(unattended("t-named"), () => recordShellProjectNames(command));
    return (
      getDatabase()
        .prepare("SELECT attrs FROM task_trace_events WHERE name = 'shell.project_named' ORDER BY id")
        .all() as { attrs: string }[]
    ).map((r) => JSON.parse(r.attrs));
  };

  it("records only in a run nobody attends", () => {
    const command = `ls ${at("alpha-site/src")}`;
    recordShellProjectNames(command);
    runWithExecutionContext(chat("t-chat"), () => recordShellProjectNames(command));
    runWithExecutionContext(new TaskExecutionContext("t-bg", true, { unattended: true }), () =>
      recordShellProjectNames(command),
    );
    runWithExecutionContext(unattended("t-sched"), () => recordShellProjectNames(command));
    expect(
      getDatabase()
        .prepare("SELECT task_id, attrs FROM task_trace_events WHERE name = 'shell.project_named' ORDER BY id")
        .all(),
    ).toEqual([
      { task_id: "t-bg", attrs: '{"project":"alpha-site","heads":"ls"}' },
      { task_id: "t-sched", attrs: '{"project":"alpha-site","heads":"ls"}' },
    ]);
  });

  it.each([
    ["one absolute path", `ls ${at("alpha-site/src")}`, "ls"],
    ["two segments", `cd ${at("alpha-site/app")} && git pull`, "cd git"],
    ["leading NAME=value words", `MODE=fast LEVEL=2 node ${at("alpha-site/run.js")}`, "node"],
    ["a first word with a folder part", `/usr/bin/rsync -a /tmp/x ${at("alpha-site/x")}`, "rsync"],
    ["a quoted first word", `"my tool" ${at("alpha-site/x")}`, "?"],
    ["a first word of 30 characters", `${"a".repeat(30)} ${at("alpha-site/x")}`, "?"],
    ["a program outside the list", `synthprog ${at("alpha-site/x")} | sort`, "? sort"],
    ["a program outside the list that begins with a digit", `7synth ${at("alpha-site/x")}`, "?"],
    ["a quoted value of two words", `NAME="two words" ls ${at("alpha-site/x")}`, "?"],
    ["a quoted value of three words", `NAME="one two three" ls ${at("alpha-site/x")}`, "?"],
    ["the tail of 2>&1", `ls ${at("alpha-site/x")} 2>&1`, "ls"],
    ["the tail of &>", `ls ${at("alpha-site/x")} &> /tmp/o`, "ls"],
    ["a segment that begins with an input redirect", `ls ${at("alpha-site/x")}; < /tmp/i cat`, "ls"],
    ["bracket, pipe, ampersand and line break", `(cat ${at("alpha-site/x")} | sort ) & ls\npwd`, "cat sort ls pwd"],
    ["five different first words", `cat ${at("alpha-site/x")}; sort; ls; wc; pwd`, "cat sort ls wc"],
    ["repeated first words", `ls /tmp; ls ${at("alpha-site/x")}; cat y`, "ls cat"],
  ])("heads: %s", (_label, command, heads) => {
    expect(named(command)).toEqual([{ project: "alpha-site", heads }]);
  });

  /** The first words that are recorded by name. */
  const LISTED = (
    "cd ls cat head tail grep egrep fgrep wc stat test find diff cmp cut tr sort uniq jq awk sed " +
    "echo printf true file du df pwd which date git npm npx node python python3 bash sh tsx make " +
    "rsync tar cp mv rm mkdir touch tee ln chmod chown install curl wget sqlite3 docker systemctl " +
    "crontab sleep timeout xargs env sudo nohup"
  ).split(" ");

  it("the list holds 64 distinct first words", () => {
    expect(LISTED).toHaveLength(64);
    expect(new Set(LISTED).size).toBe(64);
  });

  it.each(LISTED)("listed first word: %s", (word) => {
    expect(named(`${word} ${at("zz-a/x")}`)).toEqual([{ project: "zz-a", heads: word }]);
  });

  it.each([
    ["a colon", `curl --x ${at("zz-a:hunter2")}`, "curl"],
    ["a comma", `sudo mount -o credentials=${at("zz-a,password=hunter2")} x y`, "sudo"],
    ["an at sign", `ls ${at("zz-a@hunter2")}`, "ls"],
    ["a percent sign", `ls ${at("zz-a%hunter2")}`, "ls"],
    ["a plus sign", `ls ${at("zz-a+hunter2")}`, "ls"],
    ["an equals sign", `ls ${at("zz-a=hunter2")}`, "ls"],
    ["a tilde", `ls ${at("zz-a~hunter2")}`, "ls"],
  ])("the path text ends at %s", (_label, command, heads) => {
    const recorded = named(command);
    expect(recorded).toEqual([{ project: "zz-a", heads }]);
    expect(JSON.stringify(recorded)).not.toMatch(/hunter2|password/);
  });

  it("two folders joined by a colon are two records", () => {
    expect(named(`env PATH=${at("zz-a")}:${at("zz-b/bin")} ls`)).toEqual([
      { project: "zz-a", heads: "env" },
      { project: "zz-b", heads: "env" },
    ]);
  });

  it.each([":/app", ",readonly"])("the agent's own checkout followed by %s is not recorded", (tail) => {
    expect(named(`docker run -v ${MC_PRIMARY_ROOT.slice(0, -1)}${tail} x`)).toEqual([]);
  });

  it.each(["/mnt/copy", "Z", "7", "_", ".", "/", "~", "-"])(
    "the root text directly after %s is not looked at",
    (before) => {
      expect(named(`ls ${before}${at("zz-a/x")}`)).toEqual([]);
    },
  );

  it.each([
    ["an equals sign", `ls --file=${at("zz-a/x")}`, "ls"],
    ["a double quote", `ls "${at("zz-a/x")}"`, "ls"],
    ["nothing, at the start of the text", at("zz-a/x"), "?"],
  ])("a path directly after %s is recorded", (_label, command, heads) => {
    expect(named(command)).toEqual([{ project: "zz-a", heads }]);
  });

  it("a place inside a longer path counts toward the first 50", () => {
    const inside = Array.from({ length: 49 }, () => `/mnt/copy${at("zz-c/x")}`);
    const command = `cat ${inside.join(" ")} ${at("zz-a/x")} ${at("zz-b/x")}`;
    expect(named(command)).toEqual([{ project: "zz-a", heads: "cat" }]);
  });

  it("one record per distinct project", () => {
    expect(named(`cp ${at("alpha-site/a")} ${at("beta-app/b")}`)).toEqual([
      { project: "alpha-site", heads: "cp" },
      { project: "beta-app", heads: "cp" },
    ]);
  });

  it("a bare project folder is recorded by its name", () => {
    expect(named(`cd ${at("zz-synthetic-site")} && git pull`)).toEqual([
      { project: "zz-synthetic-site", heads: "cd git" },
    ]);
  });

  it("two bare project folders are two records", () => {
    expect(named(`ls ${at("alpha-site")} ${at("beta-app/")}`)).toEqual([
      { project: "alpha-site", heads: "ls" },
      { project: "beta-app", heads: "ls" },
    ]);
  });

  it("a name is cut to 64 characters", () => {
    expect(named(`ls ${at("a".repeat(70))}`)).toEqual([{ project: "a".repeat(64), heads: "ls" }]);
  });

  it("the projects root itself is not recorded", () => {
    expect(named(`ls ${ROOT} ${at("alpha-site/..")}`)).toEqual([]);
  });

  it("a project named three times is one record", () => {
    expect(named(`cat ${at("alpha-site/a")} ${at("alpha-site/b")} ${at("alpha-site/lib/c")}`)).toEqual([
      { project: "alpha-site", heads: "cat" },
    ]);
  });

  it("at most five projects per command", () => {
    const paths = [1, 2, 3, 4, 5, 6].map((i) => at(`site-${i}/a`));
    expect(named(`cat ${paths.join(" ")}`)).toEqual(
      [1, 2, 3, 4, 5].map((i) => ({ project: `site-${i}`, heads: "cat" })),
    );
  });

  it("the first 50 places that name the root are looked at", () => {
    const own = Array.from({ length: 49 }, () => `${MC_PRIMARY_ROOT}a`);
    const command = `cat ${own.join(" ")} ${at("alpha-site/a")} ${at("beta-app/b")}`;
    expect(named(command)).toEqual([{ project: "alpha-site", heads: "cat" }]);
  });

  it("a path that resolves into the agent's own checkout is not recorded", () => {
    expect(named(`cat ${at("alpha-site/../mission-control/src/x.ts")}`)).toEqual([]);
  });

  it("the notes root and /tmp/ are not recorded", () => {
    vi.stubEnv("JARVIS_KB_MIRROR_DIR", at("kb-alpha"));
    try {
      expect(named(`cat ${at("kb-alpha/notes/a.md")} /tmp/alpha-site/a`)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("a failing trace store does not reach the command", () => {
    emit.fail = true;
    expect(() => named(`ls ${at("alpha-site/src")}`)).not.toThrow();
    expect(named(`ls ${at("alpha-site/src")}`)).toEqual([]);
  });
});
