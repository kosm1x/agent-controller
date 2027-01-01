/**
 * World-event alerts end to end on a scratch in-memory database: the real
 * delivery function with a controlled send, the real switch command, and the
 * two tools that show the stored alerts to the model.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";

const mem = vi.hoisted(() => ({ db: null as unknown }));
vi.mock("../db/index.js", () => ({
  getDatabase: () => mem.db,
  writeWithRetry: <T>(fn: () => T): T => fn(),
}));
vi.mock("../rituals/dynamic.js", () => ({ listSchedules: () => [], setScheduleActive: vi.fn() }));

import { ensureIntelTables } from "../db/intel-schema.js";
import { toMexTime } from "../lib/timezone.js";
import { handleRitualesCommand } from "../rituals/rituales-command.js";
import { intelAlertHistoryTool } from "../tools/builtin/intel-alert-history.js";
import { intelStatusTool } from "../tools/builtin/intel-status.js";
import { deliverPendingAlerts } from "./alert-delivery.js";
import {
  DEDUP_WINDOW_HOURS,
  createAlert,
  evaluateDeltas,
  getUndeliveredAlerts,
  shouldSuppress,
  type AlertRow,
} from "./alert-router.js";

const db = () => mem.db as Database.Database;
const row = (id: number) => db().prepare("SELECT * FROM signal_alerts WHERE id = ?").get(id) as AlertRow;
const quakes = (current: number, severity: "critical" | "high" = "critical") =>
  createAlert(
    evaluateDeltas([{ source: "usgs", key: "quakes_5plus", previous: 1, current, changeRatio: 4.5, severity }])[0],
  );
const switchOff = () => handleRitualesCommand("/rituales alertas apagar");
const switchOn = () => handleRitualesCommand("/rituales alertas encender");

let sent: string[];
const send = vi.fn(async (text: string) => {
  sent.push(text);
});

/** Everything but the two delivery columns. */
const stored = (id: number) => {
  const { delivered_at: _at, delivered_via: _via, ...rest } = row(id);
  return rest;
};

const STORED_TITLE = "🔴 usgs/quakes_5plus: 1 ↑ 10 (Δ +9)";
const STORED_BODY = "quakes_5plus changed from 1 to 10 (critical, ratio 4.5x)";

beforeEach(() => {
  mem.db = new Database(":memory:");
  ensureIntelTables(db());
  sent = [];
  send.mockClear();
});
afterEach(() => {
  if (db().open) db().close();
});

describe("switch on (the default)", () => {
  it("sends the Spanish text, marks as before and leaves the stored text alone", async () => {
    const id = quakes(10);
    const before = stored(id);
    expect(await deliverPendingAlerts(send)).toBe(1);
    expect(sent).toEqual([
      "<b>🚨 Alerta urgente — Eventos del mundo</b>\n\n" +
        "🔴 Sismos fuertes, de magnitud cinco o más: 1 ↑ 10 (cambio +9)\n" +
        "<i>Pasó de 1 a 10 (gravedad crítica, 4.5x el umbral de aviso)</i>\n",
    ]);
    expect(row(id).delivered_via).toBe("telegram");
    expect(row(id).delivered_at).not.toBeNull();
    expect(stored(id)).toEqual(before);
    expect(row(id)).toMatchObject({ title: STORED_TITLE, body: STORED_BODY });
  });

  it("an alert with no Spanish form goes out with its stored text", async () => {
    createAlert({ tier: "PRIORITY", domain: "x", title: "new shape", body: "b".repeat(250), signalIds: [], contentHash: "h" });
    await deliverPendingAlerts(send);
    expect(sent[0]).toContain(`\nnew shape\n<i>${"b".repeat(200)}...</i>`);
  });

  it("a long Spanish batch is sent whole", async () => {
    const d = { source: "gdelt", key: "goldstein_avg", previous: 0.3, current: 1.46, changeRatio: 1.16, severity: "moderate" as const };
    createAlert(evaluateDeltas([d, d, d, d, { ...d, current: 1.99 }])[0]);
    await deliverPendingAlerts(send);
    expect(sent[0]).toContain("<b>⚠️ Alerta prioritaria — Eventos del mundo</b>");
    expect(sent[0]).toContain("🟠 Geopolítica: 5 señales moderadas");
    expect(sent[0]).toContain("0.3 ↑ 1.99 (cambio +1.69)</i>");
  });

  it("a failing switch read counts as on", async () => {
    quakes(10);
    switchOff();
    // Only the control table is broken; the alert table still works.
    db().exec("DROP TABLE ritual_controls; CREATE VIEW ritual_controls AS SELECT 1 AS broken");
    expect(await deliverPendingAlerts(send)).toBe(1);
    expect(sent).toHaveLength(1);
  });

  it("a failed send stays pending and is retried, as before", async () => {
    const id = quakes(10);
    expect(await deliverPendingAlerts(() => Promise.reject(new Error("down")))).toBe(0);
    expect(row(id)).toMatchObject({ delivered_at: null, delivered_via: null });
    expect(await deliverPendingAlerts(send)).toBe(1);
  });
});

describe("switch off", () => {
  it("sends nothing, keeps the row, never retries it, and never sends it later; the next new alert is sent", async () => {
    switchOff();
    const flash = quakes(10);
    const priority = quakes(7, "high");
    const before = [stored(flash), stored(priority)];

    expect(await deliverPendingAlerts(send)).toBe(0);
    expect(row(flash)).toMatchObject({ delivered_at: null, delivered_via: "off" });
    expect(row(priority)).toMatchObject({ delivered_at: null, delivered_via: "off" });
    expect([stored(flash), stored(priority)]).toEqual(before);
    expect(getUndeliveredAlerts()).toEqual([]);
    expect(await deliverPendingAlerts(send)).toBe(0);

    switchOn();
    expect(await deliverPendingAlerts(send)).toBe(0);
    expect(send).not.toHaveBeenCalled();

    const next = quakes(12);
    expect(await deliverPendingAlerts(send)).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("1 ↑ 12 (cambio +11)");
    expect(sent[0]).not.toContain("1 ↑ 10");
    expect(row(next).delivered_via).toBe("telegram");
  });

  it("more than one page of waiting alerts is retired in one pass", async () => {
    switchOff();
    for (let i = 0; i < 45; i++) quakes(10 + i);
    for (let i = 0; i < 25; i++) quakes(10 + i, "high");
    await deliverPendingAlerts(send);
    // Checked before switching on, which retires a rest by itself.
    expect(getUndeliveredAlerts()).toEqual([]);
    switchOn();
    await deliverPendingAlerts(send);
    expect(send).not.toHaveBeenCalled();
  });

  it("alerts no delivery pass saw while off are not sent when it goes on", async () => {
    switchOff();
    const id = quakes(10); // e.g. created at boot, before the chat is connected
    switchOn();
    await deliverPendingAlerts(send);
    expect(send).not.toHaveBeenCalled();
    expect(row(id).delivered_via).toBe("off");
  });

  it("switching on when already on drops nothing that waits", async () => {
    quakes(10);
    switchOn();
    expect(await deliverPendingAlerts(send)).toBe(1);
  });

  it("switched off while the first message is being sent: the second tier is not sent", async () => {
    const flash = quakes(10);
    const priority = quakes(7, "high");
    await deliverPendingAlerts(async (text) => {
      await send(text);
      switchOff();
    });
    expect(sent).toHaveLength(1);
    expect(row(flash).delivered_via).toBe("telegram");
    expect(row(priority)).toMatchObject({ delivered_at: null, delivered_via: "off" });
  });

  it("leaves ROUTINE alerts and rows already sent untouched", async () => {
    const done = quakes(10);
    await deliverPendingAlerts(send);
    const routine = createAlert({ tier: "ROUTINE", domain: "x", title: "t", body: "b", signalIds: [], contentHash: "r" });
    const before = [row(done), row(routine)];
    switchOff();
    await deliverPendingAlerts(send);
    expect([row(done), row(routine)]).toEqual(before);
  });
});

describe("the repeat filter: why the on reply says only that a similar alert may not be sent", () => {
  const delta = (current: number, severity: "critical" | "high" = "critical") =>
    evaluateDeltas([{ source: "usgs", key: "quakes_5plus", previous: 1, current, changeRatio: 4.5, severity }])[0];
  const age = (id: number, minutes: number) =>
    db().prepare("UPDATE signal_alerts SET created_at = datetime('now', ?) WHERE id = ?").run(`-${minutes} minutes`, id);

  it("holds the same data at the same severity for the window, whatever the figure and even if never sent", async () => {
    switchOff();
    const id = quakes(10);
    await deliverPendingAlerts(send);
    switchOn();
    expect(shouldSuppress(delta(30))).toBe(true);
    expect(shouldSuppress(delta(30, "high"))).toBe(false);
    age(id, DEDUP_WINDOW_HOURS * 60 - 1);
    expect(shouldSuppress(delta(30))).toBe(true);
    age(id, DEDUP_WINDOW_HOURS * 60 + 1);
    expect(shouldSuppress(delta(30))).toBe(false);
  });

  it("a grouped alert with one more member, or in another order, is not held", () => {
    const group = (...keys: string[]) =>
      evaluateDeltas(
        keys.map((key) => ({ source: "gdelt", key, previous: 1, current: 2, changeRatio: 1.2, severity: "moderate" as const })),
      )[0];
    createAlert(group("a", "b", "c"));
    expect(shouldSuppress(group("a", "b", "c"))).toBe(true);
    expect(shouldSuppress(group("a", "b", "c", "d"))).toBe(false);
    expect(shouldSuppress(group("b", "a", "c"))).toBe(false);
  });
});

describe("what the model reads through the two tools", () => {
  const tools = async () => [await intelAlertHistoryTool.execute({}), await intelStatusTool.execute({})];
  const expected = (id: number, delivery: string, state: string) => [
    `🔔 Alert History — 1 alerts (last 48h)\n\n[FLASH] ${STORED_TITLE}\n  ${STORED_BODY}\n` +
      `  Delivery: ${delivery} | Created: ${toMexTime(row(id).created_at)}\n`,
    "📡 Intelligence Depot — STOPPED\n\nCollectors:\n\nSignals (last 24h):\n  No signals collected yet.\n\n" +
      `Alerts (last 24h): 1\n  [FLASH] ${STORED_TITLE} (${state})`,
  ];

  it("a pending row reads as before; the same row retired by the switch has its own label, also after switching on", async () => {
    const id = quakes(10);
    const pending = await tools();
    expect(pending).toEqual(expected(id, "⏳ pending", "pending"));
    switchOff();
    await deliverPendingAlerts(send);
    expect(row(id).delivered_via).toBe("off");
    const retired = expected(
      id,
      "🔕 not sent, and will not be (chat alerts were switched off)",
      "not sent, and will not be: chat alerts were switched off",
    );
    expect(await tools()).toEqual(retired);
    switchOn();
    expect(await tools()).toEqual(retired);
  });

  it("a sent row reads as before, in the stored English", async () => {
    const id = quakes(10);
    await deliverPendingAlerts(send);
    expect(await tools()).toEqual(expected(id, `✅ telegram at ${toMexTime(row(id).delivered_at!)}`, "delivered"));
  });
});
