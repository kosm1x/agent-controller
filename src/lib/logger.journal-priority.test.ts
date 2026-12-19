import { describe, expect, it, vi } from "vitest";
import pino from "pino";
import { buildLogger } from "./logger.js";
import { journalLinePrefix } from "./journal-priority.js";

const OPTIONS: pino.LoggerOptions = {
  level: "trace",
  formatters: {
    level(label) {
      return { level: label };
    },
  },
  timestamp: () => ',"time":"2026-12-19T00:00:00.000Z"',
  base: { pid: 1, hostname: "h" },
};

function capture() {
  const lines: string[] = [];
  const sink = { write: (line: string) => void lines.push(line) };
  return { lines, sink };
}

const LEVELS = [
  ["fatal", "<3>"],
  ["error", "<3>"],
  ["warn", "<4>"],
  ["info", ""],
  ["debug", ""],
  ["trace", ""],
] as const;

describe("buildLogger with a sink", () => {
  it("error and fatal lines start with <3>, warn with <4>, info, debug and trace with nothing", () => {
    const { lines, sink } = capture();
    const log = buildLogger(OPTIONS, sink);
    for (const [level] of LEVELS) log[level]({ a: 1 }, `${level} message`);
    expect(lines).toHaveLength(LEVELS.length);
    LEVELS.forEach(([level, prefix], i) => {
      expect(lines[i]!.startsWith(`${prefix}{"level":"${level}"`)).toBe(true);
    });
  });

  it("the text after the prefix is byte-identical to the same call through a logger without the prefix", () => {
    const wrapped = capture();
    const plain = capture();
    const log = buildLogger(OPTIONS, wrapped.sink);
    const ref = pino(OPTIONS, plain.sink);
    for (const [level] of LEVELS) {
      log[level]({ a: 1, s: "x\ny" }, "same text");
      ref[level]({ a: 1, s: "x\ny" }, "same text");
    }
    expect(plain.lines).toHaveLength(LEVELS.length);
    LEVELS.forEach(([, prefix], i) => {
      expect(wrapped.lines[i]).toBe(prefix + plain.lines[i]);
    });
  });

  it("one call is one write of one newline-terminated line, also with an error object", () => {
    const { lines, sink } = capture();
    const log = buildLogger(OPTIONS, sink);
    log.error({ err: new Error("boom") }, "failed");
    log.error(new Error("bare"));
    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line.startsWith("<3>")).toBe(true);
      expect(line.indexOf("\n")).toBe(line.length - 1);
    }
    const first = JSON.parse(lines[0]!.slice(3)) as { err: { stack: string }; msg: string };
    expect(first.msg).toBe("failed");
    expect(first.err.stack).toContain("boom");
    expect(first.err.stack).toContain("\n    at ");
  });

  it("a child logger writes the same prefixes", () => {
    const { lines, sink } = capture();
    const child = buildLogger(OPTIONS, sink).child({ module: "m" });
    child.error("e");
    child.warn("w");
    child.info("i");
    expect(lines.map((l) => l.slice(0, 3))).toEqual(["<3>", "<4>", '{"l']);
    expect(lines.every((l) => l.includes('"module":"m"'))).toBe(true);
  });

  it("the level filter still applies: a debug call at level info writes nothing", () => {
    const { lines, sink } = capture();
    const log = buildLogger({ ...OPTIONS, level: "info" }, sink);
    log.debug("hidden");
    log.trace("hidden");
    expect(lines).toEqual([]);
  });

  it("flush reaches the sink's flush", () => {
    const flush = vi.fn((cb?: (err?: Error) => void) => cb?.());
    const log = buildLogger(OPTIONS, { write: () => {}, flush });
    const done = vi.fn();
    log.flush(done);
    expect(flush).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it("a fatal call reaches the sink's flushSync once, after the line was written", () => {
    const events: string[] = [];
    const log = buildLogger(OPTIONS, {
      write: (line) => void events.push(`write ${line.slice(0, 3)}`),
      flushSync: () => void events.push("flushSync"),
    });
    log.fatal("down");
    expect(events).toEqual(["write <3>", "flushSync"]);
  });

  it("an error call does not call the sink's flushSync", () => {
    const flushSync = vi.fn();
    const log = buildLogger(OPTIONS, { write: () => {}, flushSync });
    log.error("e");
    expect(flushSync).not.toHaveBeenCalled();
  });

  it("a sink without flushSync and flush takes a fatal call and a flush call without throwing", () => {
    const { lines, sink } = capture();
    const log = buildLogger(OPTIONS, sink);
    const done = vi.fn();
    expect(() => log.fatal("down")).not.toThrow();
    expect(() => log.flush(done)).not.toThrow();
    expect(lines).toHaveLength(1);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it("flushSync is looked up on the sink at each call", () => {
    const oldFlushSync = vi.fn();
    const newFlushSync = vi.fn();
    const sink = { write: () => {}, flushSync: oldFlushSync };
    const log = buildLogger(OPTIONS, sink);
    sink.flushSync = newFlushSync;
    log.fatal("down");
    expect(newFlushSync).toHaveBeenCalledTimes(1);
    expect(oldFlushSync).not.toHaveBeenCalled();
  });

  it("write is looked up on the sink at each call", () => {
    const oldWrite = vi.fn();
    const newWrite = vi.fn();
    const sink = { write: oldWrite };
    const log = buildLogger(OPTIONS, sink);
    sink.write = newWrite;
    log.error("e");
    expect(newWrite).toHaveBeenCalledTimes(1);
    expect((newWrite.mock.calls[0]![0] as string).startsWith('<3>{"level":"error"')).toBe(true);
    expect(oldWrite).not.toHaveBeenCalled();
  });
});

describe("the module logger when stdout is the journal", () => {
  it("writes through the prefixing object to the sink pino.destination made for descriptor 1", async () => {
    const isTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    const inner = { write: vi.fn(), flush: vi.fn(), flushSync: vi.fn() };
    const destination = vi
      .spyOn(pino, "destination")
      .mockReturnValue(inner as unknown as ReturnType<typeof pino.destination>);
    try {
      Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
      vi.resetModules();
      vi.doMock("./journal-priority.js", async (importOriginal) => ({
        ...(await importOriginal<typeof import("./journal-priority.js")>()),
        stdoutIsJournal: () => true,
      }));
      const { logger } = await import("./logger.js");
      expect(destination).toHaveBeenCalledTimes(1);
      expect(destination).toHaveBeenCalledWith(1);
      const stream = (logger as unknown as Record<symbol, { write(line: string): void }>)[
        pino.symbols.streamSym
      ]!;
      expect(stream).not.toBe(inner);
      stream.write('{"level":"error","msg":"m"}\n');
      expect(inner.write).toHaveBeenCalledWith('<3>{"level":"error","msg":"m"}\n');
    } finally {
      vi.doUnmock("./journal-priority.js");
      vi.resetModules();
      if (isTTY) Object.defineProperty(process.stdout, "isTTY", isTTY);
      else delete (process.stdout as { isTTY?: boolean }).isTTY;
      destination.mockRestore();
    }
  });
});

describe("journalLinePrefix", () => {
  it("maps each level word at the start of the line", () => {
    for (const [level, prefix] of LEVELS) {
      expect(journalLinePrefix(`{"level":"${level}","time":"t","msg":"m"}\n`)).toBe(prefix);
    }
  });

  it("gives no prefix to a line that does not start with the level key", () => {
    expect(journalLinePrefix('{"time":"t","level":"error","msg":"m"}\n')).toBe("");
    expect(journalLinePrefix('{"level":50,"msg":"m"}\n')).toBe("");
    expect(journalLinePrefix("error: plain text\n")).toBe("");
  });

  it("gives no prefix to an empty line", () => {
    expect(journalLinePrefix("")).toBe("");
  });

  it("gives no prefix to an info line whose message says error", () => {
    expect(journalLinePrefix('{"level":"info","time":"t","msg":"error fatal warn"}\n')).toBe("");
  });
});
