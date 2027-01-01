import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import type { ScheduledTaskRow } from "./dynamic.js";

const mocks = vi.hoisted(() => ({
  db: null as unknown,
  schedules: [] as unknown[],
  setScheduleActive: vi.fn(() => true),
}));
vi.mock("../db/index.js", () => ({ getDatabase: () => mocks.db }));
vi.mock("./dynamic.js", () => ({
  listSchedules: () => mocks.schedules,
  setScheduleActive: mocks.setScheduleActive,
}));

import { rituals } from "./config.js";
import { ensureIntelTables } from "../db/intel-schema.js";
import { DEDUP_WINDOW_HOURS } from "../intel/alert-router.js";
import { GLOBAL_MUTE_ID, activeMuteUntil, enqueueDeferral, isRitualPaused, worldAlertsOn } from "./ritual-controls.js";
import {
  findEntry,
  handleRitualesCommand,
  listRitualEntries,
  parseRitualesCommand,
  parseUntil,
  renderList,
  zonedInstant,
} from "./rituales-command.js";

const NOW = new Date("2026-08-24T18:30:00Z"); // Mon 12:30 MX
const ENABLED = rituals.filter((r) => r.enabled).length;

function sched(overrides: Partial<ScheduledTaskRow>): ScheduledTaskRow {
  return {
    id: 1,
    schedule_id: "id",
    name: "x",
    description: "",
    cron_expr: "0 8 * * *",
    tools: "[]",
    delivery: "telegram",
    email_to: null,
    email_subject: null,
    active: 1,
    last_run_at: "2026-08-24 14:00:00",
    created_at: "2026-08-01 00:00:00",
    ...overrides,
  };
}

beforeEach(() => {
  mocks.db = new Database(":memory:");
  mocks.setScheduleActive.mockClear();
  mocks.schedules = [
    sched({ id: 47, schedule_id: "6c312196-ms", name: "Morning Sync — Piotr 8am", cron_expr: "0 8 * * *" }),
    sched({ id: 58, schedule_id: "bdb82f0c-post", name: "Transición al Posthumanismo — Reflexión", cron_expr: "0 12 * * 1-5" }),
    sched({ id: 59, schedule_id: "cbd14c88-quim", name: "Química Básica — Tarjeta", cron_expr: "0 13 * * *", active: 0, last_run_at: "2026-08-23 19:00:00" }),
    sched({ id: 3, schedule_id: "c98f48b0-old", name: "PipeSong Tech Radar", cron_expr: "0 9 */3 * *", active: 0, last_run_at: "2026-06-01 15:00:00" }),
  ];
});
afterEach(() => {
  (mocks.db as Database.Database).close();
  vi.restoreAllMocks();
});

describe("parseRitualesCommand", () => {
  it("grammar", () => {
    expect(parseRitualesCommand("/rituales")).toEqual({ kind: "list" });
    expect(parseRitualesCommand("rituales")).toEqual({ kind: "list" });
    expect(parseRitualesCommand("/rituales pausa 3")).toEqual({ kind: "pause", target: "3" });
    expect(parseRitualesCommand("/rituales pausar química")).toEqual({ kind: "pause", target: "química" });
    expect(parseRitualesCommand("/rituales reanuda 3")).toEqual({ kind: "resume", target: "3" });
    expect(parseRitualesCommand("/rituales silencio hasta 15:00")).toEqual({ kind: "mute", until: "15:00" });
    expect(parseRitualesCommand("/rituales silencio 3pm")).toEqual({ kind: "mute", until: "3pm" });
    expect(parseRitualesCommand("/rituales silencio off")).toEqual({ kind: "unmute" });
    expect(parseRitualesCommand("/rituales completo 42")).toEqual({ kind: "full", id: 42 });
    expect(parseRitualesCommand("/rituales completo #7")).toEqual({ kind: "full", id: 7 });
    expect(parseRitualesCommand("/rituales qué")).toEqual({ kind: "help" });
    expect(parseRitualesCommand("ritualesco")).toBeNull();
    expect(parseRitualesCommand("dame los rituales")).toBeNull();
  });

  it("the world-alerts forms, and the older forms around them", () => {
    for (const t of ["apagar", "apaga", "OFF", "no"])
      expect(parseRitualesCommand(`/rituales alertas ${t}`)).toEqual({ kind: "worldAlerts", on: false });
    for (const t of ["encender", "enciende", "on", "sí", "si"])
      expect(parseRitualesCommand(`rituales alertas ${t} `)).toEqual({ kind: "worldAlerts", on: true });
    expect(parseRitualesCommand("/rituales alertas")).toEqual({ kind: "help" });
    expect(parseRitualesCommand("/rituales alertas 15:00")).toEqual({ kind: "help" });
    expect(parseRitualesCommand("/rituales pausa alertas")).toEqual({ kind: "pause", target: "alertas" });
    expect(parseRitualesCommand("/rituales silencio off")).toEqual({ kind: "unmute" });
  });

  const OFF = ["apagar", "apaga", "quitar", "quita", "silenciar", "silencia", "off", "no"];
  const ON = ["encender", "enciende", "prender", "prende", "on", "sí", "si"];
  it.each([...OFF.map((v) => [v, false] as const), ...ON.map((v) => [v, true] as const)])(
    "everyday phrasing with %s: either order, article, singular, full stop",
    (verb, on) => {
      for (const noun of ["alertas", "alerta", "las alertas", "la alerta", "Alertas del mundo", "las alertas del mundo"])
        for (const t of [`${noun} ${verb}`, `${verb} ${noun}`, `${noun} ${verb}.`, `${verb} ${noun}.`].filter((x) => !/^no /.test(x)))
          expect(parseRitualesCommand(`/rituales ${t}`), t).toEqual({ kind: "worldAlerts", on });
    },
  );

  it("a description is not an order: it gets the help", () => {
    for (const t of ["alerta activa", "la alerta activa.", "alerta del mundo activa"])
      expect(parseRitualesCommand(`/rituales ${t}`), t).toEqual({ kind: "help" });
    for (const t of ["no alertas", "no alerta.", "no las alertas", "no alertas del mundo"])
      expect(parseRitualesCommand(`/rituales ${t}`), t).toEqual({ kind: "help" });
  });

  it("verbs shared with the routines parse the same in both word orders; the handler looks for a routine first", () => {
    for (const v of ["pausar", "pausa", "pause", "desactivar", "desactiva", "detener", "detén"]) {
      expect(parseRitualesCommand(`/rituales alertas ${v}.`)).toEqual({ kind: "pause", target: "alertas" });
      expect(parseRitualesCommand(`/rituales ${v} alertas`)).toEqual({ kind: "pause", target: "alertas" });
    }
    for (const v of ["activar", "activa", "reanudar", "reanuda", "resume"]) {
      expect(parseRitualesCommand(`/rituales alertas ${v}.`)).toEqual({ kind: "resume", target: "alertas" });
      expect(parseRitualesCommand(`/rituales ${v} alertas`)).toEqual({ kind: "resume", target: "alertas" });
    }
  });

  it("text that is more than the switch is not the switch", () => {
    expect(parseRitualesCommand("/rituales silencio alertas apagar")).toEqual({ kind: "mute", until: "alertas apagar" });
    expect(parseRitualesCommand("/rituales silencio apagar alertas.")).toEqual({ kind: "mute", until: "apagar alertas." });
    expect(parseRitualesCommand("/rituales apagar alertas de precio")).toEqual({ kind: "help" });
    expect(parseRitualesCommand("/rituales alertas de precio apagar")).toEqual({ kind: "help" });
    expect(parseRitualesCommand("/rituales pausa alertas de precio")).toEqual({ kind: "pause", target: "alertas de precio" });
    expect(parseRitualesCommand("/rituales alertas.")).toEqual({ kind: "help" });
  });
});

describe("listRitualEntries", () => {
  it("numbers code rituals first (config order), then visible schedules; 30-day-old inactive rows are hidden", () => {
    const entries = listRitualEntries(NOW);
    expect(entries.slice(0, ENABLED).every((e) => e.kind === "ritual")).toBe(true);
    expect(entries[0].id).toBe("signal-intelligence");
    const names = entries.map((e) => e.name);
    expect(names).toContain("Morning Sync — Piotr 8am");
    expect(names).toContain("Química Básica — Tarjeta");
    expect(names).not.toContain("PipeSong Tech Radar");
    expect(entries.map((e) => e.n)).toEqual(entries.map((_, i) => i + 1));
    // Inactive rows sort last so an ageing-out row cannot renumber the active ones (R1 W7).
    expect(entries.at(-1)?.name).toBe("Química Básica — Tarjeta");
  });

  it("next fire is in the ritual's own zone; paused entries have no next", () => {
    const entries = listRitualEntries(NOW);
    const post = entries.find((e) => e.id === "bdb82f0c-post")!;
    // Mon 12:30 MX → next L-V 12:00 is Tue 18:00Z
    expect(post.next?.toISOString()).toBe("2026-08-25T18:00:00.000Z");
    const mm = entries.find((e) => e.id === "market-morning-scan")!;
    expect(mm.timezone).toBe("America/New_York");
    expect(mm.next?.toISOString()).toBe("2026-08-25T12:14:00.000Z"); // 08:14 EDT
    const quim = entries.find((e) => e.id === "cbd14c88-quim")!;
    expect(quim.active).toBe(false);
    expect(quim.next).toBeNull();
  });
});

describe("findEntry", () => {
  it("by number, by accent-insensitive prefix, ambiguity", () => {
    const entries = listRitualEntries(NOW);
    // The id of a single match; "ambiguous" passes through as itself.
    const idOf = (e: ReturnType<typeof findEntry>) =>
      e === "ambiguous" ? e : e?.id;
    expect(idOf(findEntry(entries, "1"))).toBe("signal-intelligence");
    expect(idOf(findEntry(entries, "quimica"))).toBe("cbd14c88-quim");
    expect(idOf(findEntry(entries, "QUÍMICA BÁSICA"))).toBe("cbd14c88-quim");
    expect(findEntry(entries, "market")).toBe("ambiguous");
    expect(idOf(findEntry(entries, "market-eod"))).toBe("market-eod-scan");
    expect(findEntry(entries, "999")).toBeNull();
    expect(findEntry(entries, "zzz")).toBeNull();
  });
});

describe("parseUntil / zonedInstant", () => {
  it("MX wall-clock → UTC", () => {
    expect(zonedInstant(NOW, "America/Mexico_City", 15, 0).toISOString()).toBe("2026-08-24T21:00:00.000Z");
    expect(zonedInstant(NOW, "America/Mexico_City", 6, 0, 1).toISOString()).toBe("2026-08-25T12:00:00.000Z");
  });

  it("15:00 today; 3pm; a past hour rolls to tomorrow; mañana = 06:00 next day; garbage → null", () => {
    expect(parseUntil("15:00", NOW)?.toISOString()).toBe("2026-08-24T21:00:00.000Z");
    expect(parseUntil("3pm", NOW)?.toISOString()).toBe("2026-08-24T21:00:00.000Z");
    expect(parseUntil("las 3 pm", NOW)?.toISOString()).toBe("2026-08-24T21:00:00.000Z");
    expect(parseUntil("10:00", NOW)?.toISOString()).toBe("2026-08-25T16:00:00.000Z");
    expect(parseUntil("mañana", NOW)?.toISOString()).toBe("2026-08-25T12:00:00.000Z");
    expect(parseUntil("25:00", NOW)).toBeNull();
    expect(parseUntil("luego", NOW)).toBeNull();
  });
});

describe("handleRitualesCommand", () => {
  it("list renders every entry with state and the help line", () => {
    const out = handleRitualesCommand("/rituales", NOW)!;
    expect(out.startsWith("🗓 Rituales (hora MX)")).toBe(true);
    expect(out).toContain("1. Signal intelligence — diario 06:08 → ");
    expect(out).toContain("Química Básica — Tarjeta — diario 13:00 PAUSADO");
    expect(out).toContain("L-V 08:14 NY");
    expect(out).toContain("/rituales silencio hasta <hora>");
    expect(out).not.toContain("Silencio hasta");
  });

  it("pausa/reanuda a code ritual flips ritual_controls; a schedule flips scheduled_tasks.active", () => {
    expect(handleRitualesCommand("/rituales pausa 1", NOW)).toBe(
      "Pausado: Signal intelligence. Reanuda con /rituales reanuda Signal intelligence.",
    );
    expect(isRitualPaused("signal-intelligence")).toBe(true);
    expect(handleRitualesCommand("/rituales", NOW)).toContain("1. Signal intelligence — diario 06:08 PAUSADO");
    expect(handleRitualesCommand("/rituales reanuda signal", NOW)).toBe("Reanudado: Signal intelligence.");
    expect(isRitualPaused("signal-intelligence")).toBe(false);

    expect(handleRitualesCommand("/rituales reanuda quimica", NOW)).toBe("Reanudado: Química Básica — Tarjeta.");
    expect(mocks.setScheduleActive).toHaveBeenCalledWith("cbd14c88-quim", true);
    // The reply names the schedule (R2 W1: numbers re-sort after a pause).
    expect(handleRitualesCommand("/rituales pausa posthumanismo", NOW)).toBe(
      "Pausado: Transición al Posthumanismo — Reflexión. Reanuda con /rituales reanuda Transición al Posthumanismo.",
    );
    expect(mocks.setScheduleActive).toHaveBeenCalledWith("bdb82f0c-post", false);
  });

  it("completo <id> returns the stored full text; pending deferrals are listed with their handles", () => {
    const id = enqueueDeferral("schedule:post", "t1", "Posthumanismo — 2026-08-24", "Tesis del día: el cuerpo como hardware heredado…", "budget");
    expect(handleRitualesCommand(`/rituales completo ${id}`, NOW)).toBe(
      "📄 Posthumanismo — 2026-08-24\n\nTesis del día: el cuerpo como hardware heredado…",
    );
    expect(handleRitualesCommand("/rituales completo 999", NOW)).toContain("No hay ningún mensaje guardado con id 999");
    expect(handleRitualesCommand("/rituales", NOW)).toContain(`📬 Diferidos pendientes (1): Posthumanismo — 2026-08-24 → /rituales completo ${id}`);
  });

  it("a never-run schedule paused from the phone stays listed (R2 W4)", () => {
    mocks.schedules = [
      ...(mocks.schedules as ScheduledTaskRow[]),
      sched({ id: 60, schedule_id: "new-never-run", name: "Nuevo ritual", active: 0, last_run_at: null, created_at: "2026-08-20 00:00:00" }),
    ];
    expect(listRitualEntries(NOW).map((e) => e.name)).toContain("Nuevo ritual");
  });

  it("unknown / ambiguous targets answer without touching anything", () => {
    expect(handleRitualesCommand("/rituales pausa 99", NOW)).toContain("No encuentro");
    expect(handleRitualesCommand("/rituales pausa market", NOW)).toContain("coincide con varios");
    expect(mocks.setScheduleActive).not.toHaveBeenCalled();
    expect(isRitualPaused("market-morning-scan")).toBe(false);
  });

  it("silencio hasta sets the global mute; the list shows it; off clears it", () => {
    expect(handleRitualesCommand("/rituales silencio hasta 15:00", NOW)).toContain("🔇 Silencio hasta");
    expect(activeMuteUntil(GLOBAL_MUTE_ID, NOW)).toBe("2026-08-24T21:00:00.000Z");
    expect(renderList(listRitualEntries(NOW), NOW)).toContain("🔇 Silencio hasta");
    expect(handleRitualesCommand("/rituales silencio 99:00", NOW)).toContain("Hora no válida");
    expect(handleRitualesCommand("/rituales silencio off", NOW)).toBe("🔔 Silencio desactivado.");
    expect(activeMuteUntil(GLOBAL_MUTE_ID, NOW)).toBeNull();
  });

  it("the silence reply says the two anchor pushes still arrive", () => {
    const out = handleRitualesCommand("/rituales silencio hasta 15:00", NOW)!;
    expect(out.startsWith("🔇 Silencio hasta")).toBe(true);
    expect(out).toContain("se incluye en el Morning Sync. El Morning Sync y el cierre nocturno llegan de todos modos.");
  });

  it("the list's mute line says the same", () => {
    handleRitualesCommand("/rituales silencio hasta 15:00", NOW);
    const line = renderList(listRitualEntries(NOW), NOW).split("\n").find((l) => l.startsWith("🔇"));
    expect(line).toContain("va al Morning Sync. El Morning Sync y el cierre nocturno llegan de todos modos.");
  });

  it("alertas apagar/encender flips the world-alerts switch; the list shows it and the help names it", () => {
    ensureIntelTables(mocks.db as Database.Database);
    const line = () => handleRitualesCommand("/rituales", NOW)!.split("\n").find((l) => l.startsWith("🌍"));
    expect(line()).toBe("🌍 Alertas del mundo: encendidas"); // starts on
    expect(handleRitualesCommand("/rituales alertas apagar", NOW)).toContain("Alertas del mundo apagadas");
    expect(worldAlertsOn()).toBe(false);
    expect(line()).toBe("🌍 Alertas del mundo: APAGADAS");
    expect(activeMuteUntil(GLOBAL_MUTE_ID, NOW)).toBeNull(); // not a silence
    expect(handleRitualesCommand("/rituales alertas encender", NOW)).toContain("Alertas del mundo encendidas");
    expect(worldAlertsOn()).toBe(true);
    const help = handleRitualesCommand("/rituales qué", NOW)!;
    expect(help).toContain("/rituales alertas apagar");
    expect(help).toContain("/rituales alertas encender");
  });

  it("a routine verb on the alerts flips the switch when no routine has that name", () => {
    ensureIntelTables(mocks.db as Database.Database);
    for (const noun of ["alertas", "las alertas", "alertas del mundo."]) {
      expect(handleRitualesCommand(`/rituales pausa ${noun}`, NOW)).toContain("Alertas del mundo apagadas");
      expect(worldAlertsOn()).toBe(false);
      expect(handleRitualesCommand(`/rituales activa ${noun}`, NOW)).toContain("Alertas del mundo encendidas");
      expect(worldAlertsOn()).toBe(true);
    }
    expect(mocks.setScheduleActive).not.toHaveBeenCalled();
  });

  it("a routine whose name contains the noun is still the one paused and resumed", () => {
    mocks.schedules = [
      ...(mocks.schedules as ScheduledTaskRow[]),
      sched({ id: 61, schedule_id: "price-1", name: "Alertas de precio" }),
    ];
    for (const target of ["alertas", "alertas.", "las alertas", "alertas de precio"]) {
      mocks.setScheduleActive.mockClear();
      expect(handleRitualesCommand(`/rituales pausa ${target}`, NOW)).toContain("Pausado: Alertas de precio.");
      expect(mocks.setScheduleActive).toHaveBeenLastCalledWith("price-1", false);
      expect(handleRitualesCommand(`/rituales reanuda ${target}`, NOW)).toBe("Reanudado: Alertas de precio.");
      expect(mocks.setScheduleActive).toHaveBeenLastCalledWith("price-1", true);
      expect(worldAlertsOn()).toBe(true);
    }
  });

  it("every routine verb flips the switch in both word orders when no routine has the noun", () => {
    ensureIntelTables(mocks.db as Database.Database);
    const flip = (t: string, on: boolean) => {
      handleRitualesCommand(`/rituales alertas ${on ? "apagar" : "encender"}`, NOW);
      handleRitualesCommand(`/rituales ${t}`, NOW);
      expect(worldAlertsOn(), t).toBe(on);
    };
    for (const noun of ["alertas", "las alertas", "alerta", "la alerta", "alertas del mundo", "las alertas del mundo"]) {
      for (const v of ["pausar", "pausa", "pause", "desactivar", "desactiva", "detener", "detén"]) for (const t of [`${noun} ${v}.`, `${v} ${noun}.`]) flip(t, false);
      for (const v of ["activar", "activa", "reanudar", "reanuda", "resume"])
        for (const t of [`${noun} ${v}.`, `${v} ${noun}.`])
          if (!/alerta activa/.test(t)) flip(t, true);
    }
  });

  it.each(["Alerta de precio", "Alertas de precio", "La alerta de precio", "Radar de alertas"])(
    "the routine %s is found by the noun in either number, article and word order, before the switch",
    (name) => {
      mocks.schedules = [sched({ id: 61, schedule_id: "price-1", name })];
      for (const noun of ["alertas", "alerta", "las alertas", "la alerta"]) {
        for (const t of [`pausa ${noun}`, `${noun} pausa.`]) {
          expect(handleRitualesCommand(`/rituales ${t}`, NOW), t).toContain(`Pausado: ${name}.`);
          expect(mocks.setScheduleActive).toHaveBeenLastCalledWith("price-1", false);
        }
        for (const t of [`reanuda ${noun}`, `${noun} reanuda.`]) {
          expect(handleRitualesCommand(`/rituales ${t}`, NOW), t).toBe(`Reanudado: ${name}.`);
          expect(mocks.setScheduleActive).toHaveBeenLastCalledWith("price-1", true);
        }
      }
      expect(worldAlertsOn()).toBe(true);
      // The longer noun is not this routine's name, and the other verbs are only the switch's.
      ensureIntelTables(mocks.db as Database.Database);
      handleRitualesCommand("/rituales pausa alertas del mundo", NOW);
      expect(worldAlertsOn()).toBe(false);
      handleRitualesCommand("/rituales alertas encender", NOW);
      expect(worldAlertsOn()).toBe(true);
    },
  );

  it("a routine named with the whole noun is found in either number; several matches are asked about", () => {
    mocks.schedules = [sched({ id: 61, schedule_id: "w-1", name: "La alerta del mundo" })];
    for (const t of ["pausa alertas del mundo", "las alertas del mundo pausa"])
      expect(handleRitualesCommand(`/rituales ${t}`, NOW), t).toContain("Pausado: La alerta del mundo.");
    mocks.schedules = [
      sched({ id: 61, schedule_id: "p-1", name: "Alerta de precio" }),
      sched({ id: 62, schedule_id: "p-2", name: "Alerta de vuelos" }),
    ];
    mocks.setScheduleActive.mockClear();
    for (const t of ["pausa alertas", "alertas pausa", "pausa alerta", "la alerta pausa"])
      expect(handleRitualesCommand(`/rituales ${t}`, NOW), t).toContain("coincide con varios");
    expect(mocks.setScheduleActive).not.toHaveBeenCalled();
    expect(worldAlertsOn()).toBe(true);
  });

  // What a command acts on: the switch, a routine (its id), or nothing but a question back.
  const addressed = (text: string, on: boolean) => {
    handleRitualesCommand(`/rituales alertas ${on ? "apagar" : "encender"}`, NOW);
    mocks.setScheduleActive.mockClear();
    const reply = handleRitualesCommand(`/rituales ${text}`, NOW)!;
    const hit: string[] = mocks.setScheduleActive.mock.calls.map((c) => JSON.stringify(c));
    if (worldAlertsOn() === on) hit.push("switch");
    if (reply.includes("coincide con varios")) hit.push("asked");
    return hit.join("+").replace(`,${on}`, "") || "nothing";
  };
  // "no alertas" and "alerta activa" describe: they get the help and act on nothing.
  const forms = (noun: string, verb: string) =>
    [`${noun} ${verb}`, `${verb} ${noun}`]
      .flatMap((t) => [t, `${t}.`])
      .filter((t) => !/^no |alerta activa/.test(t));
  const NOUNS = ["alertas", "alerta", "las alertas", "la alerta"];

  const SWITCH_PAIRS = [
    ["apagar", "encender"], ["apaga", "enciende"], ["apagar", "prender"], ["apaga", "prende"],
    ["quitar", "encender"], ["quita", "enciende"], ["silenciar", "encender"], ["silencia", "enciende"],
    ["off", "on"], ["no", "sí"], ["no", "si"],
  ];
  const SHARED_PAIRS = [
    ["pausar", "reanudar"], ["pausa", "reanuda"], ["pause", "resume"], ["pausa", "activa"],
    ["desactivar", "activar"], ["desactiva", "activa"], ["detener", "reanudar"], ["detén", "reanuda"],
  ];
  const ROUTINE_SETS = [
    { set: "no routine", names: [], shared: "switch" },
    { set: "one in the plural", names: ["Alertas de precio"], shared: '["r-0"]' },
    { set: "one in the singular", names: ["Alerta de precio"], shared: '["r-0"]' },
    { set: "two", names: ["Alertas de precio", "Alertas de vuelos"], shared: "asked" },
  ];
  it.each(
    ROUTINE_SETS.flatMap((s) => [
      ...SWITCH_PAIRS.map(([off, on]) => ({ ...s, off, on, target: "switch" })),
      ...SHARED_PAIRS.map(([off, on]) => ({ ...s, off, on, target: s.shared })),
    ]),
  )("one pair, one target: $off / $on with $set", ({ names, off, on, target }) => {
    ensureIntelTables(mocks.db as Database.Database);
    mocks.schedules = names.map((name, i) => sched({ id: 61 + i, schedule_id: `r-${i}`, name }));
    for (const noun of NOUNS) {
      for (const t of forms(noun, off)) expect(addressed(t, false), t).toBe(target);
      for (const t of forms(noun, on)) expect(addressed(t, true), t).toBe(target);
    }
    // No routine here carries the whole noun, so both verbs reach the switch.
    for (const t of forms("alertas del mundo", off)) expect(addressed(t, false), t).toBe("switch");
    for (const t of forms("alertas del mundo", on)) expect(addressed(t, true), t).toBe("switch");
  });

  it("one pair, one target also when the article picks one of two routines, with or without the full stop", () => {
    ensureIntelTables(mocks.db as Database.Database);
    mocks.schedules = [
      sched({ id: 61, schedule_id: "r-0", name: "Las alertas de precio" }),
      sched({ id: 62, schedule_id: "r-1", name: "Alertas de vuelos" }),
    ];
    for (const [off, on] of SHARED_PAIRS) {
      for (const t of forms("las alertas", off)) expect(addressed(t, false), t).toBe('["r-0"]');
      for (const t of forms("las alertas", on)) expect(addressed(t, true), t).toBe('["r-0"]');
    }
  });

  it.each(["Superalertas", "Ciberalerta de vuelos", "Superalertas del mundo"])(
    "the routine %s only has the noun inside a longer word: it is not picked, the switch flips",
    (name) => {
      ensureIntelTables(mocks.db as Database.Database);
      mocks.schedules = [sched({ id: 61, schedule_id: "r-0", name })];
      for (const noun of [...NOUNS, "alertas del mundo"]) {
        for (const t of forms(noun, "pausa")) expect(addressed(t, false), t).toBe("switch");
        for (const t of forms(noun, "reanuda")) expect(addressed(t, true), t).toBe("switch");
      }
    },
  );

  // Both replies are pinned whole: any stronger promise, or a word about the
  // system notices other than that they do not change, is red.
  it("the on and off replies, word for word", () => {
    ensureIntelTables(mocks.db as Database.Database);
    expect(handleRitualesCommand("/rituales alertas apagar", NOW)).toBe(
      "🌍 Alertas del mundo apagadas. Todavía puede llegar alguna que ya se estaba enviando. Lo que se registra para el resumen diario no cambia, y los avisos del sistema tampoco. Para encenderlas: /rituales alertas encender.",
    );
    expect(handleRitualesCommand("/rituales alertas encender", NOW)).toBe(
      `🌍 Alertas del mundo encendidas. Las registradas mientras estaban apagadas pueden no enviarse. Una alerta muy parecida a otra registrada en las últimas ${DEDUP_WINDOW_HOURS} horas puede no enviarse.`,
    );
  });

  it("the on reply states the repeat filter's own window, and only as a may", () => {
    ensureIntelTables(mocks.db as Database.Database);
    const out = handleRitualesCommand("/rituales alertas encender", NOW)!;
    expect(out.match(/\d+/g)).toEqual([String(DEDUP_WINDOW_HOURS)]);
    expect(out).toContain(`muy parecida a otra registrada en las últimas ${DEDUP_WINDOW_HOURS} horas puede no enviarse.`);
    // Nothing is promised as sent or as not sent: a grouped alert can repeat, a send can fail.
    expect(out).not.toMatch(/no se envía|no se envían|\bllegan\b|\bllegará/);
  });

  it("the off reply promises no silence for a send already under way, and nothing about other messages arriving", () => {
    const out = handleRitualesCommand("/rituales alertas apagar", NOW)!;
    expect(out).toContain("Todavía puede llegar alguna que ya se estaba enviando.");
    expect(out).not.toMatch(/siguen llegando|no llegará/);
  });

  it("the list and the help say what the alerts switch covers, without the tier's code name", () => {
    for (const t of ["/rituales", "/rituales qué"]) {
      const lines = handleRitualesCommand(t, NOW)!.split("\n").filter((l) => l.includes("eventos del mundo"));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain("(por ejemplo, ");
      expect(lines[0]).toContain("solo van las urgentes y las prioritarias");
      expect(lines[0]).toContain("Apagarlas solo detiene los mensajes.");
      expect(handleRitualesCommand(t, NOW)).not.toContain("FLASH");
    }
  });

  it("non-commands return null", () => {
    expect(handleRitualesCommand("hola", NOW)).toBeNull();
  });
});
