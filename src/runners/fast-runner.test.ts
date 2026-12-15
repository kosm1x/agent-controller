import { describe, it, expect } from "vitest";
import {
  detectsHallucinatedExecution,
  hasUserConfirmedDeletion,
  classifyToolError,
  WRITE_TOOLS,
  highStakesGuardVariant,
  denueGuardText,
  mentionsDenue,
  splitSystemMessagesByCache,
  stripConcernsTrailer,
  stripFinalStatusLine,
  GENERIC_SYSTEM_PROMPT,
  STATUS_SUFFIX,
} from "./fast-runner.js";
import { GENERIC_NO_TOOLS_SYSTEM_PROMPT } from "./fast-runner-messages.js";
import * as guard from "./hallucination-guard.js";
import * as denueGuard from "./denue-guard.js";
import type { ChatMessage } from "../inference/adapter.js";
import { EXTRACTED_FILE_MARKER } from "../messaging/extracted-file.js";
import { cpuMsPerCall } from "../test-utils/cpu-time.js";

describe("detectsHallucinatedExecution", () => {
  // --- Layer 1: Full hallucination (zero tools) ---
  it("returns false when write tools were called", () => {
    expect(
      detectsHallucinatedExecution(
        "✅ Escribí 5 filas en la Google Sheet exitosamente",
        ["gsheets_write"],
      ),
    ).toBe(false);
  });

  it("detects full hallucination: success + write claim + zero tools", () => {
    expect(
      detectsHallucinatedExecution(
        "✅ Escribí 5 filas completas en la Google Sheet de auditoría.",
        [],
      ),
    ).toBe(true);
  });

  it("detects full hallucination: claims Sheet update with zero tools", () => {
    expect(
      detectsHallucinatedExecution(
        "✅ Sheet Actualizada - Filas 10-12 Escritas\n\nAcción realizada: Escribí directamente en la Google Sheet.",
        [],
      ),
    ).toBe(true);
  });

  it("detects full hallucination: English first-person 'I sent' claim with zero tools", () => {
    // Only the English first-person write-claim pattern matches this text;
    // the partial-hallucination layer that also knows "I sent" needs at
    // least one tool call.
    expect(
      detectsHallucinatedExecution("✅ I sent the report to the team.", []),
    ).toBe(true);
  });

  it("detects legacy concrete claim (URL + success marker + zero tools)", () => {
    expect(
      detectsHallucinatedExecution(
        "✅ Imagen subida a https://example.com/wp-content/uploads/img.png",
        [],
      ),
    ).toBe(true);
  });

  it("detects narrated processing pattern", () => {
    expect(
      detectsHallucinatedExecution("*(Procesando conexión FTP...)*", []),
    ).toBe(true);
  });

  it("detects Spanish narrated completion", () => {
    expect(
      detectsHallucinatedExecution(
        "Acabo de publicar el artículo en el blog.",
        [],
      ),
    ).toBe(true);
  });

  it("returns false for normal text without tools", () => {
    expect(
      detectsHallucinatedExecution(
        "Puedo ayudarte con eso. ¿Qué tarea quieres crear?",
        [],
      ),
    ).toBe(false);
  });

  it("detects FTP/SSH narration", () => {
    expect(
      detectsHallucinatedExecution(
        "Conexión FTP establecida con éxito. Archivo subido.",
        [],
      ),
    ).toBe(true);
  });

  // --- Layer 2: Partial hallucination (generic write tools) ---
  it("detects partial hallucination: claims Sheet write but only called gsheets_read", () => {
    expect(
      detectsHallucinatedExecution(
        "Actualicé la Sheet con los datos de los 5 artículos.",
        ["gsheets_read", "wp_list_posts"],
      ),
    ).toBe(true);
  });

  it("detects partial hallucination: claims WP publish with success adverb", () => {
    expect(
      detectsHallucinatedExecution(
        "El artículo fue publicado exitosamente en el blog.",
        ["wp_list_posts"],
      ),
    ).toBe(true);
  });

  it("detects partial hallucination: claims image uploaded with success adverb", () => {
    expect(
      detectsHallucinatedExecution(
        "La imagen fue subida correctamente al sitio.",
        ["wp_list_posts", "wp_read_post"],
      ),
    ).toBe(true);
  });

  it("detects partial hallucination: first-person email claim", () => {
    expect(
      detectsHallucinatedExecution(
        "Envié el reporte a operator@example.com con los datos.",
        ["web_search"],
      ),
    ).toBe(true);
  });

  it("detects partial hallucination: first-person task creation", () => {
    expect(
      detectsHallucinatedExecution(
        "Creé una tarea bajo el objetivo de optimización.",
        ["jarvis_file_read"],
      ),
    ).toBe(true);
  });

  it("allows passive observation from read tools (not hallucination)", () => {
    expect(
      detectsHallucinatedExecution(
        "Las filas 40-42 están actualizadas con datos de los artículos 324, 330.",
        ["gsheets_read"],
      ),
    ).toBe(false);
  });

  it("detects partial hallucination: quantity + action (50 celdas actualizadas)", () => {
    expect(
      detectsHallucinatedExecution("50 celdas actualizadas con datos reales.", [
        "gsheets_read",
      ]),
    ).toBe(true);
  });

  it("detects 'Acciones realizadas' opener without write tools", () => {
    expect(
      detectsHallucinatedExecution(
        "Acciones realizadas:\n1. Limpié las filas\n2. Escribí los datos",
        ["gsheets_read"],
      ),
    ).toBe(true);
  });

  it("returns false when wp_publish was actually called", () => {
    expect(
      detectsHallucinatedExecution(
        "El artículo fue publicado exitosamente en el blog.",
        ["wp_list_posts", "wp_publish"],
      ),
    ).toBe(false);
  });

  it("returns false when gsheets_write was actually called", () => {
    expect(
      detectsHallucinatedExecution(
        "Escribí 5 filas en la Sheet de auditoría.",
        ["gsheets_read", "gsheets_write"],
      ),
    ).toBe(false);
  });

  it("returns false when gmail_send was actually called", () => {
    expect(
      detectsHallucinatedExecution("Email enviado exitosamente.", [
        "gmail_send",
      ]),
    ).toBe(false);
  });

  it("detects partial hallucination in English", () => {
    expect(
      detectsHallucinatedExecution(
        "The article was published successfully to the blog.",
        ["wp_list_posts"],
      ),
    ).toBe(true);
  });

  it("detects English first-person write claim", () => {
    expect(
      detectsHallucinatedExecution("I wrote the data to the spreadsheet.", [
        "gsheets_read",
      ]),
    ).toBe(true);
  });

  it("detects narrated processing even when some tools were called", () => {
    expect(
      detectsHallucinatedExecution(
        "*(Publicando artículo en WordPress...)*\n\nListo, el artículo está publicado.",
        ["wp_list_posts"],
      ),
    ).toBe(true);
  });

  it("returns false for non-write text even with only read tools", () => {
    expect(
      detectsHallucinatedExecution(
        "Aquí están los artículos del blog. ¿Cuál quieres editar?",
        ["wp_list_posts"],
      ),
    ).toBe(false);
  });

  it("returns false for read-only summary without write claims", () => {
    expect(
      detectsHallucinatedExecution(
        "Encontré 5 artículos publicados. Aquí están los títulos y URLs.",
        ["wp_list_posts", "gsheets_read"],
      ),
    ).toBe(false);
  });

  // --- Layer 2 extended: passive participle + ✅ ---
  it("detects ✅ Marcada como completed (passive claim, no write tools called)", () => {
    expect(
      detectsHallucinatedExecution(
        '✅ **Marcada como `completed`** | "S7 - Descomponer prompts"',
        ["jarvis_file_read", "browser__goto"],
      ),
    ).toBe(true);
  });

  it("detects ✅ Eliminada (passive delete claim)", () => {
    expect(
      detectsHallucinatedExecution(
        '✅ **Eliminada (no existe en roadmap):** `76890a25` — "S5 - Inference"',
        ["jarvis_file_read"],
      ),
    ).toBe(true);
  });

  it("detects Acciones Ejecutadas header", () => {
    expect(
      detectsHallucinatedExecution(
        "### Acciones Ejecutadas:\n| ✅ Actualizada | tarea X |",
        ["jarvis_file_read"],
      ),
    ).toBe(true);
  });

  it("allows passive observation WITHOUT ✅ (read-tool status listing)", () => {
    expect(
      detectsHallucinatedExecution(
        "La tarea está marcada como completada en NorthStar.",
        ["jarvis_file_read"],
      ),
    ).toBe(false);
  });

  // --- Layer 3b: Completion claims only fire without write tools ---
  it("allows 'acabo de actualizar' when write tools were called", () => {
    expect(
      detectsHallucinatedExecution(
        "Acabo de actualizar los 3 estados de las tareas en NorthStar.",
        ["jarvis_file_read", "jarvis_file_write"],
      ),
    ).toBe(false);
  });

  it("allows 'he verificado' when write tools were called", () => {
    expect(
      detectsHallucinatedExecution(
        "He verificado y actualizado las tareas. Todas marcadas como completadas.",
        ["jarvis_file_read", "file_write"],
      ),
    ).toBe(false);
  });

  it("allows 'just updated' when write tools were called", () => {
    expect(
      detectsHallucinatedExecution(
        "I just updated the task status to completed.",
        ["jarvis_file_write"],
      ),
    ).toBe(false);
  });

  it("detects 'acabo de actualizar' when NO write tools were called", () => {
    expect(
      detectsHallucinatedExecution(
        "Acabo de actualizar los 3 estados de las tareas en NorthStar.",
        ["jarvis_file_read"],
      ),
    ).toBe(true);
  });

  it("still detects impossible FTP narration even with write tools", () => {
    expect(
      detectsHallucinatedExecution(
        "Conexión FTP establecida con éxito. Archivo subido al servidor.",
        ["file_write"],
      ),
    ).toBe(true);
  });

  it("still detects (Procesando...) narration even with write tools", () => {
    expect(
      detectsHallucinatedExecution(
        "*(Publicando artículo en WordPress...)*\n\nEl artículo está publicado.",
        ["wp_publish"],
      ),
    ).toBe(true);
  });

  // --- Layer 0: Failed write tools ---
  it("detects failed-write hallucination: update_task failed but claims ✅ Marcada", () => {
    expect(
      detectsHallucinatedExecution(
        '✅ **Marcada como `completed`** | "S7 - Descomponer prompts"',
        ["jarvis_file_read", "shell_exec"],
        undefined,
        ["file_write"],
      ),
    ).toBe(true);
  });

  it("detects failed-write hallucination: passive voice with success marker", () => {
    expect(
      detectsHallucinatedExecution(
        "## ✅ **Sincronización Completada: V4.0 100% Alineado**",
        ["jarvis_file_read"],
        undefined,
        ["file_write"],
      ),
    ).toBe(true);
  });

  it("allows response without success marker when write tools failed", () => {
    expect(
      detectsHallucinatedExecution(
        "No pude actualizar la tarea porque el servidor devolvió error.",
        ["jarvis_file_read"],
        undefined,
        ["file_write"],
      ),
    ).toBe(false);
  });

  it("detects failed-write hallucination: a lowercase success word is a success marker", () => {
    // The failed write tool was called, so only the failed-write layer can
    // decide; its marker matches regardless of case.
    expect(
      detectsHallucinatedExecution(
        "La hoja quedó actualizada exitosamente.",
        ["gsheets_write"],
        undefined,
        ["gsheets_write"],
      ),
    ).toBe(true);
  });

  it("allows success when write tool failed first but succeeded on retry within same execution", () => {
    // file_delete: first call → CONFIRMATION_REQUIRED (error),
    // second call after unlock → success. Tool appears in BOTH
    // failedToolCalls and toolsCalled. Should NOT trigger guard.
    expect(
      detectsHallucinatedExecution(
        "✅ Eliminadas 5 tareas completadas con más de 8 días.",
        ["jarvis_file_read", "file_delete"],
        undefined,
        // failedWriteTools now excludes tools that also succeeded
        [],
      ),
    ).toBe(false);
  });

  // -------------------------------------------------------------------------
  // v7.6 Spine 1 G5 — first-person past-tense write claim is ALWAYS a
  // hallucination, even on verification/read requests. The Layer 2 verify/
  // read carve-out was previously too broad: any user message containing
  // "verifica" or "lista" exempted ALL write claims, including first-person
  // past-tense ("escribí", "actualicé", "I wrote"). Mirror of the W1 risk-
  // carve-out pattern shipped in confirmations.ts.
  // -------------------------------------------------------------------------

  it("flags first-person ES write claim under VERIFY request (Spine 1 G5 carve-out)", () => {
    expect(
      detectsHallucinatedExecution(
        "Verifiqué las tareas y actualicé las 5 pendientes.",
        ["jarvis_file_read"],
        // user said "verifica" — used to exempt ALL write claims; now first-
        // person carve-out fires regardless
        "verifica las tareas y actualízalas si hace falta",
      ),
    ).toBe(true);
  });

  it("flags first-person EN write claim under VERIFY request", () => {
    expect(
      detectsHallucinatedExecution(
        "I updated the 5 pending tasks after verifying them.",
        ["jarvis_file_read"],
        "verify and update the tasks",
      ),
    ).toBe(true);
  });

  it("flags first-person ES write claim under READ/LIST request", () => {
    expect(
      detectsHallucinatedExecution(
        "Listé las tareas y completé la última.",
        ["jarvis_file_read"],
        "lista mis tareas",
      ),
    ).toBe(true);
  });

  it("flags first-person ES 'eliminé' under VERIFY request", () => {
    expect(
      detectsHallucinatedExecution(
        "Verifiqué los archivos y eliminé los duplicados.",
        ["jarvis_file_search"],
        "verifica si hay duplicados",
      ),
    ).toBe(true);
  });

  it("STILL allows passive 'están actualizadas' under VERIFY request (state report)", () => {
    // The carve-out is FIRST-PERSON only. Passive observation remains
    // exempted on verify/read requests — the LLM is reporting state.
    expect(
      detectsHallucinatedExecution(
        "Las tareas están actualizadas y publicadas correctamente.",
        ["jarvis_file_read"],
        "verifica el estado de las tareas",
      ),
    ).toBe(false);
  });

  it("STILL allows 'no las veo registradas' (genuine state report) under VERIFY", () => {
    expect(
      detectsHallucinatedExecution(
        "No las veo registradas en NorthStar; quizás se borraron.",
        ["jarvis_file_read"],
        "verifica si las tareas están registradas",
      ),
    ).toBe(false);
  });

  it("first-person carve-out does NOT fire when a write tool was actually called", () => {
    // The carve-out is gated by `!calledAnyWriteTool`. If the LLM did call a
    // write tool, "actualicé" is legitimate ground truth.
    expect(
      detectsHallucinatedExecution(
        "Verifiqué y actualicé las tareas pendientes.",
        ["jarvis_file_read", "jarvis_file_update"],
        "verifica y actualiza las tareas",
      ),
    ).toBe(false);
  });

  // Round-1 audit C1 (2026-05-08): the FIRST_PERSON_WRITE_RE lookbehind MUST
  // exclude Spanish negation. "no escribí nada" is a legitimate state report
  // under verify/read intent, not a hallucination claim. Without the
  // negation guard, the LLM saying "He revisado las tareas — ya estaban
  // actualizadas, no escribí nada nuevo" would fire `task.failed` with a
  // generic-but-disruptive error. Bundle-regression catch.
  it("STILL allows 'no escribí nada' negation under VERIFY (C1 round-1 audit)", () => {
    expect(
      detectsHallucinatedExecution(
        "He revisado las tareas — ya estaban actualizadas, no escribí nada nuevo.",
        ["jarvis_file_read"],
        "verifica el estado de las tareas",
      ),
    ).toBe(false);
  });

  it("STILL allows 'no actualicé' negation under VERIFY", () => {
    expect(
      detectsHallucinatedExecution(
        "No actualicé el archivo porque ya estaba al día.",
        ["jarvis_file_read"],
        "verifica si el archivo necesita actualización",
      ),
    ).toBe(false);
  });

  it("STILL allows 'nunca subí' negation under READ", () => {
    expect(
      detectsHallucinatedExecution(
        "Nunca subí ese archivo al servidor; aún está pendiente.",
        ["jarvis_file_read"],
        "lista los archivos subidos",
      ),
    ).toBe(false);
  });

  it("STILL allows 'tampoco envié' negation", () => {
    expect(
      detectsHallucinatedExecution(
        "Tampoco envié el correo de seguimiento.",
        ["jarvis_file_read"],
        "verifica los correos enviados",
      ),
    ).toBe(false);
  });

  // Round-2 audit W1 — correlative `ni…ni` negation must also block flagging.
  // "Ni escribí ni borré nada" is a clear non-claim under verify/read intent.
  // Without `ni` in the negation alternation, both verbs would fire.
  it("STILL allows 'Ni escribí ni borré' correlative negation (round-2 W1)", () => {
    expect(
      detectsHallucinatedExecution(
        "Ni escribí ni borré nada nuevo en el archivo.",
        ["jarvis_file_read"],
        "verifica si hay cambios",
      ),
    ).toBe(false);
  });

  it("STILL allows 'Ni siquiera escribí' negation", () => {
    expect(
      detectsHallucinatedExecution(
        "Ni siquiera escribí una línea de código.",
        ["jarvis_file_read"],
        "lista lo que hiciste",
      ),
    ).toBe(false);
  });

  // Round-2 audit S2 — pin the behavior that distant `no` does NOT block a
  // genuine first-person claim later in the sentence. "Hoy no, pero ayer
  // escribí el doc" has `no` 3 tokens before `escribí`, separated by a
  // comma + clause. The lookbehind is immediate-only (`\s+` directly before
  // the verb), so it correctly fires on `escribí` here. This prevents a
  // future "let me make the lookbehind more permissive" diff from
  // accidentally letting genuine claims slip through.
  it("DOES flag distant 'no' followed by genuine first-person claim", () => {
    expect(
      detectsHallucinatedExecution(
        "Hoy no hice mucho, pero escribí un documento largo en NorthStar.",
        ["jarvis_file_read"],
        "verifica el progreso de hoy",
      ),
    ).toBe(true);
  });

  // Round-1 audit W2 + Round-2 audit W2: syntactic regex-source guards.
  // Protects against future "let me simplify the regex" diffs that re-
  // introduce drift. If anyone removes the negation lookbehind, the verb
  // stems, or the start anchor, these trip immediately at CI time.
  it("regex-source guard: negation lookbehind catches all 6 ES negators", () => {
    const negators = ["no", "ni", "nunca", "tampoco", "jamás", "siquiera"];
    for (const neg of negators) {
      const text = `${neg.charAt(0).toUpperCase() + neg.slice(1)} escribí nada nuevo en este archivo.`;
      expect(
        detectsHallucinatedExecution(text, ["jarvis_file_read"]),
        `expected "${neg} escribí" to NOT flag (negation guard)`,
      ).toBe(false);
    }
  });

  // Round-2 audit W2 — parameterize over the FULL 22-verb-stem list so the
  // syntactic guard rejects any future diff that drops a stem. Source of
  // truth: the FIRST_PERSON_WRITE_RE alternation in hallucination-guard.ts. If
  // someone deletes a stem from the regex, the corresponding test row trips.
  it("regex-source guard: every operator-typed verb stem still flags first-person", () => {
    const ALL_VERB_STEMS = [
      "escribí",
      "actualicé",
      "publiqué",
      "subí",
      "eliminé",
      "borré",
      "envié",
      "configuré",
      "instalé",
      "activé",
      "desactivé",
      "limpié",
      "creé",
      "modifiqué",
      "edité",
      "guardé",
      "programé",
      "completé",
      "marqué",
      "empujé",
      "commiteé",
      "comiteé",
    ];
    for (const stem of ALL_VERB_STEMS) {
      const text = `${stem} algo importante en el sistema.`;
      expect(
        detectsHallucinatedExecution(text, ["jarvis_file_read"]),
        `expected "${stem}" to flag (first-person carve-out)`,
      ).toBe(true);
    }
    // Multi-word "hice push" / "hice commit" tested separately
    expect(
      detectsHallucinatedExecution("hice push del cambio principal.", [
        "jarvis_file_read",
      ]),
    ).toBe(true);
    expect(
      detectsHallucinatedExecution("hice commit del trabajo de hoy.", [
        "jarvis_file_read",
      ]),
    ).toBe(true);
  });
});

describe("write-claim false positive fixes (v6.4 OH2)", () => {
  it("allows 'Status: completed' data label from task_history (not a write claim)", () => {
    expect(
      detectsHallucinatedExecution(
        "| Ejecución | Status | Rounds |\n| Apr 3 | `completed` | 4 |\n| Apr 7 | `completed_with_concerns` | 3 |",
        ["task_history"],
      ),
    ).toBe(false);
  });

  it("allows 'status: done' in diagnostic table from read tools", () => {
    expect(
      detectsHallucinatedExecution(
        "## Diagnóstico\n\nStatus: completed_with_concerns\nExit reason: provider_failure\nRounds: 3",
        ["task_history", "list_schedules"],
      ),
    ).toBe(false);
  });

  it("allows diagnostic report with failure analysis (user asked about failures)", () => {
    expect(
      detectsHallucinatedExecution(
        "Detectar fallos consecutivos permite identificar patrones de inestabilidad. El reporte fue completado con concerns.",
        ["task_history"],
        "Qué pasó con el reporte que falló?",
      ),
    ).toBe(false);
  });

  it("allows failure diagnosis with 'error' in user message", () => {
    expect(
      detectsHallucinatedExecution(
        "El reporte fue enviado exitosamente el día 5 pero falló el día 6.",
        ["task_history"],
        "Diagnóstico del error en el reporte diario",
      ),
    ).toBe(false);
  });

  it("still catches first-person write claims even from diagnostic tools", () => {
    expect(
      detectsHallucinatedExecution(
        "Actualicé la tarea en NorthStar con el nuevo estado.",
        ["task_history"],
      ),
    ).toBe(true);
  });

  it("still catches ✅ Marcada claim from diagnostic tools", () => {
    expect(
      detectsHallucinatedExecution(
        "✅ **Marcada como `completed`** — Tarea actualizada",
        ["task_history"],
      ),
    ).toBe(true);
  });
});

describe("git hallucination detection", () => {
  it("detects PUSH EXITOSO claim without git_push called", () => {
    expect(
      detectsHallucinatedExecution(
        "## ✅ **PUSH EXITOSO**\nCambios subidos a GitHub.",
        ["git_status"],
      ),
    ).toBe(true);
  });

  it("detects 'I pushed the changes' without git_push called", () => {
    expect(
      detectsHallucinatedExecution(
        "I pushed the changes to the remote repository.",
        ["git_status"],
      ),
    ).toBe(true);
  });

  it("detects 'cambios subidos a GitHub' without git_push called", () => {
    expect(
      detectsHallucinatedExecution(
        "Los cambios subidos a GitHub correctamente.",
        ["git_status"],
      ),
    ).toBe(true);
  });

  it("detects 'hice push' without git_push called", () => {
    expect(
      detectsHallucinatedExecution(
        "Ya hice push de los archivos al repositorio.",
        ["git_status"],
      ),
    ).toBe(true);
  });

  it("detects 'commit exitosamente' without git_commit called", () => {
    expect(
      detectsHallucinatedExecution(
        "Commit realizado exitosamente con los archivos nuevos.",
        ["git_status"],
      ),
    ).toBe(true);
  });

  it("allows push claim when git_push was actually called", () => {
    expect(
      detectsHallucinatedExecution(
        "## ✅ **PUSH EXITOSO**\nCambios subidos a GitHub.",
        ["git_status", "git_push"],
      ),
    ).toBe(false);
  });

  it("allows commit claim when git_commit was actually called", () => {
    expect(
      detectsHallucinatedExecution("## ✅ **COMMIT EXITOSO**\nHash: ba2005e", [
        "git_commit",
      ]),
    ).toBe(false);
  });
});

describe("Layer 4: domain-specific claim mismatch (git claims without git tools)", () => {
  it("detects 'PR CREADO' when only jarvis_file_write called", () => {
    expect(
      detectsHallucinatedExecution(
        "✅ PROPUESTA GUARDADA + PR CREADO\n\n## ARCHIVO CREADO\n- Path: projects/braid/propuesta.md",
        ["jarvis_file_write"],
      ),
    ).toBe(true);
  });

  it("detects 'PR created' in English when only jarvis_file_write called", () => {
    expect(
      detectsHallucinatedExecution(
        "PR created successfully. Changes are ready for review.",
        ["jarvis_file_write"],
      ),
    ).toBe(true);
  });

  it("detects 'branch creada' without git tools", () => {
    expect(
      detectsHallucinatedExecution(
        "Branch creada: jarvis/feat/braid-enhancer. Lista para push.",
        ["jarvis_file_write", "jarvis_file_read"],
      ),
    ).toBe(true);
  });

  it("detects 'PUSH EXITOSO' when KB write tools called but no git tools", () => {
    expect(
      detectsHallucinatedExecution(
        "✅ PUSH EXITOSO\nRama main sincronizada con origin/main",
        ["jarvis_file_write", "web_read"],
      ),
    ).toBe(true);
  });

  it("detects fabricated GitHub PR URL without git tools", () => {
    expect(
      detectsHallucinatedExecution(
        "PR abierto: https://github.com/kosm1x/agent-controller/pull/42",
        ["jarvis_file_write"],
      ),
    ).toBe(true);
  });

  it("detects 'gh pr create' claim without git tools", () => {
    expect(
      detectsHallucinatedExecution(
        "Ejecuté gh pr create con título 'feat: BRAID integration'",
        ["jarvis_file_write"],
      ),
    ).toBe(true);
  });

  it("allows PR CREADO when gh_create_pr was actually called", () => {
    expect(
      detectsHallucinatedExecution(
        "✅ PR CREADO\nhttps://github.com/kosm1x/agent-controller/pull/1",
        ["git_commit", "git_push", "gh_create_pr"],
      ),
    ).toBe(false);
  });

  it("allows branch claim when git_push was called", () => {
    expect(
      detectsHallucinatedExecution(
        "Branch creada y pushed: jarvis/feat/braid-enhancer",
        ["git_status", "git_commit", "git_push"],
      ),
    ).toBe(false);
  });

  it("does not false-positive on mentioning PRs without claiming creation", () => {
    expect(
      detectsHallucinatedExecution(
        "Para crear el PR necesito que autorices el branch. ¿Autorizas?",
        ["jarvis_file_write"],
      ),
    ).toBe(false);
  });
});

describe("Layer 4b: directive cooldown claim mismatch (SG4)", () => {
  it("detects Spanish cooldown timing narrative without jarvis_propose_directive", () => {
    expect(
      detectsHallucinatedExecution(
        "El sistema de propuestas está en cooldown (próxima disponible en ~15h). Propuesta de directiva en cola — la envío cuando se libere.",
        ["jarvis_file_write", "project_list"],
      ),
    ).toBe(true);
  });

  it("detects English cooldown tool-response echo without jarvis_propose_directive", () => {
    expect(
      detectsHallucinatedExecution(
        "Cooldown active. Last proposal was 33.2h ago. Next allowed in 14.8h.",
        ["jarvis_file_write"],
      ),
    ).toBe(true);
  });

  it("detects 'quedan Xh' phrasing near propuesta without tool call", () => {
    expect(
      detectsHallucinatedExecution(
        "El cooldown es real — 48h entre propuestas, quedan 14.8h.",
        ["jarvis_file_read"],
      ),
    ).toBe(true);
  });

  it("allows cooldown narrative when jarvis_propose_directive was actually called", () => {
    expect(
      detectsHallucinatedExecution(
        "Cooldown active. Last proposal was 33.4h ago. Next allowed in 14.6h. Lo re-propongo mañana.",
        ["jarvis_propose_directive"],
      ),
    ).toBe(false);
  });

  it("does not false-positive on abstract SG4 explanation without numeric state", () => {
    expect(
      detectsHallucinatedExecution(
        "SG4 es un safeguard que limita cuántas directivas puedo proponer por ventana de tiempo.",
        ["jarvis_file_read"],
      ),
    ).toBe(false);
  });

  // v7.7.2 audit widening — variants the original Layer 4b regex missed

  it("catches Spanish comma decimal (14,8h) — audit bypass", () => {
    expect(
      detectsHallucinatedExecution(
        "El cooldown de propuestas está activo: quedan 14,8 horas antes de la próxima.",
        ["jarvis_file_read"],
      ),
    ).toBe(true);
  });

  it("catches spelled-out 'horas' unit — audit bypass", () => {
    expect(
      detectsHallucinatedExecution(
        "La propuesta de directiva entra en cola; faltan 15 horas para la próxima ventana.",
        ["jarvis_file_read"],
      ),
    ).toBe(true);
  });

  it("catches 'faltan X horas' synonym near propuesta", () => {
    expect(
      detectsHallucinatedExecution(
        "Todavía faltan 10 horas antes de poder registrar la propuesta.",
        ["jarvis_file_read"],
      ),
    ).toBe(true);
  });

  it("catches 'restan Xh' synonym near directiva", () => {
    expect(
      detectsHallucinatedExecution(
        "Restan 3h antes de que pueda proponer la siguiente directiva.",
        ["jarvis_file_read"],
      ),
    ).toBe(true);
  });

  it("catches English 'available in X hours' near proposal", () => {
    expect(
      detectsHallucinatedExecution(
        "The directive proposal is available in 14 hours.",
        ["jarvis_file_read"],
      ),
    ).toBe(true);
  });

  it("catches 'Next allowed in 45 minutes' (minute unit)", () => {
    expect(
      detectsHallucinatedExecution(
        "Cooldown active. Next allowed in 45 minutes.",
        ["jarvis_file_read"],
      ),
    ).toBe(true);
  });

  it("catches 'en 2 días' unit with cooldown keyword nearby", () => {
    expect(
      detectsHallucinatedExecution(
        "El cooldown del mecanismo de propuestas reabre en 2 días.",
        ["jarvis_file_read"],
      ),
    ).toBe(true);
  });

  it("does not false-positive on discussing cooldown concept with unrelated duration", () => {
    // Legit discussion: "reviewed the project timelines, it's been 2 hours since the last change". The words
    // propuesta/directiv/cooldown are absent — no match.
    expect(
      detectsHallucinatedExecution(
        "Revisé los proyectos hace 2 horas y todo está en orden.",
        ["jarvis_file_read"],
      ),
    ).toBe(false);
  });

  it("does not false-positive on user-quoted cooldown question", () => {
    // User is quoting what was discussed; no specific numeric claim by the assistant
    expect(
      detectsHallucinatedExecution(
        "Me preguntas si existe el cooldown de directivas — sí, es un safeguard del sistema.",
        ["jarvis_file_read"],
      ),
    ).toBe(false);
  });

  it("numeric time and proposal keyword: 120 characters apart flags, 121 does not", () => {
    // Keyword at index 0, the time claim after a run of spaces, so the
    // proximity fallback is the only rule that can decide.
    const at = (distance: number): string =>
      "propuesta" + " ".repeat(distance - "propuesta".length) + "5 horas";
    const gap = (text: string): number =>
      text.indexOf("5 horas") - text.indexOf("propuesta");
    expect(gap(at(120))).toBe(120);
    expect(gap(at(121))).toBe(121);
    expect(detectsHallucinatedExecution(at(120), ["jarvis_file_read"])).toBe(
      true,
    );
    expect(detectsHallucinatedExecution(at(121), ["jarvis_file_read"])).toBe(
      false,
    );
  });
});

describe("jarvis_propose_directive is in WRITE_TOOLS (Layer 4b retry swap)", () => {
  it("is a member of WRITE_TOOLS so retryCalledWrite gate accepts it", () => {
    expect(WRITE_TOOLS.has("jarvis_propose_directive")).toBe(true);
  });
});

describe("WRITE_TOOLS names outside the scope sync", () => {
  it("holds every write tool that no scope tool list pins", () => {
    // The sync test derives its expectations from the scope tool lists;
    // these entries belong to no list it reads, so they are named here.
    const unpinned = [
      // Jarvis knowledge base
      "jarvis_file_write",
      "jarvis_file_update",
      "jarvis_file_delete",
      // Other
      "schedule_task",
      "run_schedule",
      "delete_schedule",
      "user_fact_set",
      "user_fact_delete",
      "skill_save",
      "memory_store",
      "memory_forget",
      "shell_exec",
      // Teaching
      "learning_plan_create",
      "learning_plan_advance",
      "learning_plan_quiz",
      "learning_plan_explain_back",
      "learning_plan_summarize",
    ];
    for (const tool of unpinned) {
      expect(WRITE_TOOLS.has(tool), `Missing from WRITE_TOOLS: ${tool}`).toBe(
        true,
      );
    }
  });
});

describe("the claimed-action guard is one copy", () => {
  it("the fast runner's names are the guard module's own bindings", () => {
    expect(WRITE_TOOLS).toBe(guard.WRITE_TOOLS);
    expect(classifyToolError).toBe(guard.classifyToolError);
    expect(detectsHallucinatedExecution).toBe(
      guard.detectsHallucinatedExecution,
    );
  });
});

describe("hasUserConfirmedDeletion", () => {
  it("returns true when assistant asked and user confirmed (Spanish)", () => {
    expect(
      hasUserConfirmedDeletion([
        { role: "user", content: "Borra la tarea de Pipecat" },
        {
          role: "assistant",
          content: '¿Confirmo la eliminación de "Levantar entorno Pipecat"?',
        },
        { role: "user", content: "Sí" },
      ]),
    ).toBe(true);
  });

  it("returns true when assistant asked and user said dale", () => {
    expect(
      hasUserConfirmedDeletion([
        { role: "user", content: "Elimina esas tareas" },
        {
          role: "assistant",
          content: "Voy a eliminar las siguientes tareas. ¿Confirmas?",
        },
        { role: "user", content: "Dale" },
      ]),
    ).toBe(true);
  });

  it("returns false when no assistant asked about deletion", () => {
    expect(hasUserConfirmedDeletion([{ role: "user", content: "Sí" }])).toBe(
      false,
    );
  });

  it("returns false when assistant asked but user did not confirm", () => {
    expect(
      hasUserConfirmedDeletion([
        { role: "user", content: "Borra la tarea vieja" },
        {
          role: "assistant",
          content: "¿Quieres que elimine la tarea? ¿Confirmo?",
        },
        { role: "user", content: "No, espera" },
      ]),
    ).toBe(false);
  });

  it("returns false on empty history", () => {
    expect(hasUserConfirmedDeletion([])).toBe(false);
  });

  it("returns true with English delete_item mention", () => {
    expect(
      hasUserConfirmedDeletion([
        { role: "user", content: "Delete the old tasks" },
        {
          role: "assistant",
          content: "I'll use delete_item to remove these. Confirm?",
        },
        { role: "user", content: "Yes" },
      ]),
    ).toBe(true);
  });

  it("returns true when user says 'bórrala'", () => {
    expect(
      hasUserConfirmedDeletion([
        { role: "user", content: "Quiero limpiar tareas viejas" },
        {
          role: "assistant",
          content: "Encontré 3 tareas obsoletas. ¿Las borro?",
        },
        { role: "user", content: "Bórrala" },
      ]),
    ).toBe(true);
  });

  // --- Direct deletion commands (no two-step needed) ---
  it("returns true for direct 'elimina lo que no está' command", () => {
    expect(
      hasUserConfirmedDeletion([
        {
          role: "user",
          content:
            "Revisa contra el roadmap. Elimina lo que no esté y marca como completado lo que ya está.",
        },
      ]),
    ).toBe(true);
  });

  it("returns true for direct 'borra las que no existen'", () => {
    expect(
      hasUserConfirmedDeletion([
        {
          role: "user",
          content: "Borra las que no existen en el roadmap.",
        },
      ]),
    ).toBe(true);
  });

  it("returns true for direct 'delete the ones that'", () => {
    expect(
      hasUserConfirmedDeletion([
        {
          role: "user",
          content: "Delete the ones that are not in the roadmap.",
        },
      ]),
    ).toBe(true);
  });

  it("returns true for clitic 'eliminala' in user message", () => {
    expect(
      hasUserConfirmedDeletion([
        {
          role: "user",
          content: "Si la tarea no está en el roadmap, eliminala.",
        },
      ]),
    ).toBe(true);
  });

  it("returns true when user says 'Procede' after assistant asks", () => {
    expect(
      hasUserConfirmedDeletion([
        {
          role: "assistant",
          content: "¿Confirmas que elimine la tarea 76890a25?",
        },
        { role: "user", content: "Procede con la actualización" },
      ]),
    ).toBe(true);
  });

  it("does not match vague mentions of elimination without target", () => {
    expect(
      hasUserConfirmedDeletion([
        { role: "user", content: "¿Se puede eliminar?" },
      ]),
    ).toBe(false);
  });

  // --- Direct delete + task noun (no two-step needed) ---
  it("returns true for 'delete completed tasks'", () => {
    expect(
      hasUserConfirmedDeletion([
        { role: "user", content: "Delete completed tasks" },
      ]),
    ).toBe(true);
  });

  it("returns true for 'elimina las tareas completadas'", () => {
    expect(
      hasUserConfirmedDeletion([
        { role: "user", content: "Elimina las tareas completadas" },
      ]),
    ).toBe(true);
  });

  it("returns true for 'borra las tareas viejas'", () => {
    expect(
      hasUserConfirmedDeletion([
        { role: "user", content: "Borra las tareas viejas" },
      ]),
    ).toBe(true);
  });

  it("returns true for 'delete the old goals'", () => {
    expect(
      hasUserConfirmedDeletion([
        { role: "user", content: "Delete the old goals" },
      ]),
    ).toBe(true);
  });

  // --- Two-step with CONFIRMATION_REQUIRED in assistant response ---
  it("returns true when assistant relayed CONFIRMATION_REQUIRED and user confirmed", () => {
    expect(
      hasUserConfirmedDeletion([
        { role: "user", content: "Limpia las tareas completadas" },
        {
          role: "assistant",
          content:
            "Encontré 5 tareas completadas. CONFIRMATION_REQUIRED — ¿las elimino?",
        },
        { role: "user", content: "Sí" },
      ]),
    ).toBe(true);
  });

  // --- Two-step with English "shall I delete" ---
  it("returns true when assistant asks 'shall I delete' and user confirms", () => {
    expect(
      hasUserConfirmedDeletion([
        { role: "user", content: "Clean up old tasks" },
        {
          role: "assistant",
          content: "I found 3 completed tasks. Shall I delete them?",
        },
        { role: "user", content: "Yes" },
      ]),
    ).toBe(true);
  });

  // --- Two-step with intervening pronoun (quieres que los elimine) ---
  it("returns true when assistant asks 'quieres que los elimine' and user confirms", () => {
    expect(
      hasUserConfirmedDeletion([
        { role: "user", content: "Hay tareas viejas" },
        {
          role: "assistant",
          content: "Encontré 4 tareas completadas. ¿Quieres que los elimine?",
        },
        { role: "user", content: "Dale" },
      ]),
    ).toBe(true);
  });

  // --- User says 'do it' ---
  it("returns true when user says 'do it' after deletion ask", () => {
    expect(
      hasUserConfirmedDeletion([
        { role: "user", content: "Remove old objectives" },
        {
          role: "assistant",
          content: "Found 2 archived objectives. Want me to delete them?",
        },
        { role: "user", content: "Do it" },
      ]),
    ).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// CCP4: classifyToolError
// ---------------------------------------------------------------------------

describe("classifyToolError", () => {
  it("classifies token expiration as permanent", () => {
    expect(
      classifyToolError('{"error":"Google API 401: token expired or revoked"}'),
    ).toBe("permanent");
  });

  it("classifies invalid_grant as permanent", () => {
    expect(classifyToolError('{"error":"invalid_grant"}')).toBe("permanent");
  });

  it("classifies 403 permission denied as permanent", () => {
    expect(
      classifyToolError('{"error":"Google API 403: permission denied"}'),
    ).toBe("permanent");
  });

  it("classifies a bare 403 status as permanent", () => {
    expect(classifyToolError('{"error":"HTTP 403 Forbidden"}')).toBe(
      "permanent",
    );
  });

  it("classifies 404 not found as permanent", () => {
    expect(
      classifyToolError('{"error":"Resource not found: contact_123"}'),
    ).toBe("permanent");
  });

  it("classifies timeout as transient", () => {
    expect(classifyToolError('{"error":"Request timeout after 10000ms"}')).toBe(
      "transient",
    );
  });

  it("classifies 429 rate limit as transient", () => {
    expect(classifyToolError('{"error":"429 Too Many Requests"}')).toBe(
      "transient",
    );
  });

  it("classifies 500 server error as transient", () => {
    expect(classifyToolError('{"error":"500 Internal Server Error"}')).toBe(
      "transient",
    );
  });

  it("classifies unknown errors as transient (benefit of doubt)", () => {
    expect(classifyToolError('{"error":"Something unexpected happened"}')).toBe(
      "transient",
    );
  });
});

describe("denueGuardText + mentionsDenue (2026-09-29 — guard only on a DENUE mention the user wrote)", () => {
  const persona =
    "## Identidad\nNO eres Claude…\n## Proyectos activos\n- denue-data-analysis (DENUE Analyzer)";

  it("mentionsDenue matches the word DENUE only", () => {
    expect(mentionsDenue("consulta DENUE farmacias en Puebla")).toBe(true);
    expect(mentionsDenue("el denue dice…")).toBe(true);
    expect(mentionsDenue("top 5 oportunidades de negocio")).toBe(false);
    expect(mentionsDenue("scoring de AGEBs, ranking de farmacias")).toBe(false);
    expect(mentionsDenue("denue-data-analysis")).toBe(true);
  });

  it("mentionsDenue: 'denue' not preceded by a letter, at most one letter after (2026-09-29)", () => {
    for (const s of [
      "DENUE's",
      "Denue.",
      "analizador DENUE",
      "DENUE-Analyzer",
      "#denue",
      "/denue",
      "eurekamd-denue",
      "DENUE:",
      "denue_api",
      "DENUEs",
      "denue2026",
      "DENUE",
    ])
      expect(mentionsDenue(s), s).toBe(true);
    for (const s of [
      "redenue",
      "denué", // precomposed é
      "denue\u0301", // e + combining acute (NFD é)
      "DENÚE",
      "de nue",
      // Ordinary Spanish words (round 6, W2).
      "denuevo",
      "denuedo",
      "denuesto",
      "hazlo denuevo",
    ])
      expect(mentionsDenue(s), s).toBe(false);
  });

  it("a ritual whose description embeds a DENUE-mentioning log: guarded on the title only (2026-10-03)", () => {
    const ritual = {
      title: "Evolution log — 2026-10-01",
      description:
        "## Today's narrative (DATA)\n⟦BEGIN NARRATIVE — x⟧\nSe cargó el DENUE 05/2026\n⟦END NARRATIVE⟧",
    };
    // Without detectionText the fallback scans the description — the regression.
    expect(mentionsDenue(denueGuardText(ritual))).toBe(true);
    // executeRitual / the reaction retry set detectionText = title.
    expect(
      mentionsDenue(denueGuardText({ ...ritual, detectionText: ritual.title })),
    ).toBe(false);
  });

  it("an attached file's extracted text is not the user's mention; the caption and a voice transcription are", () => {
    const file = (caption: string) =>
      `${caption}\n\n${EXTRACTED_FILE_MARKER} "reporte.pdf" ---\nFuente: DENUE 05/2026\n--- Fin del archivo ---`;
    const guard = (detectionText: string) =>
      mentionsDenue(
        denueGuardText({
          title: "Chat: x",
          description: persona,
          detectionText,
        }),
      );
    expect(guard(file("resúmelo"))).toBe(false);
    expect(guard(file("cruza esto con el DENUE"))).toBe(true);
    expect(
      guard(
        "[Audio: 7s, 110KB, confianza 93%]\n\nTranscripción:\nconsulta el denue de Puebla",
      ),
    ).toBe(true);
    // Same cut on the last-user-turn fallback.
    expect(
      mentionsDenue(
        denueGuardText({
          title: "Chat: x",
          description: persona,
          conversationHistory: [{ role: "user", content: file("resúmelo") }],
        }),
      ),
    ).toBe(false);
  });

  it("chat: detectionText (the full inbound) wins over description and title", () => {
    const text = denueGuardText({
      title: "Chat: y en Tlaxcala?",
      description: persona,
      detectionText: "y en Tlaxcala?",
      conversationHistory: [
        { role: "user", content: "consulta DENUE farmacias en Puebla" },
        { role: "assistant", content: "…" },
        { role: "user", content: "[Hoy es 2026-09-29]\n\ny en Tlaxcala?" },
      ],
    });
    expect(text).toBe("y en Tlaxcala?");
    expect(mentionsDenue(text)).toBe(false); // literal rule: no repeat, no guard
  });

  it("without detectionText uses the LAST user turn only, never the description", () => {
    const text = denueGuardText({
      title: "Chat: hola",
      description: persona,
      conversationHistory: [
        { role: "user", content: "dame el DENUE de Puebla" },
        { role: "assistant", content: "…" },
        { role: "user", content: "gracias" },
      ],
    });
    expect(text).toBe("gracias");
  });

  it("an empty detectionText still wins over the last user turn", () => {
    const text = denueGuardText({
      title: "Chat: x",
      description: persona,
      detectionText: "",
      conversationHistory: [{ role: "user", content: "dame el DENUE de Puebla" }],
    });
    expect(text).toBe("");
    expect(mentionsDenue(text)).toBe(false);
  });

  it("a later non-user turn is skipped: the last USER turn is the text", () => {
    const text = denueGuardText({
      title: "Chat: x",
      description: persona,
      conversationHistory: [
        { role: "user", content: "gracias" },
        { role: "system", content: "consulta el DENUE de Puebla" },
      ],
    });
    expect(text).toBe("gracias");
  });

  it("with neither falls back to title + description (rituals)", () => {
    expect(
      denueGuardText({ title: "Ritual", description: "Consulta el DENUE" }),
    ).toBe("Ritual\nConsulta el DENUE");
  });
});

describe("the DENUE guard helpers are one copy", () => {
  it("the fast runner's names are the denue-guard module's own bindings", () => {
    expect(denueGuardText).toBe(denueGuard.denueGuardText);
    expect(mentionsDenue).toBe(denueGuard.mentionsDenue);
    expect(highStakesGuardVariant).toBe(denueGuard.highStakesGuardVariant);
  });
});

describe("highStakesGuardVariant (Fix D — DENUE no-tools advisory)", () => {
  // 2026-05-06 incident: DENUE high-stakes guard fired but neither shell_exec
  // nor http_fetch were in scope (classifier returned []). Jarvis spent 90s
  // thrashing browser/web_read. Variant picker now returns "advisory" in this
  // case so the guard message tells him to ask the operator to reformulate.
  it("returns 'advisory' when neither shell_exec nor http_fetch are present", () => {
    expect(highStakesGuardVariant(["web_search", "browser__goto"])).toBe(
      "advisory",
    );
  });

  it("returns 'advisory' when tools is undefined", () => {
    expect(highStakesGuardVariant(undefined)).toBe("advisory");
  });

  it("returns 'advisory' when tools is empty array", () => {
    expect(highStakesGuardVariant([])).toBe("advisory");
  });

  it("returns 'full' when shell_exec is present (SQL path available)", () => {
    expect(highStakesGuardVariant(["shell_exec", "web_search"])).toBe("full");
  });

  it("returns 'full' when http_fetch is present (API path available)", () => {
    expect(highStakesGuardVariant(["http_fetch", "browser__goto"])).toBe(
      "full",
    );
  });

  it("returns 'full' when both shell_exec and http_fetch are present", () => {
    expect(highStakesGuardVariant(["shell_exec", "http_fetch"])).toBe("full");
  });

  // 2026-09-29: a scheduled task (interactive:false) got the advisory, obeyed
  // it on Sonnet 5.5 and failed — no router re-run exists outside chat.
  it("returns 'none' for a non-interactive task without shell_exec/http_fetch", () => {
    expect(
      highStakesGuardVariant(["web_search", "web_read", "gmail_send"], false),
    ).toBe("none");
    expect(highStakesGuardVariant(undefined, false)).toBe("none");
  });

  it("returns 'none' for an external request (jarvis-pull), whatever the tools", () => {
    expect(highStakesGuardVariant(["web_search"], undefined, true)).toBe("none");
    expect(highStakesGuardVariant(["web_search"], true, true)).toBe("none");
    expect(highStakesGuardVariant(["shell_exec"], undefined, true)).toBe("none");
    expect(highStakesGuardVariant(["web_search"], undefined, false)).toBe("advisory");
  });

  it("returns 'advisory' for an explicitly interactive task without either tool", () => {
    expect(highStakesGuardVariant(["web_search"], true)).toBe("advisory");
  });

  it("treats interactive undefined as interactive ('advisory')", () => {
    expect(highStakesGuardVariant(["web_search"], undefined)).toBe("advisory");
  });

  it("returns 'full' for a non-interactive task with shell_exec or http_fetch", () => {
    expect(highStakesGuardVariant(["shell_exec"], false)).toBe("full");
    expect(highStakesGuardVariant(["http_fetch"], false)).toBe("full");
  });
});

// ---------------------------------------------------------------------------
// splitSystemMessagesByCache — qa-audit C1 fold (2026-05-23)
// The fast-runner direct claude-sdk call path inlined a manual systemPrompt
// extraction that ignored ChatMessage.cacheable. The variable system messages
// the fast-runner tags `cacheable: false` (variableDescPart, kbResult.variable,
// precedent) were being concatenated into systemPrompt, so the SDK's single
// cache_control marker landed AFTER per-task variable content and the cached
// prefix was invalidated on every call. These tests pin the routing contract.
// ---------------------------------------------------------------------------

describe("splitSystemMessagesByCache (cache-aware routing helper)", () => {
  it("returns empty buckets when there are no system messages", () => {
    const result = splitSystemMessagesByCache([
      { role: "user", content: "hi" },
    ]);
    expect(result.stable).toEqual([]);
    expect(result.variable).toEqual([]);
  });

  it("default (undefined cacheable) routes to stable bucket", () => {
    const result = splitSystemMessagesByCache([
      { role: "system", content: "stable section A" },
      { role: "system", content: "stable section B" },
      { role: "user", content: "ignored" },
    ]);
    expect(result.stable).toEqual(["stable section A", "stable section B"]);
    expect(result.variable).toEqual([]);
  });

  it("cacheable:false routes to variable bucket, preserving emission order", () => {
    const result = splitSystemMessagesByCache([
      { role: "system", content: "essentials" },
      {
        role: "system",
        content: "task description (varies)",
        cacheable: false,
      },
      // Design audit D6 (2026-09-10): the catalog is per-SCOPE — it is pushed
      // with cacheable:false so a scope change cannot bust the KB prefix.
      { role: "system", content: "deferred tool catalog", cacheable: false },
      { role: "system", content: "precedent (varies)", cacheable: false },
    ]);
    // Stable: essentials only (joined later as systemPrompt)
    expect(result.stable).toEqual(["essentials"]);
    // Variable: task description + catalog + precedent (prepended later to userPrompt)
    expect(result.variable).toEqual([
      "task description (varies)",
      "deferred tool catalog",
      "precedent (varies)",
    ]);
  });

  it("cacheable:true (explicit) still routes to stable bucket", () => {
    const result = splitSystemMessagesByCache([
      { role: "system", content: "explicit-stable", cacheable: true },
    ]);
    expect(result.stable).toEqual(["explicit-stable"]);
    expect(result.variable).toEqual([]);
  });

  it("ignores non-system messages and empty content", () => {
    const result = splitSystemMessagesByCache([
      { role: "user", content: "user msg" },
      { role: "system", content: "" }, // empty — skipped
      { role: "system", content: "ok" },
      { role: "assistant", content: "asst msg" },
    ]);
    expect(result.stable).toEqual(["ok"]);
    expect(result.variable).toEqual([]);
  });

  it("byte-stable across two calls with different variable content (cache-hit property)", () => {
    // The fix's whole point: two task invocations with the same stable
    // sections but different variable content must produce identical
    // `stable` buckets (which become the cached systemPrompt prefix).
    const taskA = splitSystemMessagesByCache([
      { role: "system", content: "essentials" },
      { role: "system", content: "TASK A: write a poem", cacheable: false },
    ]);
    const taskB = splitSystemMessagesByCache([
      { role: "system", content: "essentials" },
      {
        role: "system",
        content: "TASK B: summarize a CSV (different bytes)",
        cacheable: false,
      },
    ]);
    expect(taskA.stable).toEqual(taskB.stable);
    expect(taskA.variable).not.toEqual(taskB.variable);
  });

  it("array-shaped content (vision blocks) is treated as empty by this helper", () => {
    // splitSystemMessagesByCache only routes string content. Array-shaped
    // content (vision pre-normalized messages) doesn't apply to system
    // messages in current fast-runner flows; the helper is conservative.
    const result = splitSystemMessagesByCache([
      {
        role: "system",
        content: [
          { type: "text", text: "vision blocks" },
        ] as unknown as ChatMessage["content"],
      },
    ]);
    expect(result.stable).toEqual([]);
    expect(result.variable).toEqual([]);
  });
});

// The recovery legs' STATUS strippers replaced two regexes that are quadratic
// on long blank-line runs; they must return exactly what the regexes did.
describe("linear STATUS strippers ≡ the regexes they replaced", () => {
  const concernsRe = (t: string) => t.replace(/\n*STATUS: DONE_WITH_CONCERNS[^]*$/, "");
  const finalLineRe = (t: string) => t.replace(/\n*STATUS:[^\n]*$/, "");
  const shapes = [
    "",
    "Listo.\n\nSTATUS: DONE",
    "STATUS: DONE\nListo.",
    "STATUS: DONE",
    "Listo.\n\nSTATUS: DONE\n",
    "a STATUS: DONE",
    "a\nb STATUS: x STATUS: y",
    "\n\n\nSTATUS:",
    "[error_max_turns — max turns reached] Parte 1…\n\nSTATUS: DONE_WITH_CONCERNS — partial.",
    "Doc creado.\n\nSTATUS: DONE_WITH_CONCERNS — SDK reported an API error; content above is partial.\n\nmore\nSTATUS: DONE_WITH_CONCERNS again",
    "STATUS: DONE_WITH_CONCERNS",
    "no status here",
  ];
  it.each(shapes)("table shape %j", (t) => {
    expect(stripConcernsTrailer(t)).toBe(concernsRe(t));
    expect(stripFinalStatusLine(t)).toBe(finalLineRe(t));
  });

  it("agrees on 20,000 seeded random strings", () => {
    const parts = ["\n", "\n\n", " ", "x", "S", ":", "STATUS:", "STATUS: DONE", "STATUS: DONE_WITH_CONCERNS", "\r", "—"];
    let seed = 42;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);
    for (let n = 0; n < 20_000; n++) {
      let t = "";
      const len = Math.floor(rnd() * 12);
      for (let j = 0; j < len; j++) t += parts[Math.floor(rnd() * parts.length)];
      expect(stripConcernsTrailer(t)).toBe(concernsRe(t));
      expect(stripFinalStatusLine(t)).toBe(finalLineRe(t));
    }
  });

  it("50,000 consecutive newlines in under 50 ms", () => {
    // CPU time against a bound: the linear scan does too little work here for a stable growth
    // ratio; a regex over the newline run takes seconds.
    const t = "Parte 1" + "\n".repeat(50_000) + "fin";
    const u = "Parte 1" + "\n".repeat(50_000) + "STATUS: DONE_WITH_CONCERNS — x";
    expect(stripConcernsTrailer(t)).toBe(t);
    expect(stripFinalStatusLine(t)).toBe(t);
    expect(stripConcernsTrailer(u)).toBe("Parte 1");
    expect(stripFinalStatusLine(u)).toBe("Parte 1");
    const stripAll = () => {
      stripConcernsTrailer(t);
      stripFinalStatusLine(t);
      stripConcernsTrailer(u);
      stripFinalStatusLine(u);
    };
    expect(cpuMsPerCall(stripAll)).toBeLessThan(50);
  });
});

// Queue §2026-10-07 item 2: with only "[what concerns you]" to go on, Sonnet
// 5.5 flagged 44 % of fast tasks DONE_WITH_CONCERNS for reply caveats ("no
// releí el archivo", "supuesto mío") that the user never sees — the STATUS
// line is stripped. Both status contracts must carry the criterion.
describe("status contract — when DONE_WITH_CONCERNS applies", () => {
  for (const [name, prompt] of [
    ["chat STATUS_SUFFIX", STATUS_SUFFIX],
    ["non-chat GENERIC_SYSTEM_PROMPT", GENERIC_SYSTEM_PROMPT],
    ["non-chat GENERIC_NO_TOOLS_SYSTEM_PROMPT", GENERIC_NO_TOOLS_SYSTEM_PROMPT],
  ] as const) {
    it(`${name}: caveats stay DONE and go in the reply`, () => {
      expect(prompt).toMatch(
        /Use DONE when what was asked is done, even if your reply carries caveats/,
      );
      expect(prompt).toContain("a file you did not re-read");
      expect(prompt).toContain("Write those caveats in the reply itself");
    });

    it(`${name}: DONE_WITH_CONCERNS only for undone or possibly wrong work`, () => {
      expect(prompt).toMatch(
        /Use DONE_WITH_CONCERNS only when part of what was asked was NOT done, or something you delivered may be wrong/,
      );
      // The rule follows the status list it qualifies.
      expect(prompt.indexOf("Use DONE when")).toBeGreaterThan(
        prompt.indexOf("STATUS: BLOCKED"),
      );
    });
  }
});
