/**
 * Where a stored credential is sent (secret-ref-hosts.ts), on the real schema
 * in memory. The trace emitter is a spy, so a test reads the events a call
 * would write. Every name, host and value here is made up.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";

vi.mock("../observability/task-trace.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../observability/task-trace.js")>();
  return { ...actual, emitTraceEvent: vi.fn() };
});

// The recorder's own warning is a spy; every other logger is the real one.
const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock("./logger.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./logger.js")>();
  return {
    ...actual,
    createLogger: (...args: Parameters<typeof actual.createLogger>) =>
      args[0] === "secret-ref-hosts" ? { warn } : actual.createLogger(...args),
  };
});

import { inspect } from "node:util";
import { closeDatabase, initDatabase } from "../db/index.js";
import { emitTraceEvent } from "../observability/task-trace.js";
import { enterRunToolContext } from "../tools/rule-of-two.js";
import { noteSecretRefUse } from "./secret-ref-hosts.js";

let db: Database.Database;

beforeEach(() => {
  db = initDatabase(":memory:");
  vi.mocked(emitTraceEvent).mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
  closeDatabase();
});

/** Notes one call inside a run and returns the attributes of the events it wrote. */
function note(tool: string, args: Record<string, unknown>): unknown[] {
  vi.mocked(emitTraceEvent).mockClear();
  enterRunToolContext("t-refs", () => noteSecretRefUse(tool, args));
  const events = vi.mocked(emitTraceEvent).mock.calls.map(([event]) => event);
  for (const event of events) {
    expect(event).toMatchObject({ taskId: "t-refs", name: "tool.secret_ref_used", tool });
  }
  return events.map((event) => event.attrs);
}

function storedRows(): unknown[] {
  return db.prepare("SELECT value FROM safeguard_state").pluck().all();
}

/** The recorded sites, read from the only row the module may write. */
function sites(): unknown {
  const rows = storedRows();
  expect(rows).toHaveLength(1);
  return JSON.parse(rows[0] as string);
}

const ALPHA = { Authorization: "Bearer {{SECRET_ALPHA}}" };

describe("noteSecretRefUse", () => {
  it("touches neither the database nor the trace without a reference", () => {
    const prepare = vi.spyOn(db, "prepare");
    expect(note("http_fetch", { url: "https://api.example.test/v1" })).toEqual([]);
    expect(prepare).not.toHaveBeenCalled();
  });

  it("first, same and other per name; other leaves the recorded site as it was", () => {
    const tool = "http_fetch";
    const ref = "SECRET_ALPHA";
    expect(note(tool, { url: "https://api.example.test/a", headers: ALPHA })).toEqual([
      { tool, ref, binding: "first", host: "api.example.test" },
    ]);
    expect(sites()).toEqual({ SECRET_ALPHA: "api.example.test" });

    expect(note(tool, { url: "https://api.example.test/b", headers: ALPHA })).toEqual([
      { tool, ref, binding: "same", host: "api.example.test" },
    ]);
    expect(sites()).toEqual({ SECRET_ALPHA: "api.example.test" });

    const other = { tool, ref, binding: "other", host: "else.example.test", bound_host: "api.example.test" };
    expect(note(tool, { url: "https://else.example.test/", headers: ALPHA })).toEqual([other]);
    expect(sites()).toEqual({ SECRET_ALPHA: "api.example.test" });
    expect(note(tool, { url: "https://else.example.test/", headers: ALPHA })).toEqual([other]);
  });

  it("writes the sites on first only", () => {
    note("http_fetch", { url: "https://api.example.test/", headers: ALPHA });
    const prepare = vi.spyOn(db, "prepare");
    note("http_fetch", { url: "https://api.example.test/", headers: ALPHA });
    note("http_fetch", { url: "https://else.example.test/", headers: ALPHA });
    expect(prepare.mock.calls.map(([sql]) => sql.slice(0, 6))).toEqual(["SELECT", "SELECT"]);
  });

  it("judges two names of one call each on its own, a repeated name once", () => {
    note("browser__goto", { url: "https://api.example.test/?k={{SECRET_ALPHA}}" });
    const url = "https://two.example.test/?a={{SECRET_ALPHA}}&b={{SECRET_BETA_2}}&c={{SECRET_ALPHA}}";
    expect(note("playwright__browser_navigate", { url })).toEqual([
      expect.objectContaining({ ref: "SECRET_ALPHA", binding: "other", bound_host: "api.example.test" }),
      expect.objectContaining({ ref: "SECRET_BETA_2", binding: "first", host: "two.example.test" }),
    ]);
    expect(sites()).toEqual({ SECRET_ALPHA: "api.example.test", SECRET_BETA_2: "two.example.test" });
  });

  it("keeps the lower-cased host name only: no user, port, path or query", () => {
    const url = "https://someone:words@API.Example.Test:8443/private/path?q=words#part";
    expect(note("http_fetch", { url, headers: ALPHA, body: "body text" })).toEqual([
      { tool: "http_fetch", ref: "SECRET_ALPHA", binding: "first", host: "api.example.test" },
    ]);
    expect(sites()).toEqual({ SECRET_ALPHA: "api.example.test" });
  });

  it.each([
    ["user name", "https://{{SECRET_ALPHA}}@api.example.test/"],
    ["secret part", "https://someone:{{SECRET_ALPHA}}@api.example.test/"],
  ])("a reference in the %s of the address is no_host and stores nothing", (_part, url) => {
    expect(note("http_fetch", { url })).toEqual([{ tool: "http_fetch", ref: "SECRET_ALPHA", binding: "no_host" }]);
    expect(storedRows()).toEqual([]);
  });

  it("a host of 253 characters is known, a longer one is no_host and stores nothing", () => {
    const longest = `${"a.".repeat(124)}atest`;
    expect(longest).toHaveLength(253);
    expect(note("http_fetch", { url: `https://a${longest}/`, headers: ALPHA })).toEqual([
      { tool: "http_fetch", ref: "SECRET_ALPHA", binding: "no_host" },
    ]);
    expect(storedRows()).toEqual([]);
    expect(note("http_fetch", { url: `https://${longest}/`, headers: ALPHA })).toEqual([
      { tool: "http_fetch", ref: "SECRET_ALPHA", binding: "first", host: longest },
    ]);
  });

  it.each([
    ["an unparsable url", "http_fetch", { url: "not a url {{SECRET_ALPHA}}" }],
    ["a reference inside the host", "http_fetch", { url: "https://{{SECRET_ALPHA}}.example.test/x" }],
    ["a url without a host", "browser__goto", { url: "data:text/plain,{{SECRET_ALPHA}}" }],
    ["no url", "browser__fill", { selector: "#p", value: "{{SECRET_ALPHA}}" }],
    ["a url on a tool that does not navigate", "browser__fill", { url: "https://api.example.test/", value: "{{SECRET_ALPHA}}" }],
  ])("%s is no_host and stores nothing", (_case, tool, args) => {
    expect(note(tool, args)).toEqual([{ tool, ref: "SECRET_ALPHA", binding: "no_host" }]);
    expect(storedRows()).toEqual([]);
  });

  it("a command is recorded per name without a host and stores nothing", () => {
    const command = 'curl -H "K: $SECRET_ALPHA" -d "${SECRET_BETA}" https://api.example.test/{{SECRET_GAMMA}}';
    expect(note("shell_exec", { command, url: "https://api.example.test/" })).toEqual([
      { tool: "shell_exec", ref: "SECRET_ALPHA", binding: "command" },
      { tool: "shell_exec", ref: "SECRET_BETA", binding: "command" },
    ]);
    expect(storedRows()).toEqual([]);
  });

  it("a tool outside both groups records nothing", () => {
    const args = { url: "https://api.example.test/", text: "{{SECRET_ALPHA}} $SECRET_ALPHA" };
    expect(note("file_write", args)).toEqual([]);
    expect(storedRows()).toEqual([]);
  });

  it("the task id hint keys the event of every binding outside a run only; without one the site is still stored", () => {
    const send = (url: string, hint?: string) => noteSecretRefUse("http_fetch", { url, headers: ALPHA }, hint);
    send("https://api.example.test/");
    expect(emitTraceEvent).not.toHaveBeenCalled();
    expect(sites()).toEqual({ SECRET_ALPHA: "api.example.test" });

    noteSecretRefUse("http_fetch", { url: "https://api.example.test/{{SECRET_BETA}}" }, "t-hint");
    send("https://api.example.test/", "t-hint");
    send("https://else.example.test/", "t-hint");
    send("no url", "t-hint");
    noteSecretRefUse("shell_exec", { command: "echo $SECRET_ALPHA" }, "t-hint");
    enterRunToolContext("t-refs", () => send("https://api.example.test/", "t-hint"));
    const events = vi.mocked(emitTraceEvent).mock.calls.map(([e]) => [e.taskId, e.attrs?.binding]);
    expect(events).toEqual([
      ["t-hint", "first"],
      ["t-hint", "same"],
      ["t-hint", "other"],
      ["t-hint", "no_host"],
      ["t-hint", "command"],
      ["t-refs", "same"],
    ]);
  });

  it("never throws:a failing database, a failing trace, arguments that do not serialise", () => {
    const args = { url: "https://api.example.test/", headers: ALPHA };
    const prepare = vi.spyOn(db, "prepare").mockImplementation(() => {
      throw new Error("made-up database failure");
    });
    expect(() => note("http_fetch", args)).not.toThrow();
    expect(prepare).toHaveBeenCalled();
    prepare.mockRestore();

    vi.mocked(emitTraceEvent).mockImplementationOnce(() => {
      throw new Error("made-up trace failure");
    });
    expect(() => note("http_fetch", args)).not.toThrow();
    expect(emitTraceEvent).toHaveBeenCalledTimes(1);

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => note("http_fetch", circular)).not.toThrow();
  });

  it("the failure warning holds the tool and the error's kind, not its message or an argument", () => {
    warn.mockClear();
    vi.spyOn(db, "prepare").mockImplementation(() => {
      throw new RangeError("marker-in-message");
    });
    const args = {
      url: "https://api.example.test/marker-in-path",
      headers: { "X-Made-Up": "marker-in-header {{SECRET_ALPHA}}" },
    };
    expect(() => note("http_fetch", args)).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    // inspect, not JSON: JSON would hide the message of a logged Error object.
    const line = inspect(warn.mock.calls, { depth: null });
    expect(line).toContain("http_fetch");
    expect(line).toContain("RangeError");
    expect(line).not.toMatch(/marker|example\.test|X-Made-Up|SECRET_|headers|url/);
  });
});
