/**
 * update_schedule on the confirmation card (SCH1, 2026-12-21): the same
 * treatment as delete_schedule — key field first on the summary, a Spanish
 * readable line with the schedule as its target — and a result line that
 * names the fields the edit changed. Fold (same day): the readable line also
 * names each change sent, so the person approving sees WHAT changes. Fold 4
 * (2026-12-22): the summary names the approval-needing tools the edited
 * schedule will run unattended, as schedule_task's does at creation.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../dispatch/dispatcher.js", () => ({ submitTask: vi.fn() }));
vi.mock("./index.js", () => ({ getRouter: () => null }));

import { closeDatabase, getDatabase, initDatabase } from "../db/index.js";
import { createSchedule, ensureScheduledTasksTable } from "../rituals/dynamic.js";
import { defineTool } from "../tools/define-tool.js";
import { toolRegistry } from "../tools/registry.js";
import {
  formatConfirmationResult,
  READABLE_CAP,
  renderConfirmationCard,
  renderReadableLine,
  resultLabel,
} from "./confirmation-format.js";
import { renderConfirmationSummary } from "./confirmations.js";

describe("update_schedule — confirmation card and result line", () => {
  it("the readable line is the Spanish verb with the schedule as its target", () => {
    expect(renderReadableLine("update_schedule", { schedule_id: "abc-123" })).toBe(
      "Editar una tarea programada · tarea: abc-123",
    );
  });

  it("an edit of recipient and cron shows both, labelled, in table order", () => {
    expect(
      renderReadableLine("update_schedule", {
        cron: "0 9 * * *",
        schedule_id: "abc-123",
        email_to: "ana@example.com",
      }),
    ).toBe(
      "Editar una tarea programada · tarea: abc-123 · para: ana@example.com · horario: 0 9 * * *",
    );
  });

  it("a passage edit shows reemplaza and por", () => {
    expect(
      renderReadableLine("update_schedule", {
        schedule_id: "abc-123",
        replace_text: "5 puntos",
        with_text: "3 puntos",
      }),
    ).toBe("Editar una tarea programada · tarea: abc-123 · reemplaza: 5 puntos · por: 3 puntos");
  });

  it("an empty with_text labels the passage as deleted, also when a long passage is clipped", () => {
    const id = "0b7e6c1a-5d2f-4e88-9a31-7c4f2d9e6b10";
    const line = renderReadableLine("update_schedule", {
      schedule_id: id,
      replace_text: "x".repeat(120),
      with_text: "",
    })!;
    expect(
      line.startsWith(`Editar una tarea programada (borra un pasaje) · tarea: ${id} · borra el pasaje: xxx`),
    ).toBe(true);
    expect(line).not.toContain("reemplaza:");
    expect(line.length).toBe(READABLE_CAP);
    expect(
      renderReadableLine("update_schedule", { schedule_id: "abc-123", replace_text: "5 puntos", with_text: "" }),
    ).toBe("Editar una tarea programada (borra un pasaje) · tarea: abc-123 · borra el pasaje: 5 puntos");
  });

  it("the verb says a passage is deleted, also when a long name clips the passage away", () => {
    const line = renderReadableLine("update_schedule", {
      schedule_id: "0b7e6c1a-5d2f-4e88-9a31-7c4f2d9e6b10",
      name: "n".repeat(80),
      replace_text: "5 puntos",
      with_text: "",
    })!;
    expect(line.startsWith("Editar una tarea programada (borra un pasaje) · tarea: ")).toBe(true);
    expect(line).not.toContain("borra el pasaje");
    expect(line.length).toBe(READABLE_CAP);
  });

  it("a non-empty or missing with_text keeps the plain verb and the reemplaza label", () => {
    const args = { schedule_id: "abc-123", replace_text: "5 puntos" };
    expect(
      renderReadableLine("update_schedule", { ...args, with_text: " " })!.startsWith(
        "Editar una tarea programada · tarea: abc-123 · reemplaza: 5 puntos · por: ",
      ),
    ).toBe(true);
    expect(renderReadableLine("update_schedule", args)).toBe(
      "Editar una tarea programada · tarea: abc-123 · reemplaza: 5 puntos",
    );
  });

  it("another tool's line ignores an empty with_text", () => {
    expect(
      renderReadableLine("delete_schedule", { schedule_id: "abc-123", replace_text: "5 puntos", with_text: "" }),
    ).toBe("Borrar una tarea programada · tarea: abc-123");
  });

  it("absent fields do not appear", () => {
    const line = renderReadableLine("update_schedule", { schedule_id: "abc-123", cron: "0 9 * * *" });
    expect(line).toBe("Editar una tarea programada · tarea: abc-123 · horario: 0 9 * * *");
    for (const label of ["para:", "vía:", "nombre:", "asunto:", "herramientas:", "reemplaza:", "por:", "texto:"]) {
      expect(line).not.toContain(label);
    }
  });

  it("a long passage keeps the line inside the whole-line cap", () => {
    const line = renderReadableLine("update_schedule", {
      schedule_id: "abc-123",
      replace_text: "x".repeat(400),
      with_text: "y".repeat(400),
    })!;
    expect(line.startsWith("Editar una tarea programada · tarea: abc-123 · reemplaza: xxx")).toBe(true);
    expect(line.length).toBe(READABLE_CAP);
    expect(line.endsWith("…")).toBe(true);
  });

  it("the summary names schedule_id first, like delete_schedule", () => {
    const line = renderConfirmationSummary("update_schedule", {
      cron: "0 9 * * *",
      schedule_id: "abc-123",
    });
    expect(line.startsWith("update_schedule")).toBe(true);
    expect(line).toContain("schedule_id: abc-123");
    expect(line.indexOf("schedule_id: abc-123")).toBeLessThan(line.indexOf("0 9 * * *"));
  });

  // The tail holds the shortest values first and is clipped: without the key
  // field an id longer than the other values would be the part cut off.
  it("the whole schedule id opens the summary and the result label, whatever is clipped", () => {
    const id = "0b7e6c1a-5d2f-4e88-9a31-7c4f2d9e6b10-reporte-semanal";
    const summary = renderConfirmationSummary("update_schedule", {
      name: "n".repeat(45),
      cron: "0 9 * * *",
      delivery: "email",
      email_to: "e".repeat(45),
      email_subject: "a".repeat(45),
      tools: ["t".repeat(40)],
      replace_text: "r".repeat(45),
      with_text: "w".repeat(45),
      schedule_id: id,
    });
    expect(summary.startsWith(`update_schedule(schedule_id: ${id}, `)).toBe(true);
    expect(summary).toContain("…");
    expect(
      resultLabel({ toolName: "update_schedule", summary }).startsWith(
        "update_schedule schedule_id: 0b7e6c1a",
      ),
    ).toBe(true);
  });

  it("the result line names the changed fields", () => {
    expect(
      formatConfirmationResult(
        "update_schedule",
        { schedule_id: "abc-123", cron: "0 9 * * *" },
        { success: true, changed: ["description", "cron"], message: "…" },
      ),
    ).toBe("✅ Schedule editado: description, cron.");
  });

  it("a result without a changed list still reads as an edit", () => {
    expect(
      formatConfirmationResult("update_schedule", { schedule_id: "abc-123" }, { success: true }),
    ).toBe("✅ Schedule editado.");
  });
});

describe("update_schedule — the summary names the tools its runs use unattended", () => {
  const fake = (name: string, readOnly: boolean) =>
    defineTool({
      name,
      readOnlyHint: readOnly,
      destructiveHint: !readOnly,
      idempotentHint: readOnly,
      openWorldHint: true,
      requiresConfirmation: !readOnly,
      description: "test tool",
      parameters: { type: "object", properties: {} },
      execute: () => Promise.resolve("{}"),
    });
  const store = (
    tools: string[],
    delivery: "telegram" | "email" = "telegram",
    scheduleId = "s1",
    cronExpr = "0 8 * * *",
  ) =>
    createSchedule({
      scheduleId,
      name: "Reporte",
      description: "Resume las noticias.",
      cronExpr,
      tools,
      delivery,
      emailTo: "ana@example.com",
    });
  const summary = (args: Record<string, unknown>) =>
    renderConfirmationSummary("update_schedule", { schedule_id: "s1", ...args });

  beforeEach(() => {
    initDatabase(":memory:");
    ensureScheduledTasksTable();
    toolRegistry.register(fake("web_search", true));
    toolRegistry.register(fake("gmail_send", false));
  });
  afterEach(() => closeDatabase());

  it("(a) an edit that sends an approval-needing tool names it, with the stored cadence, on the card too", () => {
    store(["web_search"]);
    const args = { schedule_id: "s1", tools: ["web_search", "gmail_send"] };
    const line = renderConfirmationSummary("update_schedule", args);
    const suffix = " · usará sin pedir confirmación: gmail_send (cadencia: diario 08:00)";
    expect(line.endsWith(suffix)).toBe(true);
    expect(
      renderConfirmationCard([{ toolName: "update_schedule", args, summary: line }]),
    ).toContain(suffix);
  });

  it("(b) a text-only edit names the stored tool, also with spaces around the id", () => {
    store(["web_search", "gmail_send"]);
    const suffix = " · usará sin pedir confirmación: gmail_send (cadencia: diario 08:00)";
    expect(summary({ description: "x".repeat(900) }).endsWith(suffix)).toBe(true);
    expect(summary({ schedule_id: " s1 ", description: "Otro" }).endsWith(suffix)).toBe(true);
  });

  it("(c) an edit that sends a cron shows the new cadence", () => {
    store(["gmail_send"]);
    const line = summary({ cron: "30 9 * * 1-5" });
    expect(line.endsWith(": gmail_send (cadencia: L-V 09:30)")).toBe(true);
    expect(line).not.toContain("08:00");
  });

  it("(d) no approval-needing tool after the edit → no suffix", () => {
    store(["web_search", "gmail_send"]);
    expect(summary({ tools: ["web_search"] })).toBe(
      'update_schedule(schedule_id: s1, {"tools":["web_search"]})',
    );
  });

  it("(e) unknown id → the plain line, no throw", () => {
    expect(summary({ tools: ["gmail_send"], cron: "0 9 * * *" })).toBe(
      'update_schedule(schedule_id: s1, {"cron":"0 9 * * *","tools":["gmail_send"]})',
    );
  });

  it("(e) an unreadable tools column or a missing table → the plain line, no throw", () => {
    store(["gmail_send"]);
    getDatabase().prepare("UPDATE scheduled_tasks SET tools = 'not json'").run();
    expect(summary({ name: "Otro" })).toBe('update_schedule(schedule_id: s1, {"name":"Otro"})');
    getDatabase().exec("DROP TABLE scheduled_tasks");
    expect(summary({ name: "Otro" })).toBe('update_schedule(schedule_id: s1, {"name":"Otro"})');
  });

  it("(g) a text-only edit of a stored email schedule names the mail tool its tools list lacks", () => {
    store(["web_search"], "email");
    expect(summary({ description: "Otro" })).toBe(
      'update_schedule(schedule_id: s1, {"description":"Otro"}) · usará sin pedir confirmación: gmail_send (cadencia: diario 08:00)',
    );
  });

  it("(h) an edit that switches delivery to email names the mail tool", () => {
    store(["web_search"]);
    expect(summary({ delivery: "email" })).toBe(
      'update_schedule(schedule_id: s1, {"delivery":"email"}) · usará sin pedir confirmación: gmail_send (cadencia: diario 08:00)',
    );
  });

  it("(i) an edit that switches delivery from email to telegram does not name it", () => {
    store(["web_search"], "email");
    expect(summary({ delivery: "telegram" })).toBe(
      'update_schedule(schedule_id: s1, {"delivery":"telegram"})',
    );
  });

  it("(j) with two schedules stored, the edit reads its own row, and an unknown id reads none", () => {
    store(["web_search"]);
    store(["gmail_send"], "telegram", "s2", "30 9 * * 1-5");
    expect(summary({ description: "Otro" })).toBe(
      'update_schedule(schedule_id: s1, {"description":"Otro"})',
    );
    expect(summary({ schedule_id: "s2", description: "Otro" })).toBe(
      'update_schedule(schedule_id: s2, {"description":"Otro"}) · usará sin pedir confirmación: gmail_send (cadencia: L-V 09:30)',
    );
    expect(summary({ schedule_id: "s3", tools: ["gmail_send"] })).toBe(
      'update_schedule(schedule_id: s3, {"tools":["gmail_send"]})',
    );
  });

  it("(k) an edit that sends an empty tools list drops the stored tools", () => {
    store(["web_search", "gmail_send"]);
    expect(summary({ tools: [] })).toBe('update_schedule(schedule_id: s1, {"tools":[]})');
  });

  it("(f) schedule_task's line is unchanged", () => {
    expect(
      renderConfirmationSummary("schedule_task", {
        name: "Reporte",
        description: "Resume",
        cron: "0 8 * * *",
        tools: ["web_search", "gmail_send"],
        delivery: "telegram",
      }),
    ).toBe(
      'schedule_task(name: Reporte, cron: 0 8 * * *, tools: ["web_search","gmail_send"], delivery: telegram, {"description":"Resume"}) · usará sin pedir confirmación: gmail_send (cadencia: diario 08:00)',
    );
  });
});
