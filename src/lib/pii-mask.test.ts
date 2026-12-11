import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  emailMaskStepsForTest,
  maskLabelledDigits,
  maskOtherEmails,
  maskOthersPii,
} from "./pii-mask.js";

const prevAllow = process.env.JME_REDACT_ALLOW_EMAILS;
beforeEach(() => {
  delete process.env.JME_REDACT_ALLOW_EMAILS;
});
afterEach(() => {
  if (prevAllow === undefined) delete process.env.JME_REDACT_ALLOW_EMAILS;
  else process.env.JME_REDACT_ALLOW_EMAILS = prevAllow;
});

describe("maskOtherEmails", () => {
  it.each([
    ["mail ana.lopez@example.com hoy", "mail [email] hoy"],
    ["a+b_c%d-e@mail.site.example.org, x@y.io", "[email], [email]"],
  ])("masks %s", (input, expected) => {
    expect(maskOtherEmails(input)).toBe(expected);
  });

  it("keeps allow-listed addresses (trimmed, any case, read per call)", () => {
    const text = "Owner.Ops@example.com y ana.lopez@example.com";
    expect(maskOtherEmails(text)).toBe("[email] y [email]");
    process.env.JME_REDACT_ALLOW_EMAILS = " owner.ops@example.com , other@example.org";
    expect(maskOtherEmails(text)).toBe("Owner.Ops@example.com y [email]");
  });

  it.each(["no address here", "user@localhost", "@example.com", "a@b.c"])(
    "leaves %s alone",
    (input) => {
      expect(maskOtherEmails(input)).toBe(input);
    },
  );
});

describe("maskLabelledDigits", () => {
  it.each([
    ["CLABE 012180001234567897", "CLABE [digits]"],
    ["member id 160656642", "member id [digits]"],
    ["app_swid=160656642123", "app_swid=[digits]"],
    ["número de cuenta: 12345678", "número de cuenta: [digits]"],
    ["tarjetas 1234567812345678", "tarjetas [digits]"],
  ])("masks %s", (input, expected) => {
    expect(maskLabelledDigits(input)).toBe(expected);
  });

  it.each([
    "phone +52 1 000 000 0000",
    "zip 1234567 is seven digits",
    "member 160656642 listed",
    "the batch shipped 12345678 rows",
    "the identity 12345678", // "id" inside a word is not the keyword
    `id ${"x".repeat(40)} 12345678`, // keyword more than 40 chars before
  ])("leaves %s alone", (input) => {
    expect(maskLabelledDigits(input)).toBe(input);
  });
});

describe("maskOthersPii", () => {
  it("applies both rules", () => {
    expect(
      maskOthersPii("12345678 filas, ana.lopez@example.com, clabe 012180001234567897"),
    ).toBe("12345678 filas, [email], clabe [digits]");
  });

  it.each(["", "@", String.fromCharCode(0, 0xffff), "1".repeat(1_000)])(
    "returns a string for odd input without throwing",
    (input) => {
      expect(typeof maskOthersPii(input)).toBe("string");
    },
  );
});

// ---------------------------------------------------------------------------
// The address scan against the global pattern it replaced (test-only copy).
// ---------------------------------------------------------------------------

const OLD_EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
function oldMaskOtherEmails(text: string): string {
  const allowedEmails = new Set(
    (process.env.JME_REDACT_ALLOW_EMAILS ?? "")
      .split(",")
      .map((e) => e.trim().toLowerCase())
      .filter(Boolean),
  );
  return text.replace(OLD_EMAIL_RE, (email) =>
    allowedEmails.has(email.toLowerCase()) ? email : "[email]",
  );
}

const ALLOW_SETTINGS = [undefined, " owner.ops@example.com , other@example.org"];

/** Inputs of `old` and `new` that differ, under each allow-list setting. */
function differences(inputs: string[]): string[] {
  const out: string[] = [];
  for (const allow of ALLOW_SETTINGS) {
    if (allow === undefined) delete process.env.JME_REDACT_ALLOW_EMAILS;
    else process.env.JME_REDACT_ALLOW_EMAILS = allow;
    for (const input of inputs) {
      if (maskOtherEmails(input) !== oldMaskOtherEmails(input)) out.push(input);
      if (maskOthersPii(input) !== maskLabelledDigits(oldMaskOtherEmails(input))) {
        out.push(`pii: ${input}`);
      }
    }
  }
  return out;
}

/** mulberry32: a fixed-seed generator, so the corpus is the same on every run. */
function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PIECES = [
  "a", "b", "Z", "x", "co", "com", "io", "1", "0", "9",
  ".", "..", "_", "%", "+", "-", "@", "@@", " ", ", ",
  "é", "ñ", "Ü", "ana@b.co", "x@y.c", "card 4152313123456789",
  "owner.ops@example.com", "OWNER.OPS@EXAMPLE.COM", "Owner.Ops@Example.Com",
  "clabe 012180001234567897",
];

function corpus(size: number): string[] {
  const rnd = seeded(0x5eed);
  const out: string[] = [];
  for (let i = 0; i < size; i++) {
    let s = "";
    const len = 1 + Math.floor(rnd() * 24);
    for (let j = 0; j < len; j++) s += PIECES[Math.floor(rnd() * PIECES.length)];
    out.push(s);
  }
  return out;
}

describe("maskOtherEmails matches the old global pattern byte for byte", () => {
  it("on every existing case", () => {
    expect(
      differences([
        "mail ana.lopez@example.com hoy",
        "a+b_c%d-e@mail.site.example.org, x@y.io",
        "Owner.Ops@example.com y ana.lopez@example.com",
        "no address here",
        "user@localhost",
        "@example.com",
        "a@b.c",
        "escribe a ana.lopez@example.com hoy",
        "de Owner.Ops@example.com para ana.lopez@example.com",
        "Usuario: el correo de Ana es ana.lopez@example.com",
        "mail Owner.Ops@example.com and user30@example.com",
        "12345678 filas, ana.lopez@example.com, clabe 012180001234567897",
        "CLABE 012180001234567897",
        "app_swid=160656642123",
        "phone +52 1 000 000 0000",
      ]),
    ).toEqual([]);
  });

  it("on the step-order and edge cases", () => {
    expect(
      differences([
        "card 4152313123456789",
        "abcdefghijklmnopqrstuvwxyz0123456789@example.com",
        "1tA3tFpvqshigaSGDHual_BkPq2mQ2sp9aSQ6KXSzipA@x.io",
        `${"x".repeat(40)}9@example.com`,
        "a@b.com_x@y.org",
        "a@b.com.x@y.org",
        "a@b..co",
        "a@.com",
        "a@@b.com",
        "a@b.com.",
        "a@b.c.de",
        "a@b.co1.de",
        "a@b-c.d-e.fg",
        "a@b.cOm9",
        "@a@b.co@c.de@",
        "x.@y.co.",
        "é@b.co ñ@c.de",
      ]),
    ).toEqual([]);
  });

  it("on a fixed-seed corpus of 24 000 strings, under both allow-list settings", () => {
    const inputs = corpus(24_000);
    expect(differences(inputs)).toEqual([]);
    // Not vacuous: the corpus masks addresses and keeps allow-listed ones.
    delete process.env.JME_REDACT_ALLOW_EMAILS;
    const masked = inputs.filter((s) => maskOtherEmails(s).includes("[email]")).length;
    process.env.JME_REDACT_ALLOW_EMAILS = "owner.ops@example.com";
    const kept = inputs.filter((s) => /owner\.ops@example\.com/i.test(maskOtherEmails(s))).length;
    expect(masked).toBeGreaterThan(5_000);
    expect(kept).toBeGreaterThan(1_000);
  });
});

describe("maskOtherEmails work grows linearly (steps counted, no clock)", () => {
  it("one step per character on a text with no @, 200 000 digits included", () => {
    maskOtherEmails("1".repeat(1_000));
    expect(emailMaskStepsForTest()).toBe(1_000);
    const n = 200_000;
    expect(maskOtherEmails("1".repeat(n))).toBe("1".repeat(n));
    expect(emailMaskStepsForTest()).toBe(n);
  });

  it.each([
    ["a long local part, a bare @, a long domain with no dot", (k: number) => `${"x".repeat(k)}@${"y".repeat(k)}`],
    ["many @ with one-char parts", (k: number) => "1@".repeat(k)],
    ["dots and hyphens around one @", (k: number) => `${"a.".repeat(k)}@${"b-".repeat(k)}`],
    ["many addresses", (k: number) => "a@b.co ".repeat(k)],
  ])("at most 4 steps per character: %s", (_label, make) => {
    for (const k of [10_000, 100_000]) {
      const text = make(k);
      maskOtherEmails(text);
      const steps = emailMaskStepsForTest();
      expect(steps).toBeGreaterThanOrEqual(text.length);
      expect(steps).toBeLessThanOrEqual(4 * text.length);
    }
  });
});
