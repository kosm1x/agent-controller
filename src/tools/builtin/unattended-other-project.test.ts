/**
 * The four tools that ask the other-project refusal (operator ruling
 * 2026-12-22): file_write, file_edit and file_delete hand it the resolved path
 * they are about to change, shell_exec the write targets its check resolved,
 * and each returns the refusal instead of acting.
 *
 * The file tools run on a throwaway notes folder with a stand-in refusal; the
 * shell cases use the real refusal with the check and the child replaced: no
 * program is started, and the other-project paths are text only.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** `answer`: what the stand-in returns; null hands the call to the real function. */
const guard = vi.hoisted(() => ({ answer: null as string | null, calls: [] as unknown[][] }));
const count = vi.hoisted(() => ({ shellWrites: [] as unknown[][], names: [] as string[] }));
const flail = vi.hoisted(() => ({ recorded: [] as string[] }));
const check = vi.hoisted(() => ({ targets: [] as string[], refusal: null as string | null }));
const child = vi.hoisted(() => ({ commands: [] as string[] }));

vi.mock("./unattended-writes.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./unattended-writes.js")>();
  return {
    ...actual,
    otherProjectRefusal: (...args: Parameters<typeof actual.otherProjectRefusal>) => {
      guard.calls.push(args);
      return guard.answer ?? actual.otherProjectRefusal(...args);
    },
  };
});
vi.mock("./project-write-count.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./project-write-count.js")>();
  return {
    ...actual,
    recordProjectWrite: () => {},
    recordShellWrites: (...args: unknown[]) => {
      count.shellWrites.push(args);
    },
    recordShellProjectNames: (command: string) => {
      count.names.push(command);
      actual.recordShellProjectNames(command);
    },
  };
});
vi.mock("../flailing-guard.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../flailing-guard.js")>()),
  recordCall: (command: string) => {
    flail.recorded.push(command);
  },
}));
vi.mock("./shell-check-runner.js", () => ({
  checkShellCommand: async (_command: string, opts: { writeTargets?: string[] } = {}) => {
    opts.writeTargets?.push(...check.targets);
    return check.refusal === null ? { allowed: true } : { allowed: false, reason: check.refusal };
  },
}));
vi.mock("../../lib/secret-refs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/secret-refs.js")>()),
  secretEnvForCommand: () => ({}),
}));
vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  const { EventEmitter } = await import("node:events");
  return {
    ...actual,
    // A stand-in child without a pid: it closes on the next turn with 0.
    spawn: (_file: string, args: string[]) => {
      child.commands.push(args[1]!);
      const c = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        pid: undefined,
        kill: () => true,
      });
      setImmediate(() => c.emit("close", 0, null));
      return c;
    },
  };
});

import { closeDatabase, getDatabase, initDatabase } from "../../db/index.js";
import { runWithExecutionContext, TaskExecutionContext } from "../../inference/execution-context.js";
import { fileEditTool } from "./code-editing.js";
import { fileDeleteTool, fileWriteTool } from "./file.js";
import { shellTool } from "./shell.js";

const REFUSAL = JSON.stringify({ error: "synthetic refusal" });

let kbDir: string;

beforeEach(() => {
  kbDir = realpathSync(mkdtempSync(join(tmpdir(), "mc-unattended-other-project-test-")));
  process.env.JARVIS_KB_MIRROR_DIR = kbDir;
  initDatabase(":memory:");
  guard.answer = null;
  guard.calls = [];
  count.shellWrites = [];
  count.names = [];
  flail.recorded = [];
  check.targets = [];
  check.refusal = null;
  child.commands = [];
});

afterEach(() => {
  closeDatabase();
  rmSync(kbDir, { recursive: true, force: true });
  delete process.env.JARVIS_KB_MIRROR_DIR;
});

describe("the file tools ask before they change the disk", () => {
  /** The same file through a linked folder (`path`) and by its real path. */
  let path: string;
  let real: string;

  beforeEach(() => {
    mkdirSync(join(kbDir, "folder"));
    symlinkSync(join(kbDir, "folder"), join(kbDir, "link"));
    path = join(kbDir, "link", "a.txt");
    real = join(kbDir, "folder", "a.txt");
  });

  it("file_write", async () => {
    // A missing parent folder: a refused write does not create it either.
    const nested = join(kbDir, "link", "new", "a.txt");
    const nestedReal = join(kbDir, "folder", "new", "a.txt");
    guard.answer = REFUSAL;
    expect(await fileWriteTool.execute({ path: nested, content: "x" })).toBe(REFUSAL);
    expect(guard.calls).toEqual([[[nestedReal]]]);
    expect(existsSync(join(kbDir, "folder", "new"))).toBe(false);

    guard.answer = null;
    expect(JSON.parse(await fileWriteTool.execute({ path: nested, content: "x" }))).toEqual({
      path: nested,
      bytes_written: 1,
    });
    expect(readFileSync(nestedReal, "utf-8")).toBe("x");
  });

  it("file_edit", async () => {
    writeFileSync(real, "before");
    const edit = { path, old_string: "before", new_string: "after" };
    guard.answer = REFUSAL;
    expect(await fileEditTool.execute(edit)).toBe(REFUSAL);
    expect(guard.calls).toEqual([[[real]]]);
    expect(readFileSync(real, "utf-8")).toBe("before");

    guard.answer = null;
    expect(JSON.parse(await fileEditTool.execute(edit)).error).toBeUndefined();
    expect(readFileSync(real, "utf-8")).toBe("after");
  });

  it("file_delete", async () => {
    writeFileSync(real, "x");
    guard.answer = REFUSAL;
    expect(await fileDeleteTool.execute({ path })).toBe(REFUSAL);
    expect(guard.calls).toEqual([[[real], kbDir]]);
    expect(existsSync(real)).toBe(true);

    guard.answer = null;
    expect(JSON.parse(await fileDeleteTool.execute({ path }))).toEqual({ deleted: real, type: "file" });
    expect(existsSync(real)).toBe(false);
  });
});

describe("shell_exec asks before it runs the command", () => {
  const OTHER = "/root/claude/zz-synthetic-site/a";
  const scheduled = new TaskExecutionContext("t-sched", false);
  const operatorChat = new TaskExecutionContext("t-op", true, { routerRoot: true, chatOrigin: true });
  const run = (ctx: TaskExecutionContext, command: string): Promise<string> =>
    runWithExecutionContext(ctx, () => shellTool.execute({ command }));
  const named = (): unknown[] =>
    (
      getDatabase()
        .prepare("SELECT attrs FROM task_trace_events WHERE name = 'shell.project_named' ORDER BY id")
        .all() as { attrs: string }[]
    ).map((r) => JSON.parse(r.attrs));

  it("a run nobody attends: a command with an other-project write target is refused and not run", async () => {
    check.targets = ["/tmp/a", OTHER];
    expect(JSON.parse(await run(scheduled, "true"))).toEqual({
      error:
        "a run nobody attends cannot write into another project's folder (zz-synthetic-site); report this instead of trying another way",
    });
    expect(guard.calls).toEqual([[["/tmp/a", OTHER]]]);
    expect(child.commands).toEqual([]);
    expect(flail.recorded).toEqual([]);
    expect(count.shellWrites).toEqual([]);
    expect(count.names).toEqual([]);
  });

  it("a run nobody attends: a command the check refuses is not run and its text is not counted", async () => {
    check.refusal = "synthetic reason";
    expect(JSON.parse(await run(scheduled, `/usr/bin/true ${OTHER}`))).toEqual({
      error: "Command blocked by security policy: synthetic reason",
    });
    expect(child.commands).toEqual([]);
    expect(count.names).toEqual([]);
    expect(named()).toEqual([]);
  });

  it("an operator chat: the same command runs", async () => {
    check.targets = ["/tmp/a", OTHER];
    expect(JSON.parse(await run(operatorChat, "true")).exit_code).toBe(0);
    expect(child.commands).toEqual(["true"]);
    expect(flail.recorded).toEqual(["true"]);
    expect(count.shellWrites).toEqual([[["/tmp/a", OTHER], 0]]);
  });

  it("a run nobody attends: a command with harmless write targets runs and its text is counted once", async () => {
    check.targets = ["/tmp/a"];
    const command = `/usr/bin/true ${OTHER}`;
    expect(JSON.parse(await run(scheduled, command)).exit_code).toBe(0);
    expect(child.commands).toEqual([command]);
    expect(count.names).toEqual([command]);
    expect(named()).toEqual([{ project: "zz-synthetic-site", heads: "true" }]);
  });

  it("an operator chat: a command that names another project leaves no record of its text", async () => {
    check.targets = ["/tmp/a"];
    expect(JSON.parse(await run(operatorChat, `/usr/bin/true ${OTHER}`)).exit_code).toBe(0);
    expect(named()).toEqual([]);
  });
});
