/**
 * The Spanish alert texts: parity with monitoring/alerts.yml, and what the
 * operator receives through the poller's entry point (fetch and send injected).
 */
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../messaging/index.js", () => ({ getRouter: () => null }));

import { formatForTelegram } from "../messaging/formatter.js";
import { rituals } from "./config.js";
import {
  _resetAlertNotifierState,
  runPrometheusAlertPoll,
  type PromAlert,
} from "./prometheus-alert-poller.js";
import { ALERT_TEXTS } from "./prometheus-alert-texts.js";

const YAML = readFileSync(
  new URL("../../monitoring/alerts.yml", import.meta.url),
  "utf8",
);

/** Rule name → its one-line summary, comments left out. */
const RULES = new Map<string, string>();
let rule = "";
for (const line of YAML.split("\n")) {
  if (/^\s*#/.test(line)) continue;
  const name = /^\s*- alert: (\S+)\s*$/.exec(line);
  if (name) RULES.set((rule = name[1]), "");
  const summary = /^\s+summary: (.+)$/.exec(line);
  if (summary && rule) RULES.set(rule, summary[1]);
}

describe("alert texts — parity with monitoring/alerts.yml", () => {
  it("every rule has an entry and every entry has a rule", () => {
    expect(RULES.size).toBe(YAML.match(/^\s*- alert: /gm)?.length);
    expect(RULES.size).toBeGreaterThan(0);
    expect(Object.keys(ALERT_TEXTS).sort()).toEqual([...RULES.keys()].sort());
  });

  it("a label or live value in a rule's summary is in its Spanish firing and resolved texts, and nothing else is", () => {
    let labels = 0;
    let values = 0;
    for (const [name, summary] of RULES) {
      const wanted = [...summary.matchAll(/\$labels\.(\w+)/g)].map((m) => m[1]);
      labels += wanted.length;
      if (summary.includes("$value")) {
        values++;
        wanted.push("value");
      }
      const text = ALERT_TEXTS[name];
      for (const s of [text.what, text.resolved]) {
        const used = [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
        expect(used.sort(), `${name}: ${s}`).toEqual([...wanted].sort());
      }
      expect(text.value !== undefined, name).toBe(wanted.includes("value"));
    }
    expect({ labels, values }).toEqual({ labels: 6, values: 5 });
  });

  it("the what-to-do is one sentence, without a command, a path or a placeholder", () => {
    for (const [name, { todo }] of Object.entries(ALERT_TEXTS)) {
      expect(todo, name).toMatch(/^[^.{}`/_]+\.$/);
    }
  });

  it("no text shows an internal rule name", () => {
    for (const { what, todo, resolved } of Object.values(ALERT_TEXTS))
      for (const name of RULES.keys())
        expect(`${what} ${todo} ${resolved}`).not.toContain(name);
  });
});

interface Condition {
  /** Numbers of `expr`, without look-back windows and digits of metric names. */
  numbers: number[];
  /** `for`, as written ("5m"). */
  held: string | undefined;
  /** Look-back windows of `expr` ("10m"); without one, the summary's "last N min". */
  windows: string[];
}

function conditions(yaml: string): Map<string, Condition> {
  const blocks = yaml.replace(/^\s*#.*\n/gm, "").split(/^\s*- alert: /m).slice(1);
  return new Map(
    blocks.map((b) => {
      const condition = b.slice(b.indexOf("expr:"), b.indexOf("labels:"));
      const expr = condition.replace(/^\s*for: .*$/m, "");
      const windows = [...expr.matchAll(/\[(\w+)\]/g)].map((m) => m[1]);
      const inSummary = /summary: .*\blast (\d+) min\b/.exec(b);
      if (windows.length === 0 && inSummary) windows.push(`${inSummary[1]}m`);
      return [
        /^\S+/.exec(b)![0],
        {
          numbers: [...expr.replace(/\[\w+\]/g, "").matchAll(/(?<![\w.])\d+(?:\.\d+)?/g)].map((m) => Number(m[0])),
          held: /^\s*for: (\S+)/m.exec(condition)?.[1],
          windows,
        },
      ];
    }),
  );
}

const UNITS: Record<string, string> = { segundo: "s", minuto: "m", hora: "h", día: "d" };

/**
 * Ties every number written in a rule's `what` and `resolved` to the rule file.
 * - A duration ("más de 5 minutos") is the rule's `for`, unit included.
 * - "últimos N minutos/días" is how far the rule looks back: every window.
 * - Any other number is a number of `expr`.
 * Two conversions: a ratio shown as "N%", seconds of `expr` shown as "N horas".
 * A duration written in words ("una hora") is not tied.
 */
function drift(yaml: string, texts: typeof ALERT_TEXTS = ALERT_TEXTS) {
  const out = {
    untied: [] as string[],
    converted: [] as string[],
    noNumber: [] as string[],
    held: [] as string[],
    window: [] as string[],
  };
  for (const [name, { numbers, held, windows }] of conditions(yaml)) {
    const { what, resolved } = texts[name];
    const written = [
      ...`${what} ${resolved}`.matchAll(/(últimos )?((\d+(?:\.\d+)?)(%| (segundo|minuto|hora|día)s?)?)/g),
    ];
    if (written.length === 0) out.noNumber.push(name);
    const ties = new Set<"converted" | "held" | "window">();
    for (const [, last, text, digits, suffix, unit] of written) {
      const n = Number(digits);
      const duration = unit && `${digits}${UNITS[unit]}`;
      if (duration && last) {
        if (windows.length > 0 && windows.every((w) => w === duration)) ties.add("window");
        else out.untied.push(`${name}: ${text}`);
      } else if (duration && held === duration) ties.add("held");
      else if (!duration && numbers.includes(n)) continue;
      else if (
        numbers.some(
          (k) =>
            (suffix === "%" && k < 1 && Number((k * 100).toPrecision(4)) === n) ||
            (unit === "hora" && k / 3600 === n),
        )
      )
        ties.add("converted");
      else out.untied.push(`${name}: ${text}`);
    }
    for (const tie of ties) out[tie].push(name);
  }
  return out;
}

describe("alert texts — the numbers match monitoring/alerts.yml", () => {
  it("every number in what and resolved is the rule's own, durations with their unit", () => {
    expect(conditions(YAML).size).toBe(RULES.size);
    expect(drift(YAML)).toEqual({
      untied: [],
      converted: ["RetainOutcomeConcerns", "MCRitualLoopStale", "BudgetDailyHigh", "BudgetHourlySpike"],
      noNumber: ["MCTelegramPollStalled", "MCOutboundSendFailing", "MCOutboundSendQueued", "SalonWhatsAppLoggedOut"],
      held: [
        "HighCPU", "CriticalCPU", "HighLoadAverage", "MCHighMemory", "MCEventLoopLag", "MCStuckTasks", "KbReindexDrift",
        "MCScrapeDown", "BudgetHourlySpike", "NodeExporterDown", "PostgresExporterDown", "SalonWhatsAppDisconnected",
        "SalonesWaScrapeDown",
      ],
      window: [
        "MCEventLoopBlock", "RetainOutcomeConcerns", "MCProviderFailing", "MCToolCallsFailing", "MCApiWrongKey",
        "MCApiRefusalBurst",
      ],
    });
  });

  it("a changed unit in a text is caught", () => {
    const { MCStuckTasks: t } = ALERT_TEXTS;
    const what = t.what.replace("30 minutos", "30 horas");
    expect(what).not.toBe(t.what);
    expect(drift(YAML, { ...ALERT_TEXTS, MCStuckTasks: { ...t, what } }).untied).toEqual(["MCStuckTasks: 30 horas"]);
  });

  it.each([
    ["* 100) > 80", "* 100) > 70", ["HighCPU: 80%", "HighCPU: 80%"]],
    ["* 100) > 85", "* 100) > 75", ["HighDiskUsage: 85%", "HighDiskUsage: 85%"]],
    ["> 0.35", "> 0.4", ["RetainOutcomeConcerns: 35%", "RetainOutcomeConcerns: 35%"]],
    ["> 93600", "> 90000", ["MCRitualLoopStale: 26 horas", "MCRitualLoopStale: 26 horas"]],
    ["== 0\n        for: 24h", "== 0\n        for: 48h", ["SalonWhatsAppDisconnected: 24 horas"]],
    ["> 80\n        for: 5m", "> 80\n        for: 15m", ["HighCPU: 5 minutos"]],
    ["mc_tasks_active > 0\n        for: 30m", "mc_tasks_active > 0\n        for: 30h", ["MCStuckTasks: 30 minutos", "MCStuckTasks: 30 minutos"]],
    ["max_seconds[10m]", "max_seconds[10h]", ["MCEventLoopBlock: 10 minutos"]],
    ["of calls (last 10 min)", "of calls (last 30 min)", ["MCProviderFailing: 10 minutos"]],
  ])("a changed rule file is caught (%j)", (from, to, untied) => {
    expect(YAML).toContain(from);
    expect(drift(YAML.replace(from, to)).untied).toEqual(untied);
  });
});

describe("alert texts — what the operator receives", () => {
  beforeEach(() => _resetAlertNotifierState());

  const alert = (
    alertname: string,
    severity: string,
    labels: Record<string, string> = {},
    value?: string,
  ): PromAlert => ({
    labels: { alertname, severity, ...labels },
    annotations: { summary: `${alertname} in English` },
    state: "firing",
    value,
  });
  const poll = async (...firing: PromAlert[]): Promise<string> => {
    const send = vi.fn(async (_text: string) => {});
    await runPrometheusAlertPoll({ fetchAlerts: async () => firing, send });
    expect(send).toHaveBeenCalledTimes(1);
    return send.mock.calls[0]![0];
  };

  it("a new alert: what is happening with its label and value, then what to do; resolved: what it was", async () => {
    const a = alert("MCProviderFailing", "warning", { provider: "acme" }, "4.1666666e-01");
    expect(await poll(a)).toBe(
      [
        "🚨 Alertas activas: 1",
        "🟠 El proveedor de modelos acme solo responde bien 41.67% de las llamadas (últimos 10 minutos).",
        "→ Si dura más de una hora, hay que revisarlo en el servidor.",
      ].join("\n"),
    );
    expect(await poll()).toBe(
      "✅ Alertas resueltas: 1\n• Proveedor de modelos acme con fallas (último dato: 41.67% de llamadas bien)",
    );
  });

  it("writes seconds and counts with the decimals of the rule file", async () => {
    const msg = await poll(
      alert("MCEventLoopBlock", "warning", {}, "6.3421e+00"),
      alert("MCTelegramPollStalled", "warning", {}, "1.826e+02"),
      alert("MCApiRefusalBurst", "warning", {}, "2.4e+01"),
      alert("MCToolCallsFailing", "warning", {}, "3.5e-01"),
    );
    expect(msg).toContain("trabado 6.3 s ");
    expect(msg).toContain("lleva 183 s ");
    expect(msg).toContain("rechazó 24 solicitudes");
    expect(msg).toContain("35% de los usos");
  });

  it("every rule of the file goes out in Spanish with its what-to-do, and is named when resolved", async () => {
    for (const [name, text] of Object.entries(ALERT_TEXTS)) {
      _resetAlertNotifierState();
      const labels = { ritual_id: "L", provider: "L", channel: "L", salon_id: "L" };
      const fired = await poll(alert(name, "warning", labels, "1"));
      expect(fired, name).toContain(`\n→ ${text.todo}`);
      const resolved = await poll();
      for (const msg of [fired, resolved]) {
        expect(msg, name).not.toContain(name);
        expect(msg, name).not.toMatch(/[{}]|\(sin dato\)/);
      }
    }
  });

  it("a routine is shown by its title in the routines list; an unknown id is shown as it is", async () => {
    const watched = /ritual_id=~"([^"]*)"/.exec(YAML)![1].split("|");
    expect(watched).toHaveLength(5);
    for (const id of watched) {
      _resetAlertNotifierState();
      const title = rituals.find((r) => r.id === id)?.title;
      expect(title, id).toBeTruthy();
      for (const msg of [await poll(alert("MCRitualLoopStale", "critical", { ritual_id: id })), await poll()]) {
        expect(msg).toContain(`utina diaria «${title}» `);
        expect(msg).not.toContain(id);
      }
    }
    _resetAlertNotifierState();
    expect(await poll(alert("MCRitualLoopStale", "critical", { ritual_id: "new-one" }))).toContain("«new-one»");
  });

  it("a known rule without its label or value still goes out", async () => {
    expect(await poll(alert("MCProviderFailing", "warning"))).toContain(
      "El proveedor de modelos (sin dato) solo responde bien (sin dato) de las llamadas",
    );
  });

  it.each(["BrandNewRule", "constructor"])(
    "a rule without an entry (%s) goes out with its own text and the generic line",
    async (name) => {
      const a = alert(name, "critical");
      expect(await poll(a)).toBe(
        [
          "🚨 Alertas activas: 1",
          `🔴 ${name} in English`,
          "→ Esta alerta aún no tiene explicación en español; si dura más de una hora, hay que revisarla en el servidor.",
        ].join("\n"),
      );
      expect(await poll()).toBe(`✅ Alertas resueltas: 1\n• ${name} in English`);
    },
  );

  // The poller hands over plain text; the Telegram adapter escapes it with
  // formatForTelegram, so the pair is what must hold.
  it("a label with a less-than sign, an ampersand and a placeholder is escaped once and not expanded", async () => {
    const a = alert("SalonWhatsAppLoggedOut", "critical", { salon_id: "a<b & {value} $&" });
    for (const msg of [await poll(a), await poll()]) {
      expect(msg).toContain("salón a<b & {value} $& ");
      const [html] = formatForTelegram(msg);
      expect(html).toContain("salón a&lt;b &amp; {value} $&amp; ");
      expect(html).not.toContain("a<b");
    }
  });
});
