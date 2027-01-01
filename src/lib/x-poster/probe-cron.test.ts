import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import client from "prom-client";
import {
  runXProbeTick,
  type XProbeLog,
  type AccountProbe,
} from "./probe-cron.js";

const SILENT: XProbeLog = { info: () => {}, warn: () => {} };

function acct(
  account: string,
  backend: string,
  ok: boolean,
  authExpired = !ok,
): AccountProbe {
  return {
    account,
    probe: {
      healthy: ok,
      unconfigured: false,
      results: [{ backend, ok, detail: ok ? "200" : "401", authExpired }],
    },
  };
}

function tick(
  accounts: AccountProbe[],
  state: Map<string, boolean>,
  notify = vi.fn(async (_text: string) => {}),
) {
  const record = vi.fn();
  return {
    notify,
    record,
    run: () =>
      runXProbeTick({
        probeAll: async () => accounts,
        record,
        notify,
        state,
        log: SILENT,
      }),
  };
}

describe("runXProbeTick (multi-account)", () => {
  it("records health for each account+backend every tick", async () => {
    const t = tick(
      [
        acct("lookin4ward", "cookie", true),
        acct("mexiconecesario", "cookie", true),
      ],
      new Map(),
    );
    await t.run();
    expect(t.record).toHaveBeenCalledWith("lookin4ward", "cookie", true);
    expect(t.record).toHaveBeenCalledWith("mexiconecesario", "cookie", true);
  });

  it("does NOT notify on first sight (no prior state)", async () => {
    const t = tick([acct("lookin4ward", "cookie", false)], new Map());
    await t.run();
    expect(t.notify).not.toHaveBeenCalled();
  });

  it("notifies on healthy→unhealthy with the account and the refresh hint", async () => {
    const state = new Map([["lookin4ward|cookie", true]]);
    const t = tick([acct("lookin4ward", "cookie", false, true)], state);
    await t.run();
    expect(t.notify).toHaveBeenCalledTimes(1);
    expect(t.notify.mock.calls[0][0]).toMatch(/lookin4ward de X no pasó la comprobación/);
    expect(t.notify.mock.calls[0][0]).toMatch(/Hoy hay que pedir que las revisen en el servidor/);
  });

  it("notifies on unhealthy→healthy recovery", async () => {
    const state = new Map([["mexiconecesario|cookie", false]]);
    const t = tick([acct("mexiconecesario", "cookie", true)], state);
    await t.run();
    expect(t.notify).toHaveBeenCalledTimes(1);
    expect(t.notify.mock.calls[0][0]).toMatch(/ya pasa la comprobación/);
  });

  it("is edge-triggered per account+backend: no notify when unchanged", async () => {
    const state = new Map([["lookin4ward|cookie", false]]);
    const t = tick([acct("lookin4ward", "cookie", false)], state);
    await t.run();
    expect(t.notify).not.toHaveBeenCalled();
  });

  it("only flips the account that changed, not its sibling", async () => {
    const state = new Map([
      ["lookin4ward|cookie", true],
      ["mexiconecesario|cookie", true],
    ]);
    const t = tick(
      [
        acct("lookin4ward", "cookie", true),
        acct("mexiconecesario", "cookie", false, true),
      ],
      state,
    );
    await t.run();
    expect(t.notify).toHaveBeenCalledTimes(1);
    expect(t.notify.mock.calls[0][0]).toMatch(/mexiconecesario/);
  });

  it("skips entirely when no account is configured", async () => {
    const t = tick([], new Map());
    await t.run();
    expect(t.record).not.toHaveBeenCalled();
    expect(t.notify).not.toHaveBeenCalled();
  });

  it("never throws when notify rejects (non-fatal)", async () => {
    const state = new Map([["lookin4ward|cookie", true]]);
    const failing = vi.fn(async (_text: string) => {
      throw new Error("router down");
    });
    const t = tick([acct("lookin4ward", "cookie", false)], state, failing);
    await expect(t.run()).resolves.toBeUndefined();
  });
});

describe("every notice is in Spanish and says what to do", () => {
  const DETAIL = "Detalle técnico: ";
  const ENGLISH =
    /\b(backend|unhealthy|healthy|recovered|refresh|log|copy|update|auth|token|expired|cookies|failed|account|the|is|are)\b/i;
  const COMMAND_SHAPE = /`|\/\w|\b[\w-]+\.(com|service|timer|sh|ts|js|json|env|db)\b|_/;

  /** The one text the real tick sends for acct1 by the cookie path. */
  async function notice(ok: boolean, authExpired: boolean, detail: string): Promise<string> {
    const one = acct("acct1", "cookie", ok, authExpired);
    const probe = { ...one.probe, results: [{ backend: "cookie", ok, detail, authExpired }] };
    const t = tick([{ account: "acct1", probe }], new Map([["acct1|cookie", !ok]]));
    await t.run();
    expect(t.notify).toHaveBeenCalledTimes(1);
    return t.notify.mock.calls[0]![0];
  }

  /** The sentence without the technical detail stands on its own. */
  function expectPlainSpanish(text: string, whatToDo: string) {
    const head = text.split(DETAIL)[0]!;
    expect(head).toContain("La cuenta acct1 de X ");
    expect(head).toContain("por la vía cookie");
    expect(head).toContain(whatToDo);
    expect(head).not.toMatch(ENGLISH);
    expect(head).not.toMatch(COMMAND_SHAPE);
    expect(head.length).toBeLessThan(400);
  }

  it("credentials refused: what to do today, no raw detail", async () => {
    const text = await notice(false, true, "401 raw");
    expectPlainSpanish(
      text,
      "Hoy hay que pedir que las revisen en el servidor, y quizá haga falta entrar a X con esa cuenta para renovarlas.",
    );
    expect(text).toContain("así que publicar por ahí puede fallar. El acceso fue rechazado, y lo más probable es que sus credenciales ya no sirvan.");
    expect(text).not.toContain("401 raw");
  });

  it("another failure: no later notice is promised; the raw detail follows, cut at 200", async () => {
    const text = await notice(false, false, `boom ${"x".repeat(500)}`);
    expectPlainSpanish(text, "Puede ser pasajero, pero hay que pedir esta semana que lo revisen en el servidor aunque no llegue otro aviso.");
    expect(text).not.toContain("volvió");
    expect(text.split(DETAIL)[1]).toBe(`boom ${"x".repeat(195)}`);
  });

  it("recovery: nothing to do; the raw detail follows, cut at 200", async () => {
    const text = await notice(true, false, `200 ${"y".repeat(500)}`);
    expectPlainSpanish(text, "ya pasa la comprobación por la vía cookie. No tienes que hacer nada por esta vía.");
    expect(text.split(DETAIL)[1]).toBe(`200 ${"y".repeat(196)}`);
  });

  it("a recovery after a process start sends nothing: the state lives in memory", async () => {
    const t = tick([acct("acct1", "cookie", true)], new Map());
    await t.run();
    expect(t.notify).not.toHaveBeenCalled();
  });

  it("a cut never splits a character, in both notices that carry a detail", async () => {
    const split = `${"x".repeat(199)}😀 tail`;
    for (const ok of [false, true]) {
      expect((await notice(ok, false, split)).split(DETAIL)[1]).toBe("x".repeat(199));
    }
  });

  it("the send sites are the ones proven above: a new one must be added here", () => {
    const source = readFileSync(new URL("./probe-cron.ts", import.meta.url), "utf8");
    expect(source.split("notify(").length - 1).toBe(2);
    expect(source.split("sendBriefingToOwner(").length - 1).toBe(1);
  });
});

describe("runXProbeTick — a swallowed failure is counted", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    errorSpy.mockRestore();
  });

  it("the probe throws → the tick resolves and mc_job_failures_total{job=x-health-probe} goes up by one", async () => {
    const before = await jobFailures("x-health-probe");
    await expect(
      runXProbeTick({
        probeAll: async () => {
          throw new Error("x.com unreachable");
        },
        record: vi.fn(),
        notify: vi.fn(async () => {}),
        state: new Map(),
        log: SILENT,
      }),
    ).resolves.toBeUndefined();
    expect(await jobFailures("x-health-probe")).toBe(before + 1);
  });
});

async function jobFailures(job: string): Promise<number> {
  const metric = client.register.getSingleMetric("mc_job_failures_total");
  if (!metric) return 0;
  const { values } = await metric.get();
  return values.find((v) => v.labels.job === job)?.value ?? 0;
}
