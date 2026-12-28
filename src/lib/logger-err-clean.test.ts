import { describe, expect, it, vi } from "vitest";
import pino from "pino";
import { buildLogger } from "./logger.js";
import { redactSecretText } from "./redact-secrets.js";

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

const SHAPE_A = ["12345".repeat(2), "AA" + "xY3".repeat(11)].join(":");
const SHAPE_B = ["g", "hp", "_"].join("") + "aB3".repeat(12);
const PLACEHOLDER = /\[REDACTED-[^\]]+\]/;
const MARKER = "[not logged: nested too deep or circular]";
const LEFT_OUT = "[not logged: the entries after the first 100]";
const WITHHELD = "error text withheld: it could not be cleaned";

type Json = Record<string, unknown>;

function capture() {
  const lines: string[] = [];
  const sink = { write: (line: string) => void lines.push(line) };
  return { lines, sink };
}

function lineFor(err: unknown): string {
  const { lines, sink } = capture();
  buildLogger(OPTIONS, sink).info({ err }, "failed");
  expect(lines).toHaveLength(1);
  return lines[0]!;
}

function errOf(line: string): Json {
  return (JSON.parse(line) as { err: Json }).err;
}

function expectNoShape(line: string) {
  expect(line).not.toContain(SHAPE_A);
  expect(line).not.toContain(SHAPE_B);
}

describe("buildLogger cleans the texts of a logged error", () => {
  it("the cleaner recognises both invented shapes", () => {
    for (const shape of [SHAPE_A, SHAPE_B]) {
      const out = redactSecretText(`at ${shape} end`, { style: "kind", namedValues: "secret-like" });
      expect(out).not.toContain(shape);
      expect(out).toMatch(PLACEHOLDER);
    }
  });

  it("a nested error is cleaned in message and stack; the outer texts and both types stay", () => {
    const nested = new TypeError(`request to /x/${SHAPE_A}/y failed`);
    expect(nested.stack).toContain(SHAPE_A);
    const line = lineFor(Object.assign(new RangeError("outer text"), { error: nested }));
    expectNoShape(line);
    const err = errOf(line);
    expect(err.type).toBe("RangeError");
    expect(err.message).toBe("outer text");
    const inner = err.error as Json;
    expect(inner.type).toBe("TypeError");
    expect(inner.message).toMatch(PLACEHOLDER);
    expect(inner.stack).toMatch(PLACEHOLDER);
    expect(inner.stack).toContain("\n    at ");
  });

  it("the top-level message and stack are cleaned", () => {
    const line = lineFor(new Error(`bad ${SHAPE_B} here`));
    expectNoShape(line);
    expect(errOf(line).message).toMatch(/^bad \[REDACTED-[^\]]+\] here$/);
    expect(errOf(line).stack).toMatch(PLACEHOLDER);
  });

  it("string, array and plain-object properties are cleaned; other values stay", () => {
    const line = lineFor(
      Object.assign(new Error("e"), {
        url: `/x/${SHAPE_A}`,
        list: [1, `v ${SHAPE_B}`, null],
        request: { headers: { h: SHAPE_A }, retries: 2, ok: false },
      }),
    );
    expectNoShape(line);
    const err = errOf(line) as {
      url: string;
      list: unknown[];
      request: { headers: { h: string }; retries: number; ok: boolean };
    };
    expect(err.url).toMatch(PLACEHOLDER);
    expect(err.list).toEqual([1, expect.stringMatching(PLACEHOLDER), null]);
    expect(err.request.headers.h).toMatch(PLACEHOLDER);
    expect(err.request).toMatchObject({ retries: 2, ok: false });
  });

  it("the errors of an aggregate error are cleaned", () => {
    const line = lineFor(new AggregateError([new Error(SHAPE_A), new TypeError(SHAPE_B)], "many"));
    expectNoShape(line);
    const list = errOf(line).aggregateErrors as Json[];
    expect(list.map((e) => e.type)).toEqual(["Error", "TypeError"]);
    for (const e of list) expect(e.message).toMatch(PLACEHOLDER);
  });

  it("a cause folded into message and stack is cleaned", () => {
    const line = lineFor(new Error("outer", { cause: new Error(`inner ${SHAPE_A}`) }));
    expectNoShape(line);
    expect(errOf(line).message).toMatch(/^outer: inner \[REDACTED-/);
    expect(errOf(line).stack).toMatch(PLACEHOLDER);
  });

  it("text produced by an error's own toJSON is cleaned", () => {
    const line = lineFor(
      Object.assign(new Error("e"), { toJSON: () => ({ config: { url: SHAPE_A } }) }),
    );
    expectNoShape(line);
    expect(errOf(line)).toEqual({ config: { url: expect.stringMatching(PLACEHOLDER) } });
  });

  it("a string and a plain object logged as err are cleaned", () => {
    const text = lineFor(`plain ${SHAPE_A}`);
    expectNoShape(text);
    expect(errOf(text)).toMatch(/^plain \[REDACTED-/);
    const object = lineFor({ reason: SHAPE_B, code: 7 });
    expectNoShape(object);
    expect(errOf(object)).toEqual({ reason: expect.stringMatching(PLACEHOLDER), code: 7 });
  });

  it("a child logger cleans the same way", () => {
    const { lines, sink } = capture();
    const child = buildLogger(OPTIONS, sink).child({ module: "m" });
    child.info({ err: new Error(SHAPE_A) }, "failed");
    expectNoShape(lines[0]!);
    expect(errOf(lines[0]!).message).toMatch(PLACEHOLDER);
    expect(lines[0]).toContain('"module":"m"');
  });

  it("the caller's serializer for another key is kept, the one for err is replaced", () => {
    const { lines, sink } = capture();
    const serializers = { err: () => SHAPE_A, job: () => "short job" };
    buildLogger({ ...OPTIONS, serializers }, sink).info({ err: new Error("e"), job: {} }, "m");
    expectNoShape(lines[0]!);
    expect(errOf(lines[0]!).message).toBe("e");
    expect(lines[0]).toContain('"job":"short job"');
  });
});

describe("buildLogger leaves the rest as the library writes it", () => {
  const shared = { a: 1 };
  it.each([
    ["plain", new Error("boom")],
    [
      "with extra properties",
      Object.assign(new TypeError("bad"), {
        code: "E_X",
        when: new Date(0),
        list: [1, null, undefined, "t"],
        first: shared,
        second: shared,
        skipped: () => 1,
        boxed: Object("text") as unknown,
      }),
    ],
    ["with a nested error", Object.assign(new Error("o"), { error: new RangeError("in") })],
  ])("an ordinary error %s gives a byte-identical line", (_name, err) => {
    const plain = capture();
    pino(OPTIONS, plain.sink).info({ err }, "failed");
    expect(lineFor(err)).toBe(plain.lines[0]);
  });

  it("a harmless name=value pair that the stricter mode would rewrite stays", () => {
    const text = "stopped at token_count=1200 of the budget";
    expect(redactSecretText(text, { style: "kind", namedValues: "any" })).not.toBe(text);
    const err = new Error(text);
    const plain = capture();
    pino(OPTIONS, plain.sink).info({ err }, "failed");
    expect(lineFor(err)).toBe(plain.lines[0]);
    expect(errOf(plain.lines[0]!).message).toBe(text);
  });

  it("a plain object logged as err is written with its own keys only", () => {
    const object = Object.assign(Object.create({ inherited: "i" }) as Json, { own: "o" });
    expect(errOf(lineFor(object))).toEqual({ own: "o" });
  });

  it("an object under another key is written unchanged", () => {
    const wrapped = capture();
    const plain = capture();
    const other = { other: { text: `x ${SHAPE_A}` } };
    buildLogger(OPTIONS, wrapped.sink).info(other, "m");
    pino(OPTIONS, plain.sink).info(other, "m");
    expect(wrapped.lines).toEqual(plain.lines);
  });
});

describe("the walk through a logged error is bounded", () => {
  it("a cyclic property is replaced by the marker", () => {
    const loop: Json = { text: SHAPE_A };
    loop.self = loop;
    const line = lineFor(Object.assign(new Error("e"), { loop }));
    expectNoShape(line);
    expect(errOf(line).loop).toEqual({ text: expect.stringMatching(PLACEHOLDER), self: MARKER });
  });

  it("objects that all refer to each other are written once each", () => {
    const nodes: Json[] = Array.from({ length: 12 }, (_, id) => ({ id }));
    for (const node of nodes) node.links = [...nodes];
    const line = lineFor(Object.assign(new Error("e"), { nodes }));
    expect(line).toContain(MARKER);
    expect(line.length).toBeLessThan(20_000);
  });

  it("what is nested beyond the bound is replaced by the marker", () => {
    let deep: Json = { text: SHAPE_A };
    for (let i = 0; i < 12; i++) deep = { deep };
    const line = lineFor(Object.assign(new Error("e"), { deep, near: { text: SHAPE_B } }));
    expectNoShape(line);
    expect(line).toContain(MARKER);
    expect((errOf(line).near as Json).text).toMatch(PLACEHOLDER);
  });

  it("an error with a cycle and a very long list gives a short line", () => {
    const list = Array.from({ length: 20_000 }, (_, i) => `item ${i}`);
    const holder: Json = { list };
    holder.self = holder;
    const line = lineFor(Object.assign(new Error("e"), { holder }));
    expect(line.length).toBeLessThan(20_000);
    const written = (errOf(line).holder as { list: unknown[] }).list;
    expect(written).toHaveLength(101);
    expect(written[99]).toBe("item 99");
    expect(written[100]).toBe(LEFT_OUT);
  });

  it("a list of 100 items is written whole, one of 101 items is cut", () => {
    const items = Array.from({ length: 101 }, (_, i) => i);
    const whole = items.slice(0, 100);
    const line = lineFor(Object.assign(new Error("e"), { whole, cut: items }));
    expect(errOf(line).whole).toEqual(whole);
    expect(errOf(line).cut).toEqual([...whole, LEFT_OUT]);
  });

  it("an object of 100 keys is written whole, one of 101 keys is cut", () => {
    const entries = Array.from({ length: 101 }, (_, i): [string, number] => [`k${i}`, i]);
    const whole = Object.fromEntries(entries.slice(0, 100));
    const line = lineFor(Object.assign(new Error("e"), { whole, cut: Object.fromEntries(entries) }));
    expect(errOf(line).whole).toEqual(whole);
    expect(errOf(line).cut).toEqual({ ...whole, "[more entries]": LEFT_OUT });
  });

  it("entries after the first 100 are not even read", () => {
    const reads = { list: 0, object: 0 };
    const list = Array.from({ length: 100 }, (_, i) => i);
    Object.defineProperty(list, 100, { get: () => ++reads.list, enumerable: true });
    const object = Object.fromEntries(list.slice(0, 100).map((i) => [`k${i}`, i]));
    Object.defineProperty(object, "last", { get: () => ++reads.object, enumerable: true });
    expect([list.length, Object.keys(object).length]).toEqual([101, 101]);
    const err = errOf(lineFor(Object.assign(new Error("e"), { list, object })));
    expect(reads).toEqual({ list: 0, object: 0 });
    expect((err.list as unknown[])[100]).toBe(LEFT_OUT);
    expect((err.object as Json)["[more entries]"]).toBe(LEFT_OUT);
  });
});

describe("a log call does not throw because of the cleaning", () => {
  it("with a cleaner that throws, the error is written as the fixed message only", async () => {
    try {
      vi.resetModules();
      vi.doMock("./redact-secrets.js", async (importOriginal) => ({
        ...(await importOriginal<typeof import("./redact-secrets.js")>()),
        redactSecretText: () => {
          throw new RangeError("too long");
        },
      }));
      const { buildLogger: build } = await import("./logger.js");
      const { lines, sink } = capture();
      const log = build(OPTIONS, sink);
      expect(() => log.info({ err: new TypeError(SHAPE_A) }, "failed")).not.toThrow();
      expect(lines).toHaveLength(1);
      expectNoShape(lines[0]!);
      expect(Object.entries(errOf(lines[0]!))).toEqual([["message", WITHHELD]]);
    } finally {
      vi.doUnmock("./redact-secrets.js");
      vi.resetModules();
    }
  });

  it("an error whose type cannot be read is written with the fixed message alone", () => {
    const err = Object.defineProperty(new Error(SHAPE_A), "constructor", {
      get() {
        throw new Error(SHAPE_B);
      },
    });
    const line = lineFor(err);
    expectNoShape(line);
    expect(errOf(line)).toEqual({ message: WITHHELD });
  });
});
