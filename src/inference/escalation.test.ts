import { describe, it, expect } from "vitest";
import {
  createEscalationState,
  escalate,
  detectPhantomActions,
} from "./escalation.js";
import { WRITE_TOOLS } from "../runners/hallucination-guard.js";

describe("Escalation ladder", () => {
  it("starts at level 1 (RETRY_DIFFERENT)", () => {
    const state = createEscalationState();
    const action = escalate(state);
    expect(action.level).toBe(1);
    expect(action.action).toBe("RETRY_DIFFERENT");
  });

  it("progresses to level 2 (ESCALATE_MODEL) on second trigger", () => {
    const state = createEscalationState();
    escalate(state); // trigger 1 → level 1
    const action = escalate(state); // trigger 2 → level 2
    expect(action.level).toBe(2);
    expect(action.action).toBe("ESCALATE_MODEL");
  });

  it("progresses to level 3 (FORCE_WRAPUP) on third trigger", () => {
    const state = createEscalationState();
    escalate(state);
    escalate(state);
    const action = escalate(state);
    expect(action.level).toBe(3);
    expect(action.action).toBe("FORCE_WRAPUP");
  });

  it("progresses to level 4 (ABORT) on fourth trigger", () => {
    const state = createEscalationState();
    escalate(state);
    escalate(state);
    escalate(state);
    const action = escalate(state);
    expect(action.level).toBe(4);
    expect(action.action).toBe("ABORT");
  });

  it("stays at level 4 on subsequent triggers", () => {
    const state = createEscalationState();
    for (let i = 0; i < 6; i++) escalate(state);
    expect(state.currentLevel).toBe(4);
    expect(state.triggerCount).toBe(6);
  });

  it("includes a message at every level", () => {
    const state = createEscalationState();
    for (let i = 0; i < 4; i++) {
      const action = escalate(state);
      expect(action.message.length).toBeGreaterThan(10);
    }
  });
});

describe("Phantom action detection", () => {
  it("detects Spanish 'envié' + 'email' without gmail_send", () => {
    const phantoms = detectPhantomActions(
      "Listo Fede, envié el correo con el reporte adjunto.",
      ["web_search"],
    );
    expect(phantoms.length).toBeGreaterThan(0);
    expect(phantoms[0].verb).toBe("envié");
    expect(phantoms[0].channel).toBe("correo");
  });

  it("detects English 'sent' + 'email' without gmail_send", () => {
    const phantoms = detectPhantomActions(
      "I sent the email with the report attached.",
      ["web_read"],
    );
    expect(phantoms.length).toBeGreaterThan(0);
  });

  it("does NOT fire when gmail_send was actually called", () => {
    const phantoms = detectPhantomActions("Envié el correo con el reporte.", [
      "gmail_send",
    ]);
    expect(phantoms).toHaveLength(0);
  });

  it("does NOT fire when no action verb present", () => {
    const phantoms = detectPhantomActions(
      "Aquí está el resumen del análisis que pediste.",
      ["web_search"],
    );
    expect(phantoms).toHaveLength(0);
  });

  it("does NOT fire on empty or very short text", () => {
    expect(detectPhantomActions("", ["web_search"])).toHaveLength(0);
    expect(detectPhantomActions("ok", ["web_search"])).toHaveLength(0);
  });

  it("detects 'publiqué' + 'wordpress' without wp_publish", () => {
    const phantoms = detectPhantomActions(
      "Ya publiqué el artículo en WordPress.",
      ["web_read"],
    );
    expect(phantoms.length).toBeGreaterThan(0);
    expect(phantoms[0].channel).toBe("wordpress");
  });

  it("does NOT fire when wp_publish was called", () => {
    const phantoms = detectPhantomActions(
      "Ya publiqué el artículo en WordPress.",
      ["wp_publish"],
    );
    expect(phantoms).toHaveLength(0);
  });

  it("detects 'updated' + 'calendar' without calendar_update", () => {
    const phantoms = detectPhantomActions(
      "I updated the calendar event for tomorrow.",
      ["web_search"],
    );
    expect(phantoms.length).toBeGreaterThan(0);
  });
});

describe("Phantom action detection: tools that count as the action", () => {
  const CLAIM = "I updated the team calendar with the new milestones.";
  const CHANNEL_WRITERS = [
    "wp_raw_api",
    "wp_plugins",
    "wp_settings",
    "gdrive_delete",
    "gdrive_move",
    "gdrive_upload",
    "gdocs_replace",
    "google_workspace_cli",
    "update_schedule",
    "delete_schedule",
  ];

  it.each(CHANNEL_WRITERS)("does NOT fire when %s was called", (tool) => {
    expect(detectPhantomActions(CLAIM, [tool])).toEqual([]);
  });

  it.each([
    "web_read",
    "web_search",
    "calendar_list",
    "gdrive_list",
    "gdrive_download",
  ])("fires on the same claim when only %s was called", (tool) => {
    expect(detectPhantomActions(CLAIM, [tool])).toEqual([
      { verb: "updated", channel: "calendar" },
    ]);
  });

  it("covers every channel or schedule tool in WRITE_TOOLS except the read-only download", () => {
    const readOnlyException = "gdrive_download";
    // Can write to the channels, under names that no prefix below matches.
    const namedExtras = ["google_workspace_cli", "shell_exec"];
    const prefixes = [
      "gmail_",
      "wp_",
      "gdrive_",
      "gsheets_",
      "gdocs_",
      "gslides_",
      "calendar_",
      "gtasks_",
    ];
    const expected = [...WRITE_TOOLS].filter(
      (name) =>
        name !== readOnlyException &&
        (namedExtras.includes(name) ||
          prefixes.some((p) => name.startsWith(p)) ||
          name.includes("schedule")),
    );

    // An empty or narrowed filter would make the check below prove nothing.
    expect(expected).not.toHaveLength(0);
    expect(expected).toEqual(expect.arrayContaining(CHANNEL_WRITERS));
    expect(expected).toEqual(expect.arrayContaining(namedExtras));

    const missing = expected.filter(
      (name) => detectPhantomActions(CLAIM, [name]).length > 0,
    );
    expect(missing).toEqual([]);

    expect(detectPhantomActions(CLAIM, [readOnlyException])).not.toHaveLength(
      0,
    );
  });
});
