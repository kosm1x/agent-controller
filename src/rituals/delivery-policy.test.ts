import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";

const mem = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("../db/index.js", () => ({ getDatabase: () => mem.db }));
// dynamic.js is imported only for its scheduled_tasks DDL; nothing here may
// submit a task or reach a channel, so both fail closed.
vi.mock("../dispatch/dispatcher.js", () => ({
  submitTask: () => {
    throw new Error("submitTask must not be called by the delivery policy");
  },
}));
vi.mock("../messaging/index.js", () => ({
  getRouter: () => {
    throw new Error("getRouter must not be called by the delivery policy");
  },
}));

import {
  EMAILED_PUSH_WORD_CAP,
  EMAILED_SHARE,
  PUSH_CAP,
  TELEGRAM_PUSH_WORD_CAP,
  applyRitualDeliveryPolicy,
  budgetUsed,
  capWords,
  countWords,
  decideRitualDelivery,
  fingerprintReport,
} from "./delivery-policy.js";
import { GLOBAL_MUTE_ID, pendingDeferrals, setMutedUntil } from "./ritual-controls.js";
import { ensureScheduledTasksTable } from "./dynamic.js";
import { ensureIntelTables } from "../db/intel-schema.js";
import { formatLedgerBlock, type GateRow } from "../lib/v8-4/gates.js";
import {
  PASSWORD_WITHHELD_LINE,
  PASSWORD_WITHHELD_PLACEHOLDER,
} from "../lib/v8-4/password-gate.js";

const ZERO_DAY_1 = `**PM diario — 2026-08-20**

Universo: 100 mercados | Pesos: +0 largos, −0 cortos-via-NO | Rechazos: 198
Equity: $10000 → $10000  |  Cash: $10000 → $10000  |  Órdenes: 0/0/0
Top fills: (ninguno)
Alertas: 178 extreme_price + 20 far_resolution — considera ajustar market_limit`;

const ZERO_DAY_2 = ZERO_DAY_1.replace("2026-08-20", "2026-08-21").replace(
  "Órdenes: 0/0/0",
  "Órdenes: 0 planeadas / 0 ejecutadas / 0 rechazadas",
);

const WITH_FILLS = ZERO_DAY_1.replace("Órdenes: 0/0/0", "Órdenes: 3/2/1");

describe("decideRitualDelivery", () => {
  it("suppresses evolution-log and day-narrative unconditionally", () => {
    expect(decideRitualDelivery("evolution-log", "anything", null).deliver).toBe(false);
    expect(decideRitualDelivery("day-narrative", "anything", null).reason).toBe("suppressed");
  });

  it("delivers every non-policy ritual untouched", () => {
    expect(decideRitualDelivery("nightly-close", "x", "x")).toMatchObject({
      deliver: true,
      reason: "default",
      fingerprint: null,
      text: "x",
    });
  });

  it("pm: first ever report is delivered", () => {
    const d = decideRitualDelivery("pm-daily-rebalance", ZERO_DAY_1, null);
    expect(d.deliver).toBe(true);
    expect(d.reason).toBe("first");
  });

  it("pm: an unchanged zero-order report (different wording, same numbers) is silenced", () => {
    const fp = fingerprintReport(ZERO_DAY_1);
    const d = decideRitualDelivery("pm-daily-rebalance", ZERO_DAY_2, fp);
    expect(d.deliver).toBe(false);
    expect(d.reason).toBe("unchanged");
  });

  it("pm: fills always deliver", () => {
    const d = decideRitualDelivery(
      "pm-daily-rebalance",
      WITH_FILLS,
      fingerprintReport(WITH_FILLS),
    );
    expect(d.deliver).toBe(true);
    expect(d.reason).toBe("orders");
  });

  it("pm: an error report always delivers", () => {
    const d = decideRitualDelivery(
      "pm-daily-rebalance",
      "Error: pm_paper_rebalance abortó por posiciones stale",
      "whatever",
    );
    expect(d.deliver).toBe(true);
    expect(d.reason).toBe("error");
  });

  it("pm: changed rejections deliver", () => {
    const changed = ZERO_DAY_1.replace("Rechazos: 198", "Rechazos: 120");
    const d = decideRitualDelivery(
      "pm-daily-rebalance",
      changed,
      fingerprintReport(ZERO_DAY_1),
    );
    expect(d.deliver).toBe(true);
    expect(d.reason).toBe("changed");
  });
});

describe("applyRitualDeliveryPolicy (ledger)", () => {
  beforeEach(() => {
    mem.db = new Database(":memory:");
  });
  afterEach(() => {
    const db = mem.db as { close?: () => void };
    db.close?.();
    vi.restoreAllMocks();
  });

  it("records decisions and silences the second identical report", () => {
    const a = applyRitualDeliveryPolicy("pm-daily-rebalance", "t1", ZERO_DAY_1);
    const b = applyRitualDeliveryPolicy("pm-daily-rebalance", "t2", ZERO_DAY_2);
    expect(a.deliver).toBe(true);
    expect(b.deliver).toBe(false);
    const rows = (mem.db as Database.Database)
      .prepare("SELECT task_id, delivered, reason FROM ritual_deliveries ORDER BY id")
      .all();
    expect(rows).toEqual([
      { task_id: "t1", delivered: 1, reason: "first" },
      { task_id: "t2", delivered: 0, reason: "unchanged" },
    ]);
  });

  it("a silenced report does not become the comparison baseline", () => {
    applyRitualDeliveryPolicy("pm-daily-rebalance", "t1", ZERO_DAY_1);
    applyRitualDeliveryPolicy("pm-daily-rebalance", "t2", ZERO_DAY_2);
    // Same numbers as the last DELIVERED one → still unchanged.
    const c = applyRitualDeliveryPolicy("pm-daily-rebalance", "t3", ZERO_DAY_1);
    expect(c.deliver).toBe(false);
  });

  it("falls back to DELIVER when the DB is broken (mutation: ledger must never silence)", () => {
    mem.db = { exec: () => { throw new Error("disk I/O"); } };
    const d = applyRitualDeliveryPolicy("pm-daily-rebalance", "t9", ZERO_DAY_1);
    expect(d.deliver).toBe(true);
  });
});

describe("pm change-only against REAL reports (R1 audit W1, tasks 8519/8591/8615)", () => {
  const R_0820 = `I'll execute the PM daily rebalance ritual in sequence.---

**PM diario — 2026-08-20**

Universo: 100 mercados | Pesos: +0 largos, −0 cortos-via-NO | Rechazos: 198
Equity: — → — | Cash: sin cambios | Órdenes: 0 / 0 / 0
Top fills: *(ninguna — sin órdenes generadas)*
Alertas:

- 🔇 **Sin edge accionable:** \`pm_alpha_run\` encontró 100 mercados pero solo 2 tokens pasaron los filtros de liquidez/precio; ninguno superó el umbral Kelly mínimo (\`totalExposure = 0.00\`).
- 🚫 **extreme_price:** 176 tokens excluidos (precio ≤ 0.02 o ≥ 0.98 → sin edge significativo). La mayoría del universo son mercados 2028 con precios colapsados a $0.00–$0.01
- ✅ Sin posiciones abiertas previas, no hay stale-gate que disparar`;
  const R_0822 = `**PM diario — 2026-08-22**

Universo: 100 mercados | Pesos: +0 largos, −0 cortos-via-NO | Rechazos: 198
Equity: $10,000.00 → $10,000.00 | Cash: $10,000.00 → $10,000.00 | Órdenes: 0 planeadas / 0 ejecutadas / 0 rechazadas
Top fills: *(ninguna — sin órdenes generadas)*
Alertas:
- **176 tokens excluidos por \`extreme_price\`**: todo el universo de 2028 tiene YES a $0.00–$0.04
- **22 tokens por \`far_resolution\`** — mercados 2028 fuera de ventana. Los tres pasos completaron sin errores.`;
  const R_0821 = `## PM diario — 2026-08-21

**Universo:** 100 mercados | **Pesos:** +0 largos, −0 cortos-via-NO | **Rechazos:** 98

**Equity:** $10,000.00 → $10,000.00 | **Cash:** $10,000.00 → $10,000.00 | **Órdenes:** 0 planeadas / 0 ejecutadas / 0 rechazadas`;

  it("two zero-order days with the same rejections → the second is silenced (different wording, prices, dates)", () => {
    const fp = fingerprintReport(R_0820);
    expect(fp).toBe(fingerprintReport(R_0822));
    const d = decideRitualDelivery("pm-daily-rebalance", R_0822, fp);
    expect(d).toMatchObject({ deliver: false, reason: "unchanged" });
  });

  it("'stale' / 'sin errores' in a normal report are not error events", () => {
    expect(decideRitualDelivery("pm-daily-rebalance", R_0820, fingerprintReport(R_0820)).reason).toBe("unchanged");
    expect(decideRitualDelivery("pm-daily-rebalance", R_0822, fingerprintReport(R_0822)).reason).toBe("unchanged");
  });

  it("a negated error mention ('Sin stale-position abort', task 8473) is not an error event", () => {
    const negated = R_0822 + "\n- ✅ Sin stale-position abort — portafolio en cero, nada que sanear.";
    expect(decideRitualDelivery("pm-daily-rebalance", negated, fingerprintReport(R_0822)).reason).toBe("unchanged");
    const real = R_0822 + "\n- ❌ pm_paper_rebalance abortó: posiciones stale";
    expect(decideRitualDelivery("pm-daily-rebalance", real, fingerprintReport(R_0822)).reason).toBe("error");
  });

  it("a real change in rejections (198 → 98) is delivered", () => {
    const d = decideRitualDelivery("pm-daily-rebalance", R_0821, fingerprintReport(R_0820));
    expect(d).toMatchObject({ deliver: true, reason: "changed" });
  });

  it("bold-wrapped Órdenes with fills → orders", () => {
    const withFills = R_0821.replace("0 planeadas / 0 ejecutadas", "2 planeadas / 2 ejecutadas");
    expect(decideRitualDelivery("pm-daily-rebalance", withFills, fingerprintReport(withFills)).reason).toBe("orders");
  });
});

describe("pm error filter — negated mentions (2026-10-03, task fcf3d901)", () => {
  const reasonWith = (line: string) =>
    decideRitualDelivery("pm-daily-rebalance", `${ZERO_DAY_1}\n- ${line}`, fingerprintReport(ZERO_DAY_1)).reason;

  it.each([
    "not an error",
    "This is not a timeout",
    "no error",
    "No errors",
    "without error",
    "without any error",
    "0 errors",
    "0 error",
    "zero errors",
    "0 aborts",
    "no timeout",
    "0 errores",
    "no es un error",
    "No fue un error de ejecución.",
    "no hubo error",
    "no falló",
  ])("negated %j is not an error event", (line) => {
    expect(reasonWith(line)).toBe("unchanged");
  });

  it.each([
    "Error: pm_paper_rebalance abortó por posiciones stale",
    "hubo un error al leer el libro",
    "falló el paso 2",
    "❌ rebalance",
    "timeout after 30s",
    "the run aborted",
    "not found; error 500",
  ])("real %j is still an error event", (line) => {
    expect(reasonWith(line)).toBe("error");
  });

  // Audit W1: a negator ending one line never hides an error on the next.
  // Audit W2: a `0` after a digit or dot is not a negator.
  it.each([
    "Órdenes: 0/0/0\nError: pm_paper_rebalance failed",
    "Ejecutado: no\nError: disk",
    "Not\nError",
    "resultado: 0\nError: X",
    "Cash: sin cambios\nError: disk full",
    "Took 2.0\nError: y",
    "1.0 error",
    "v2.0 error",
    "HTTP 500 error",
    "exit code 10 error",
  ])("real %j across a line break / after a number is still an error event", (line) => {
    expect(reasonWith(line)).toBe("error");
  });

  // Ambiguous ("step 0 error" vs "0 errors at step"): pinned as suppressed.
  it("'paso 0 error' stays suppressed (bare 0 negator, ambiguous by design)", () => {
    expect(reasonWith("paso 0 error")).toBe("unchanged");
  });

  it("the 2026-10-03 shape — aside glued to a zero-order report — is not `error`", () => {
    const report = `Alpha run succeeded (0 active weights), not an error. Proceeding to step 3 as specified.**PM diario — 2026-10-03**

Universo: 100 mercados | Pesos: +0 largos, −0 cortos-via-NO | Rechazos: 200 tokens excluidos (178 extreme_price, 22 far_resolution)
Equity: n/d (sin rebalanceo) | Cash: n/d | Órdenes: 0/0/0
Top fills: ninguno
Alertas:
- \`pm_alpha_run\`: nActive=0, totalExposure=0.0000. Ningún token superó el umbral de edge.
- \`pm_paper_rebalance\` (daily) devolvió: "pm_alpha run has no active weights. Nothing to trade." No fue un error de ejecución. No se hicieron órdenes ni fills, y el libro quedó sin cambios.
- No se usó \`allow_stale\`. No se llamó a ninguna herramienta de renta variable.`;
    expect(decideRitualDelivery("pm-daily-rebalance", report, null).reason).toBe("first");
    expect(decideRitualDelivery("pm-daily-rebalance", report, fingerprintReport(report))).toMatchObject({
      deliver: false,
      reason: "unchanged",
    });
  });

  // The harness's check line is not part of the report: same decision without it.
  const CHECK = "📋 Revisión automática, puntos cumplidos: 0 de 1. Resultado: ";
  it.each([
    `${CHECK}no pasó la revisión. Falló la comprobación de: «el reporte existe».`,
    `${CHECK}la revisión quedó incompleta. Sin confirmar: «responde antes del timeout».`,
    `${CHECK}la revisión quedó incompleta. Sin confirmar: «Universo: 7 | Pesos: +1, −2 | Rechazos: 3 | Órdenes: 3/2/1».`,
  ])("the check line decides nothing: %s", (line) => {
    for (const report of [ZERO_DAY_1, WITH_FILLS, "Reporte sin cifras", "Error: disk full"]) {
      const withLine = `${report}\n\n${line}`;
      const fp = fingerprintReport(report);
      expect(fingerprintReport(withLine)).toBe(fp);
      for (const last of [fp, null, "otra"]) {
        expect(decideRitualDelivery("pm-daily-rebalance", withLine, last)).toEqual({
          ...decideRitualDelivery("pm-daily-rebalance", report, last),
          text: withLine,
        });
      }
    }
  });

  it("only the check line is left out: «No quedó» and the withheld-password line are read as before", () => {
    expect(reasonWith("x\n\n⚠️ No quedó: la última escritura (gmail_send) falló")).toBe("error");
    const text = `${ZERO_DAY_1}\n\n${PASSWORD_WITHHELD_LINE}`;
    expect(decideRitualDelivery("pm-daily-rebalance", text, null).words).toBe(countWords(text));
  });

  // Only what the harness itself can have appended is set aside.
  const gate = (state: GateRow["state"], check_cmd: string | null = null) =>
    ({ state, check_cmd, check_kind: "manual", criterion: "x".repeat(500), evidence: "ok", abandon_reason: null }) as GateRow;
  const many = (n: number, state: GateRow["state"]) => Array.from({ length: n }, () => gate(state));
  const decideWith = (tail: string) =>
    decideRitualDelivery("pm-daily-rebalance", `${ZERO_DAY_1}\n\n${tail}`, fingerprintReport(ZERO_DAY_1));

  it.each([
    ["all held", [gate("met")]],
    ["a part left aside, one item", [gate("met"), gate("abandoned")]],
    ["open", [gate("pending"), gate("met", "readback:x")]],
    ["the longest: four named checks, three groups, read-backs", [...many(1002, "failed"), ...many(1001, "pending"), ...many(1001, "abandoned"), gate("met", "readback:x")]],
    ["the longest with every group named", [...many(2, "failed"), gate("pending"), ...many(1001, "abandoned"), gate("met", "readback:x")]],
  ])("a line the renderer emits is set aside: %s", (_name, rows) => {
    const line = formatLedgerBlock(rows);
    expect(decideWith(line)).toMatchObject({ reason: "unchanged", words: countWords(ZERO_DAY_1) });
  });

  it("a model line of the check line's form before the harness's own is report text", () => {
    const own = `${CHECK}no pasó la revisión. Falló la comprobación de: «hubo un timeout».`;
    const harness = `${CHECK}la revisión quedó incompleta.`; // no error word, another word count
    expect(decideWith(`${own}\n\n${harness}`)).toMatchObject({
      reason: "error",
      words: countWords(`${ZERO_DAY_1} ${own}`),
    });
  });

  it.each([
    ["longer than any rendered line", `${CHECK}no pasó la revisión. Falló la comprobación de: «${"timeout ".repeat(900).trim()}».`],
    ["the start alone", "📋 Revisión automática, puntos cumplidos: hubo un timeout"],
    ["an outcome the harness never writes", `${CHECK}falló el paso 2.`],
    ["text after the outcome", `${CHECK}se cumplió todo lo revisado. Error: disk full.`],
    ["the old English form", "Gates: 0/1 met · verdict failed · FAILED: G1 (timeout)"],
  ])("a line the harness cannot have appended is report text: %s", (_name, line) => {
    expect(decideWith(line)).toMatchObject({ reason: "error", words: countWords(`${ZERO_DAY_1} ${line}`) });
  });

  it("a report without a check line is decided on its exact text", () => {
    expect(decideRitualDelivery("pm-daily-rebalance", ZERO_DAY_1, null)).toEqual({
      deliver: true,
      reason: "first",
      fingerprint: "100|0/0|198|0/0/0",
      text: ZERO_DAY_1,
      words: ZERO_DAY_1.split(/\s+/).length,
      droppedItems: 0,
    });
    expect(capWords("a  b\n\n\n c d \n\ne f\n", 4, "P")).toBe("a  b\n\n\n c d\n\nP");
    expect(capWords("a  b\n\n\n c d \n", 4, "P")).toBe("a  b\n\n\n c d \n");
  });
});

// ---------------------------------------------------------------------------
// Usability Phase 5 — the seam pipeline
// ---------------------------------------------------------------------------

const NOW = new Date("2026-08-24T18:00:00Z"); // 12:00 MX
const DAY = "2026-08-24";

function db(): Database.Database {
  return mem.db as Database.Database;
}

function ledger() {
  return db()
    .prepare("SELECT ritual_id, delivered, reason, words, day FROM ritual_deliveries ORDER BY id")
    .all() as { ritual_id: string; delivered: number; reason: string; words: number; day: string }[];
}

function deferrals() {
  return db()
    .prepare("SELECT ritual_id, title, reason FROM ritual_deferrals ORDER BY id")
    .all() as { ritual_id: string; title: string; reason: string }[];
}

/** One Telegram-only optional push (`wordsEach` words) — delivered or deferred by the seam. */
function optional(i: number, wordsEach = 10) {
  return applyRitualDeliveryPolicy(`schedule:filler-${i}`, `f${i}`, "palabra ".repeat(wordsEach).trim(), {
    displayName: `Filler ${i}`,
    scheduleId: `filler-${i}`,
    now: NOW,
  });
}

/** Both anchors delivered (2 pushes, ~5 words) plus `n` optional pushes: n=2 fills the day. */
function fillBudget(n: number, wordsEach = 10) {
  applyRitualDeliveryPolicy("schedule:ms", "a-sync", "Buenos días Fede", SYNC);
  applyRitualDeliveryPolicy("nightly-close", "a-close", "Cierre del día", { now: NOW });
  for (let i = 0; i < n; i++) optional(i, wordsEach);
}

/** The Morning Sync row, seeded in the table the scheduler itself creates (description and
 *  cron_expr have no default there). Nothing in the policy chain reads it: the paused-row cases
 *  guard the rule that a paused sync never voids the budget or a mute. */
function seedSync(active = 1) {
  delete process.env.V82_SYNC_SCHEDULE_ID;
  ensureScheduledTasksTable();
  db()
    .prepare(
      "INSERT OR REPLACE INTO scheduled_tasks (schedule_id, name, description, cron_expr, active) VALUES ('ms', 'Morning Sync — 8am', 'synthetic sync prompt', '0 8 * * *', ?)",
    )
    .run(active);
}

const SYNC = { displayName: "Morning Sync — 8am", scheduleId: "ms", now: NOW };

const DIGEST = `**Señales — hoy**
- Anthropic lanza Claude Agent SDK 2.0 — https://example.com/sdk2
- Meta abre WhatsApp Calling API — https://example.com/wa-calling
📊 **Meta**: 3 fuentes.`;

describe("Phase 5 seam — ledger columns and reading budget (5.6, plan-literal)", () => {
  beforeEach(() => {
    mem.db = new Database(":memory:");
    seedSync();
  });
  afterEach(() => {
    db().close();
    vi.restoreAllMocks();
  });

  it("records words and the MX day; delivers under the cap", () => {
    const d = applyRitualDeliveryPolicy("market-eod-scan", "t1", "uno dos tres cuatro", { now: NOW });
    expect(d).toMatchObject({ deliver: true, reason: "default", words: 4 });
    expect(ledger()).toEqual([
      { ritual_id: "market-eod-scan", delivered: 1, reason: "default", words: 4, day: DAY },
    ]);
  });

  it("migrates a pre-Phase-5 ledger (no words/day/anchor/emailed columns) in place", () => {
    db().exec(`CREATE TABLE ritual_deliveries (
      id INTEGER PRIMARY KEY AUTOINCREMENT, ritual_id TEXT NOT NULL, task_id TEXT,
      fingerprint TEXT, delivered INTEGER NOT NULL, reason TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')))`);
    db().prepare("INSERT INTO ritual_deliveries (ritual_id, delivered, reason) VALUES ('x', 1, 'default')").run();
    const d = applyRitualDeliveryPolicy("market-eod-scan", "t1", "hola", { now: NOW });
    expect(d.deliver).toBe(true);
    expect(ledger().at(-1)).toMatchObject({ words: 1, day: DAY });
    expect(budgetUsed(DAY)).toMatchObject({ pushes: 1, emailedPushes: 0 });
  });

  it(`the ${PUSH_CAP + 1}th push of the day is deferred into the Morning Sync queue`, () => {
    fillBudget(PUSH_CAP - 2);
    const d = applyRitualDeliveryPolicy("market-eod-scan", "t5", "SPY −1.2%", { now: NOW });
    expect(d).toMatchObject({ deliver: false, reason: "budget" });
    expect(deferrals()).toEqual([{ ritual_id: "market-eod-scan", title: "market-eod-scan", reason: "budget" }]);
    expect(ledger().at(-1)).toMatchObject({ delivered: 0, reason: "budget" });
  });

  it("a FAILURE notice (structural verdict line, judged on the pre-cap text) is never deferred by the reading budget (usefulness audit U7 / qa C1-C2)", () => {
    fillBudget(PUSH_CAP - 2);
    // The real deferred row (id 64, 2026-09-09): 179 words, verdict line at top.
    const notice =
      "### Resultado: ❌ Error al publicar\n\n- **cuenta:** @MexicoNecesario\n- **error:** `post failed on all backends`\n- **detalle:** code 226 (flagged_automated)\n\n" +
      Array.from({ length: 70 }, (_, i) => `contexto ${i}`).join(" "); // ≈170 words, like the real row
    const d = applyRitualDeliveryPolicy("schedule:tweet", "t-fail", notice, { now: NOW });
    expect(d).toMatchObject({ deliver: true, reason: "default" });
    expect(deferrals()).toEqual([]);
    // A success digest that merely narrates "failed" in prose (id 47) stays budgeted.
    const digest =
      "✅ **Inteligencia del día completada — 2026-09-04**\n12 fuentes escaneadas · 9 señales encontradas · 8 retenidas.\n" +
      "The digest storage failed because \"intelligence\" isn't a valid category — I'll store it under \"projects\" instead. " +
      Array.from({ length: 100 }, (_, i) => `señal ${i}`).join(" ");
    const d2 = applyRitualDeliveryPolicy("signal-intelligence", "t-digest", digest, { now: NOW });
    expect(d2.deliver).toBe(false);
    expect(d2.reason).toBe("budget");
  });

  it(`a Telegram-only push over ${TELEGRAM_PUSH_WORD_CAP} words is cut with a phone handle; the full text is stored and NOT folded (R1 C2 / R2 C2)`, () => {
    const post = Array.from({ length: 120 }, (_, i) => `línea ${i} con seis palabras aquí`).join("\n");
    const a = applyRitualDeliveryPolicy("schedule:williams", "t1", post, { displayName: "Williams Journal", scheduleId: "williams", now: NOW });
    expect(a.deliver).toBe(true);
    const [body, pointer] = a.text.split("\n\n📄 ");
    expect(body.split(/\s+/).filter(Boolean).length).toBeLessThanOrEqual(TELEGRAM_PUSH_WORD_CAP);
    expect(pointer).toMatch(/^Completo: \/rituales completo \d+$/);
    const id = Number(pointer.match(/\d+$/)![0]);
    const stored = db().prepare("SELECT title, text, reason, consumed_at FROM ritual_deferrals WHERE id = ?").get(id) as { title: string; text: string; reason: string; consumed_at: string | null };
    expect(stored).toMatchObject({ title: "Williams Journal", text: post, reason: "capped" });
    expect(stored.consumed_at).not.toBeNull(); // never folded into the sync
    expect(pendingDeferrals()).toEqual([]);
    // A short Telegram-only push is untouched.
    const b = applyRitualDeliveryPolicy("schedule:tweet", "t2", "Tweet publicado ✅", { displayName: "Tweet", scheduleId: "tw", now: NOW });
    expect(b.text).toBe("Tweet publicado ✅");
  });

  it(`emailed content is cut to ${EMAILED_PUSH_WORD_CAP} words on Telegram (the inbox has it) and delivers on an empty day`, () => {
    const digest = Array.from({ length: 80 }, (_, i) => `- señal ${i} con ocho palabras en la línea aquí`).join("\n");
    const d = applyRitualDeliveryPolicy("signal-intelligence", "t1", digest, { now: NOW });
    expect(d.deliver).toBe(true);
    const [body, pointer] = d.text.split("\n\n📄 ");
    expect(body.split(/\s+/).filter(Boolean).length).toBeLessThanOrEqual(EMAILED_PUSH_WORD_CAP);
    expect(pointer).toBe("Completo en el correo.");
  });

  it("R2 C1: the sent-before ledger records the PRE-cap text — a repeat beyond the Telegram cut is still a repeat", () => {
    const digest = Array.from({ length: 30 }, (_, i) => `- Hallazgo número ${i} sobre agentes autónomos y orquestación en producción — https://example.com/${i}`).join("\n");
    applyRitualDeliveryPolicy("signal-intelligence", "t1", digest, { now: NOW });
    const ledgered = db().prepare("SELECT COUNT(*) AS n FROM ritual_sent_items WHERE ritual_id = 'signal-intelligence'").get() as { n: number };
    expect(ledgered.n).toBe(30);
    const again = applyRitualDeliveryPolicy("signal-intelligence", "t2", digest, { now: new Date("2026-08-25T18:00:00Z") });
    expect(again).toMatchObject({ deliver: false, reason: "no_new_items", droppedItems: 30 });
  });

  it(`emailed pushes take at most ${EMAILED_SHARE.pushes} push / ${EMAILED_SHARE.words} words a day; Telegram-only readings keep the rest`, () => {
    const scan = "palabra ".repeat(180).trim();
    expect(applyRitualDeliveryPolicy("signal-intelligence", "t1", scan, { now: NOW }).deliver).toBe(true);
    const second = applyRitualDeliveryPolicy("schedule:mailed", "t2", scan, { displayName: "Reporte", scheduleId: "mailed", emailed: true, now: NOW });
    expect(second).toMatchObject({ deliver: false, reason: "budget" });
    const essay = "palabra ".repeat(200).trim();
    const d = applyRitualDeliveryPolicy("schedule:post", "t4", essay, { displayName: "Posthumanismo", scheduleId: "post", now: NOW });
    expect(d).toMatchObject({ deliver: true, words: 200 });
    expect(budgetUsed(DAY)).toMatchObject({ pushes: 2, emailedPushes: 1 });
  });

  // (a) word-cap, plan-literal 1400 (ruling 2026-08-27). Anchors are uncapped, so a long
  // Morning Sync is the only seam-produced path to a large `used.words` (audit W2).
  // Absolute numbers on purpose: WORD_CAP=700 (the old value) and 99999 both turn this RED (audit C2).
  it("a push that would pass the day's word cap is deferred (pushes still free)", () => {
    applyRitualDeliveryPolicy("schedule:ms", "a-sync", "palabra ".repeat(1300).trim(), SYNC); // 1300, uncapped anchor
    applyRitualDeliveryPolicy("nightly-close", "a-close", "Cierre del día", { now: NOW }); // 3 → 1303 used
    expect(budgetUsed(DAY).words).toBe(1303);
    // 2 delivered anchors, 0 optionals, anchorsPending=0 → 3 push slots free; only words can bind.
    const over = applyRitualDeliveryPolicy("schedule:post", "t-over", "palabra ".repeat(98).trim(), { displayName: "Posthumanismo", scheduleId: "post", now: NOW });
    expect(over).toMatchObject({ deliver: false, reason: "budget" }); // 1303 + 98 = 1401 > 1400
    const fits = applyRitualDeliveryPolicy("schedule:tweet", "t-fits", "palabra ".repeat(97).trim(), { displayName: "Tweet", scheduleId: "tw", now: NOW });
    expect(fits.deliver).toBe(true); // 1303 + 97 = 1400, not over
    expect(budgetUsed(DAY).words).toBe(1400);
  });

  // (b) push-cap: low words, 3 optionals + anchors = 5 = PUSH_CAP → next deferred; 2 optionals → delivered.
  // Mutation guard: set PUSH_CAP=99 → this test turns RED (push check never fires).
  it("push-cap: 3 optionals + 2 delivered anchors = 5 = PUSH_CAP → 6th push deferred; 2 optionals → delivered", () => {
    fillBudget(PUSH_CAP - 2); // anchors(2) + optionals(3) = PUSH_CAP=5 → full
    const over = applyRitualDeliveryPolicy("market-eod-scan", "t-over", "SPY", { now: NOW });
    expect(over).toMatchObject({ deliver: false, reason: "budget" });
    // With only 2 optionals (below cap) a new push fits.
    db().exec("DELETE FROM ritual_deliveries");
    seedSync();
    fillBudget(2); // anchors(2) + optionals(2) = 4 < PUSH_CAP=5 → room for one more
    const fits = applyRitualDeliveryPolicy("market-eod-scan", "t-fits", "SPY", { now: NOW });
    expect(fits).toMatchObject({ deliver: true });
  });

  it("the budget is per MX day: yesterday's pushes do not count", () => {
    fillBudget(PUSH_CAP - 2);
    db().prepare("UPDATE ritual_deliveries SET day = '2026-08-23'").run();
    const d = applyRitualDeliveryPolicy("market-eod-scan", "t5", "SPY −1.2%", { now: NOW });
    expect(d.deliver).toBe(true);
  });

  it("optional pushes leave a slot for each anchor not yet delivered today — the close is never the 6th push", () => {
    // 06:00: nothing delivered → 2 slots reserved (sync + close) → 3 optional slots free.
    expect(optional(0).deliver).toBe(true);
    expect(optional(1).deliver).toBe(true);
    expect(optional(2).deliver).toBe(true);
    // 4th optional blocked: 3 optionals + 2 reserved = 5 = PUSH_CAP.
    expect(applyRitualDeliveryPolicy("market-eod-scan", "t1", "SPY", { now: NOW }).reason).toBe("budget");
    // After the sync: 1 slot reserved for the close → still no room (4 + 1 ≥ 5).
    applyRitualDeliveryPolicy("schedule:ms", "t2", "Buenos días…", SYNC);
    expect(applyRitualDeliveryPolicy("market-eod-scan", "t3", "SPY", { now: NOW }).reason).toBe("budget");
    // The close takes its reserved slot: exactly 5 pushes, never 6.
    expect(applyRitualDeliveryPolicy("nightly-close", "t4", "Cierre", { now: NOW }).deliver).toBe(true);
    expect(budgetUsed(DAY).pushes).toBe(PUSH_CAP);
  });

  it("Morning Sync and nightly-close ALWAYS deliver and COUNT toward the plan's 5/1400 (R2 C2)", () => {
    fillBudget(0);
    expect(db().prepare("SELECT COUNT(*) AS n FROM ritual_deliveries WHERE anchor = 1 AND delivered = 1").get()).toEqual({ n: 2 });
    expect(budgetUsed(DAY).pushes).toBe(2);
    expect(optional(0).deliver).toBe(true);
    expect(optional(1).deliver).toBe(true);
    expect(optional(2).deliver).toBe(true);
    expect(budgetUsed(DAY).pushes).toBe(PUSH_CAP);
    expect(applyRitualDeliveryPolicy("market-eod-scan", "t8", "SPY", { now: NOW }).reason).toBe("budget");
    // Anchors still deliver when everything is over.
    expect(applyRitualDeliveryPolicy("schedule:ms", "t10", "Buenos días…", SYNC).deliver).toBe(true);
  });

  it("the Morning Sync is identified by V82_SYNC_SCHEDULE_ID when set (name is the fallback only)", () => {
    process.env.V82_SYNC_SCHEDULE_ID = "ms";
    fillBudget(PUSH_CAP - 2);
    const impostor = applyRitualDeliveryPolicy("schedule:x", "t1", "hola", { displayName: "Morning Sync — 8am", scheduleId: "x", now: NOW });
    expect(impostor).toMatchObject({ deliver: false, reason: "budget" });
    const renamed = applyRitualDeliveryPolicy("schedule:ms", "t2", "hola", { displayName: "Briefing matutino", scheduleId: "ms", now: NOW });
    expect(renamed.deliver).toBe(true);
    delete process.env.V82_SYNC_SCHEDULE_ID;
  });

  it("a paused Morning Sync does not void the budget: the push is still deferred and reachable by id (R2 C3/W3)", () => {
    seedSync(0);
    fillBudget(PUSH_CAP - 2);
    const d = applyRitualDeliveryPolicy("market-eod-scan", "t5", "SPY −1.2%", { now: NOW });
    expect(d).toMatchObject({ deliver: false, reason: "budget" });
    expect(pendingDeferrals().map((r) => r.title)).toEqual(["market-eod-scan"]);
  });

  it("an operator-forced run (/run) delivers over the cap, as an ordinary counted push", () => {
    fillBudget(PUSH_CAP - 2);
    const before = budgetUsed(DAY).pushes;
    const d = applyRitualDeliveryPolicy("schedule:x", "t8", "manual", { displayName: "Química", scheduleId: "x", forced: true, now: NOW });
    expect(d).toMatchObject({ deliver: true, reason: "default" });
    expect(budgetUsed(DAY).pushes).toBe(before + 1);
  });

  it("deferred pushes are NOT counted as delivered", () => {
    fillBudget(PUSH_CAP - 2);
    applyRitualDeliveryPolicy("market-eod-scan", "t5", "SPY −1.2%", { now: NOW });
    expect(budgetUsed(DAY).pushes).toBe(PUSH_CAP);
  });

  it("words are counted after the deliverable filter (R1 W4)", () => {
    const d = applyRitualDeliveryPolicy("market-eod-scan", "t1", "STATUS: DONE\nuno dos tres", { now: NOW });
    expect(d.words).toBe(3);
  });
});

// Operator ruling 2026-12-29: chat only, each in a place of its own on top of
// the open places.
describe.each(["market-morning-scan", "weekly-review"])("reserved place — %s", (id) => {
  beforeEach(() => {
    mem.db = new Database(":memory:");
    seedSync();
  });
  afterEach(() => {
    db().close();
    vi.restoreAllMocks();
  });
  const run = (text: string, task = "t-res") => applyRitualDeliveryPolicy(id, task, text, { now: NOW });
  const words = (n: number) => "palabra ".repeat(n).trim();
  /** Longer than the chat cap; `long(n)` has 6 words a line. */
  const long = (n: number) => Array.from({ length: n }, (_, i) => `línea ${i} con seis palabras aquí`).join("\n");

  it("budget full by pushes → delivered, recorded as `reserved`, uncounted", () => {
    fillBudget(PUSH_CAP - 2);
    const before = budgetUsed(DAY);
    expect(before.pushes).toBe(PUSH_CAP);
    expect(run("Reporte breve")).toMatchObject({ deliver: true, reason: "reserved", text: "Reporte breve" });
    expect(ledger().at(-1)).toEqual({ ritual_id: id, delivered: 1, reason: "reserved", words: 2, day: DAY });
    expect(budgetUsed(DAY)).toEqual(before);
    expect(deferrals()).toEqual([]);
  });

  it("budget full by words → delivered, uncounted", () => {
    applyRitualDeliveryPolicy("schedule:ms", "a-sync", words(1400), SYNC);
    expect(optional(0, 1).reason).toBe("budget"); // the words are gone, a push slot is free
    expect(run(words(200))).toMatchObject({ deliver: true, reason: "reserved", words: 200 });
    expect(budgetUsed(DAY)).toMatchObject({ pushes: 1, words: 1400 });
  });

  it("mailed share taken by the digest → delivered; and it takes no mailed share itself", () => {
    expect(run(words(100)).deliver).toBe(true);
    expect(budgetUsed(DAY)).toEqual({ pushes: 0, words: 0, emailedPushes: 0, emailedWords: 0 });
    expect(applyRitualDeliveryPolicy("signal-intelligence", "t-dig", words(100), { now: NOW })).toMatchObject({ deliver: true, reason: "default" });
    expect(run(words(100), "t-after")).toMatchObject({ deliver: true, reason: "reserved" });
    expect(db().prepare("SELECT SUM(emailed) AS n FROM ritual_deliveries WHERE ritual_id = ?").get(id)).toEqual({ n: 0 });
  });

  it.each([GLOBAL_MUTE_ID, id])("silenced (%s) → deferred as `muted`, queued", (muteId) => {
    setMutedUntil(muteId, new Date("2026-08-24T21:00:00Z"));
    expect(run("Reporte breve")).toMatchObject({ deliver: false, reason: "muted" });
    expect(ledger().at(-1)).toMatchObject({ ritual_id: id, delivered: 0, reason: "muted" });
    expect(pendingDeferrals().map((r) => r.title)).toEqual([id]);
  });

  it("twice in a day → both delivered in the reserved place, neither counted", () => {
    fillBudget(PUSH_CAP - 2);
    const before = budgetUsed(DAY);
    expect(run("Primera corrida", "r1")).toMatchObject({ deliver: true, reason: "reserved" });
    expect(run("Segunda corrida", "r2")).toMatchObject({ deliver: true, reason: "reserved" });
    expect(budgetUsed(DAY)).toEqual(before);
  });

  it(`over ${TELEGRAM_PUSH_WORD_CAP} words → cut at the chat cap with the full-text handle, never the inbox pointer`, () => {
    const full = long(120);
    const d = run(full);
    expect(d).toMatchObject({ deliver: true, reason: "reserved" });
    const [body, pointer] = d.text.split("\n\n📄 ");
    expect(countWords(body)).toBeLessThanOrEqual(TELEGRAM_PUSH_WORD_CAP);
    expect(countWords(body)).toBeGreaterThan(EMAILED_PUSH_WORD_CAP);
    expect(pointer).toMatch(/^Completo: \/rituales completo \d+$/);
    const stored = db().prepare("SELECT text, reason FROM ritual_deferrals WHERE id = ?").get(Number(pointer.match(/\d+$/)![0]));
    expect(stored).toEqual({ text: full, reason: "capped" });
    expect(pendingDeferrals()).toEqual([]);
  });

  it("the ledger write failing → the full text is delivered", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    run("tablas creadas", "t-0");
    db().exec("CREATE TRIGGER no_write BEFORE INSERT ON ritual_deliveries BEGIN SELECT RAISE(ABORT, 'disk I/O'); END");
    const full = long(120);
    expect(run(full)).toMatchObject({ deliver: true, reason: "default", text: full });
  });

  it("the anchors still deliver after it", () => {
    run(words(200));
    expect(applyRitualDeliveryPolicy("schedule:ms", "a-sync", "Buenos días", SYNC)).toMatchObject({ deliver: true, reason: "default" });
    expect(applyRitualDeliveryPolicy("nightly-close", "a-close", "Cierre", { now: NOW })).toMatchObject({ deliver: true, reason: "default" });
    expect(budgetUsed(DAY).pushes).toBe(2);
  });
});

describe("reserved places — the other pushes lose nothing", () => {
  afterEach(() => {
    db().close();
    vi.restoreAllMocks();
  });

  /** A day of other pushes; with `reserved`, both reserved rituals deliver before each of them. */
  function day(reserved: boolean, syncWords: number) {
    mem.db = new Database(":memory:");
    seedSync();
    const text = (n: number) => "palabra ".repeat(n).trim();
    const mailed = (i: number) =>
      applyRitualDeliveryPolicy(`schedule:mailed-${i}`, `m${i}`, text(100), { displayName: `Mailed ${i}`, scheduleId: `mailed-${i}`, emailed: true, now: NOW });
    const pushes = [
      () => applyRitualDeliveryPolicy("signal-intelligence", "dig", text(100), { now: NOW }),
      () => mailed(1),
      () => applyRitualDeliveryPolicy("schedule:ms", "sync", text(syncWords), SYNC),
      () => optional(1, 200),
      () => applyRitualDeliveryPolicy("market-eod-scan", "eod", text(200), { now: NOW }),
      () => optional(2, 5),
      () => applyRitualDeliveryPolicy("nightly-close", "close", text(100), { now: NOW }),
      () => optional(3, 5),
    ];
    return pushes.map((push) => {
      if (reserved) {
        for (const id of ["market-morning-scan", "weekly-review"]) {
          expect(applyRitualDeliveryPolicy(id, `r-${id}`, text(240), { now: NOW })).toMatchObject({ deliver: true, reason: "reserved" });
        }
      }
      const d = push();
      return { deliver: d.deliver, reason: d.reason, text: d.text, words: d.words };
    });
  }

  it.each([
    // Push-bound: digest, sync, two chat-only, close = 5; the rest are held.
    [300, [true, false, true, true, true, false, true, false]],
    // Word-bound after the sync: 100 + 1100 + 200 = 1400.
    [1100, [true, false, true, true, false, false, true, false]],
  ])("the same day (sync of %i words) gives the same decisions with and without them", (syncWords, delivered) => {
    const without = day(false, syncWords);
    db().close();
    expect(without.map((d) => d.deliver)).toEqual(delivered);
    expect(day(true, syncWords)).toEqual(without);
  });
});

describe("Phase 5 seam — mute (5.5)", () => {
  beforeEach(() => {
    mem.db = new Database(":memory:");
    seedSync();
  });
  afterEach(() => {
    db().close();
    vi.restoreAllMocks();
  });

  it("a global mute defers every non-exempt push; an expired mute delivers", () => {
    setMutedUntil(GLOBAL_MUTE_ID, new Date("2026-08-24T21:00:00Z"));
    const d = applyRitualDeliveryPolicy("market-eod-scan", "t1", "SPY −1.2%", { now: NOW });
    expect(d).toMatchObject({ deliver: false, reason: "muted" });
    expect(deferrals()).toEqual([{ ritual_id: "market-eod-scan", title: "market-eod-scan", reason: "muted" }]);
    const later = applyRitualDeliveryPolicy("market-eod-scan", "t2", "SPY −1.2%", {
      now: new Date("2026-08-24T21:00:01Z"),
    });
    expect(later.deliver).toBe(true);
  });

  it("a mute still defers when the Morning Sync is paused — never silently void (R2 C3)", () => {
    seedSync(0);
    setMutedUntil(GLOBAL_MUTE_ID, new Date("2026-08-24T21:00:00Z"));
    const d = applyRitualDeliveryPolicy("market-eod-scan", "t1", "SPY −1.2%", { now: NOW });
    expect(d).toMatchObject({ deliver: false, reason: "muted" });
    expect(pendingDeferrals()).toHaveLength(1);
  });

  it("the Morning Sync ignores the mute", () => {
    setMutedUntil(GLOBAL_MUTE_ID, new Date("2026-08-25T21:00:00Z"));
    const d = applyRitualDeliveryPolicy("schedule:ms", "t1", "Buenos días", SYNC);
    expect(d.deliver).toBe(true);
  });
});

describe("Phase 5 seam — sent-before (5.1/5.2), word cap (5.3), signal lead (5.4)", () => {
  beforeEach(() => {
    mem.db = new Database(":memory:");
    seedSync();
  });
  afterEach(() => {
    db().close();
    vi.restoreAllMocks();
  });

  it("signal-intelligence: repeated items are dropped with a footer; a fully repeated digest is silenced", () => {
    const a = applyRitualDeliveryPolicy("signal-intelligence", "t1", DIGEST, { now: NOW });
    expect(a).toMatchObject({ deliver: true, droppedItems: 0 });
    expect(a.text).toBe(DIGEST);

    const partial = DIGEST.replace(
      "- Meta abre WhatsApp Calling API — https://example.com/wa-calling",
      "- OpenAI publica Realtime v2 — https://example.com/realtime",
    );
    const b = applyRitualDeliveryPolicy("signal-intelligence", "t2", partial, {
      now: new Date("2026-08-25T18:00:00Z"),
    });
    // The bold title normalises to 11 chars (< 12) and is not an item — only
    // the Anthropic finding repeats.
    expect(b).toMatchObject({ deliver: true, droppedItems: 1 });
    expect(b.text).not.toContain("Anthropic");
    expect(b.text).toContain("OpenAI publica Realtime v2");
    expect(b.text).toContain("**Señales — hoy**");
    expect(b.text).toContain("(1 señal ya enviada omitida)");

    const c = applyRitualDeliveryPolicy("signal-intelligence", "t3", DIGEST, {
      now: new Date("2026-08-26T18:00:00Z"),
    });
    expect(c).toMatchObject({ deliver: false, reason: "no_new_items" });
    expect(ledger().at(-1)).toMatchObject({ delivered: 0, reason: "no_new_items" });
  });

  it("a silenced digest does not consume the reading budget", () => {
    applyRitualDeliveryPolicy("signal-intelligence", "t1", DIGEST, { now: NOW });
    applyRitualDeliveryPolicy("signal-intelligence", "t2", DIGEST, { now: NOW });
    const used = db()
      .prepare("SELECT COUNT(*) AS n FROM ritual_deliveries WHERE delivered = 1")
      .get() as { n: number };
    expect(used.n).toBe(1);
  });

  it("other rituals are never line-filtered (market scans repeat tickers by design)", () => {
    const scan = "- SPY 450 → 452\n- QQQ 380 → 381";
    applyRitualDeliveryPolicy("market-eod-scan", "t1", scan, { now: NOW });
    const d = applyRitualDeliveryPolicy("market-eod-scan", "t2", scan, { now: NOW });
    expect(d).toMatchObject({ deliver: true, droppedItems: 0 });
    expect(d.text).toBe(scan);
  });

  it("skill-evolution is suppressed (5.3 — the memory bank + mc-ctl task keep it)", () => {
    const d = applyRitualDeliveryPolicy("skill-evolution", "t1", "EVOLUTION REPORT", { now: NOW });
    expect(d).toMatchObject({ deliver: false, reason: "suppressed" });
  });

  it("nightly-close is capped at 250 words on Telegram with a pointer to the email", () => {
    const long = Array.from({ length: 40 }, (_, i) => `- línea ${i} con ocho palabras en total aquí mismo`).join("\n");
    const d = applyRitualDeliveryPolicy("nightly-close", "t1", long, { now: NOW });
    expect(d.deliver).toBe(true);
    const [body, pointer] = d.text.split("\n\n📄 ");
    expect(body.split(/\s+/).filter(Boolean).length).toBeLessThanOrEqual(250);
    expect(pointer).toBe("Completo en el correo.");
    expect(d.text).not.toContain("línea 39");
    // A short close is untouched.
    const short = applyRitualDeliveryPolicy("nightly-close", "t2", "Cierre breve.", { now: NOW });
    expect(short.text).toBe("Cierre breve.");
  });

  it("capWords cuts at a line boundary", () => {
    expect(capWords("a b c\nd e f\ng h", 4, "P")).toBe("a b c\n\nP");
    expect(capWords("a b", 4, "P")).toBe("a b");
  });

  it("signal digest: a ≥10 % tracked move is prepended deterministically and 'estables' is flagged", () => {
    ensureIntelTables(db());
    const ins = db().prepare(
      "INSERT INTO signals (source, domain, signal_type, key, value_numeric, collected_at) VALUES ('coingecko','financial','numeric','bitcoin',?,?)",
    );
    ins.run(60000, "2026-08-23 17:00:00");
    ins.run(73200, "2026-08-24 17:30:00");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const d = applyRitualDeliveryPolicy("signal-intelligence", "t1", "Crypto estables hoy.\n" + DIGEST, { now: NOW });
    expect(d.deliver).toBe(true);
    expect(d.text.startsWith("📈 Movimientos ≥10%: BTC +22.0% (24h)")).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("estables"));
  });

  it("no signals table → no lead line, digest still delivers", () => {
    const d = applyRitualDeliveryPolicy("signal-intelligence", "t1", DIGEST, { now: NOW });
    expect(d.text).toBe(DIGEST);
  });
});

// The word cap runs after the reply check: a kept placeholder is always
// explained by the full line, once, last; the line never counts against the
// cap; a text without the placeholder is cut exactly as before.
describe("word cap after the reply check: the password-withheld line survives whole", () => {
  const P = PASSWORD_WITHHELD_PLACEHOLDER;
  const L = PASSWORD_WITHHELD_LINE;
  const lines = (s: string) => s.split(L).length - 1;
  const words = (s: string) => s.split(/\s+/).filter(Boolean).length;
  const filler = (n: number) =>
    Array.from({ length: n }, (_, i) => `línea ${i} con seis palabras aquí`).join("\n");
  const PTR = "📄 Completo: /rituales completo 1";

  beforeEach(() => {
    mem.db = new Database(":memory:");
    seedSync();
  });
  afterEach(() => {
    db().close();
    vi.restoreAllMocks();
  });

  it(`a Telegram-only push over ${TELEGRAM_PUSH_WORD_CAP} words keeps its placeholder and ends with the full line once`, () => {
    const post = `Buzón listo, clave: ${P}\n${filler(120)}\n\n${L}`;
    const d = applyRitualDeliveryPolicy("schedule:williams", "t1", post, {
      displayName: "Williams Journal",
      scheduleId: "williams",
      now: NOW,
    });
    expect(d.deliver).toBe(true);
    expect(d.text.endsWith(`\n\n${L}`)).toBe(true);
    expect(lines(d.text)).toBe(1);
    expect(d.text).toContain(`clave: ${P}`);
    const [body, rest] = d.text.split("\n\n📄 ");
    expect(words(body)).toBeLessThanOrEqual(TELEGRAM_PUSH_WORD_CAP);
    expect(rest).toMatch(new RegExp(`^Completo: /rituales completo \\d+\\n\\n`));
  });

  it("the capped log line reports the count the decision used: the line excluded", () => {
    const body = `Buzón listo, clave: ${P}\n${filler(120)}`;
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    applyRitualDeliveryPolicy("schedule:williams", "t1", `${body}\n\n${L}`, {
      displayName: "Williams Journal",
      scheduleId: "williams",
      now: NOW,
    });
    const capped = log.mock.calls.map((c) => String(c[0])).filter((m) => m.includes(": capped "));
    expect(capped).toHaveLength(1);
    expect(capped[0]).toContain(`capped ${countWords(body)} → ${TELEGRAM_PUSH_WORD_CAP} words`);
  });

  // The emailed share is a word budget too: the line counts against it no more
  // than against the cap, so it never turns a delivery into a deferral.
  it(`an emailed push cut to ${EMAILED_PUSH_WORD_CAP} words keeps the line whole after the inbox pointer, inside the emailed share`, () => {
    const digest = `- clave del buzón: ${P}\n${Array.from({ length: 80 }, (_, i) => `- señal ${i} con ocho palabras en la línea aquí`).join("\n")}\n\n${L}`;
    const d = applyRitualDeliveryPolicy("signal-intelligence", "t1", digest, { now: NOW });
    expect({ deliver: d.deliver, reason: d.reason }).toEqual({ deliver: true, reason: "default" });
    expect(d.text.endsWith(`📄 Completo en el correo.\n\n${L}`)).toBe(true);
    expect(lines(d.text)).toBe(1);
    expect(words(d.text.split("\n\n📄 ")[0])).toBeLessThanOrEqual(EMAILED_PUSH_WORD_CAP);
  });

  it("a placeholder the cap cut away leaves no line", () => {
    const text = `${filler(60)}\nclave: ${P}\n\n${L}`;
    const out = capWords(text, 20, PTR);
    expect(out).not.toContain(P);
    expect(lines(out)).toBe(0);
    expect(out.endsWith(PTR)).toBe(true);
  });

  it("a text exactly at the cap is unchanged: the line is not counted", () => {
    const body = `clave: ${P} ${"uno ".repeat(17).trim()}`;
    expect(words(body)).toBe(20);
    const text = `${body}\n\n${L}`;
    expect(capWords(text, 20, PTR)).toBe(text);
  });

  it("a cap smaller than the line itself still delivers the whole line", () => {
    const text = `clave: ${P}\nuno dos tres cuatro cinco seis\n\n${L}`;
    expect(words(L)).toBeGreaterThan(5);
    expect(capWords(text, 5, PTR)).toBe(`clave: ${P}\n\n${PTR}\n\n${L}`);
  });

  it("a text that already ends with the line and is within the cap is unchanged", () => {
    const text = `Listo, clave: ${P}\n\n${L}`;
    expect(capWords(text, TELEGRAM_PUSH_WORD_CAP, PTR)).toBe(text);
  });

  it("a placeholder without its line, kept by the cut, gets the line once at the end", () => {
    const text = `clave: ${P}\n${filler(10)}`;
    expect(capWords(text, 10, PTR)).toBe(`clave: ${P}\nlínea 0 con seis palabras aquí\n\n${PTR}\n\n${L}`);
  });

  it("a Telegram-only text over the cap only because of the line is delivered whole, with no deferral", () => {
    const body = `clave: ${P} ${"palabra ".repeat(TELEGRAM_PUSH_WORD_CAP - 3).trim()}`;
    expect(words(body)).toBe(TELEGRAM_PUSH_WORD_CAP);
    const text = `${body}\n\n${L}`;
    const d = applyRitualDeliveryPolicy("schedule:williams", "t1", text, {
      displayName: "Williams Journal",
      scheduleId: "williams",
      now: NOW,
    });
    expect(d.text).toBe(text);
    expect(deferrals()).toEqual([]);
  });

  // The harness's check line: counted nowhere, dropped by no cut.
  const C = `📋 Revisión automática, puntos cumplidos: 0 de 1. Resultado: no pasó la revisión. Falló la comprobación de: «${"punto ".repeat(20).trim()} https://example.com/punto».`;
  const chatOnly = (text: string, task = "t1") =>
    applyRitualDeliveryPolicy("schedule:williams", task, text, {
      displayName: "Williams Journal",
      scheduleId: "williams",
      now: NOW,
    });

  it("a chat text over the cap only because of the check line is delivered whole", () => {
    const text = `${"palabra ".repeat(TELEGRAM_PUSH_WORD_CAP).trim()}\n\n${C}`;
    expect(chatOnly(text)).toMatchObject({ deliver: true, text, words: TELEGRAM_PUSH_WORD_CAP });
    expect(deferrals()).toEqual([]);
  });

  it("a 900-word line of the check line's form is capped like any report", () => {
    const d = chatOnly(C.replace("punto ", "punto ".repeat(900)));
    expect(words(d.text.split("\n\n📄 ")[0])).toBe(TELEGRAM_PUSH_WORD_CAP);
    expect(d.words).toBe(words(d.text));
  });

  it("the stored full text of a cut push holds the check line as it came in", () => {
    const text = `${filler(120)}\n\n${C}`;
    chatOnly(text);
    expect(db().prepare("SELECT text, reason FROM ritual_deferrals").all()).toEqual([{ text, reason: "capped" }]);
  });

  it.each([
    ["muted", () => setMutedUntil(GLOBAL_MUTE_ID, new Date("2026-08-24T21:00:00Z"))],
    ["budget", () => fillBudget(PUSH_CAP - 2)],
  ])("a held-back report (%s) is queued and recorded with the check line as it came in", (reason, holdBack) => {
    holdBack();
    const text = `Reporte breve\n\n${C}`;
    const d = chatOnly(text);
    const queued = db().prepare("SELECT text, reason FROM ritual_deferrals").all();
    expect({ deliver: d.deliver, text: d.text, queued }).toEqual({ deliver: false, text, queued: [{ text, reason }] });
    expect(ledger().at(-1)).toMatchObject({ delivered: 0, reason, words: 2 });
  });

  it("a cut keeps the same lines as without the check line, which follows the pointer whole", () => {
    expect(capWords(`${filler(10)}\n\n${C}`, 13, PTR)).toBe(`${capWords(filler(10), 13, PTR)}\n\n${C}`);
    const d = chatOnly(`${filler(120)}\n\n${C}`);
    expect(d.text).toMatch(/\n\n📄 Completo: \/rituales completo \d+\n\n📋 /);
    expect(d.text.endsWith(C)).toBe(true);
    expect(d.words).toBe(words(d.text) - words(C));
  });

  it("a cut keeps both harness lines, the withheld one last", () => {
    const text = `clave: ${P}\n${filler(10)}\n\n${L}\n\n${C}`;
    expect(capWords(text, 10, PTR)).toBe(`clave: ${P}\nlínea 0 con seis palabras aquí\n\n${PTR}\n\n${C}\n\n${L}`);
  });

  it("a mailed push stays inside the emailed share with the check line", () => {
    const digest = Array.from({ length: 80 }, (_, i) => `- señal ${i} con ocho palabras en la línea aquí`).join("\n");
    const d = applyRitualDeliveryPolicy("signal-intelligence", "t1", `${digest}\n\n${C}`, { now: NOW });
    expect(d).toMatchObject({ deliver: true, reason: "default" });
    expect(d.text.endsWith(`📄 Completo en el correo.\n\n${C}`)).toBe(true);
  });

  it("sent-before: a link in the check line is no item, and the line stays when items are dropped", () => {
    const a = "- Hallazgo uno sobre agentes — https://example.com/uno";
    const b = "- Novedad distinta del mercado eléctrico — https://example.com/dos";
    const run = (task: string, text: string) =>
      applyRitualDeliveryPolicy("signal-intelligence", task, text, { now: NOW, forced: true });
    run("t1", `${a}\n\n${C}`);
    expect(db().prepare("SELECT COUNT(*) AS n FROM ritual_sent_items").get()).toEqual({ n: 1 });
    expect(run("t2", `${a}\n${b}\n\n${C}`).text).toBe(`${b}\n\n(1 señal ya enviada omitida)\n\n${C}`);
    expect(run("t3", `${a}\n\n${C.replace("/punto", "/nuevo")}`)).toMatchObject({ deliver: false, reason: "no_new_items" });
  });

  it("a failure notice near its word bound is still one with the check line", () => {
    fillBudget(PUSH_CAP - 2);
    const notice = `### Resultado: ❌ Error al publicar\n${"palabra ".repeat(290).trim()}`;
    expect(chatOnly(notice)).toMatchObject({ deliver: true });
    expect(chatOnly(`${notice}\n\n${C}`, "t2")).toMatchObject({ deliver: true });
  });
});
