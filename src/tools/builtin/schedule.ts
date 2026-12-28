/**
 * Schedule tools — let the LLM create, list, show, edit, run now, and delete recurring scheduled tasks.
 */

import { randomUUID } from "crypto";
import type { Tool } from "../types.js";
import { defineTool } from "../define-tool.js";
import {
  createSchedule,
  listSchedules,
  getSchedule,
  getScheduleRuns,
  updateSchedule,
  deleteSchedule,
  declaresCheck,
  executeScheduleNow,
  inFlightScheduleRun,
  type ScheduledTaskRow,
  type UpdateScheduleChanges,
} from "../../rituals/dynamic.js";
import { toMexTime } from "../../lib/timezone.js";
import { errMsg } from "../../lib/err-msg.js";
import { currentExecutionContext } from "../../inference/execution-context.js";
import {
  currentRunOrigin,
  currentRunTaskId,
  outsideRunToolContext,
  ruleOfTwoMcpPrefixes,
} from "../rule-of-two.js";
import { toolRegistry } from "../registry.js";
import { gatesMode } from "../../lib/v8-4/gates.js";
import { NOT_REREAD_REASON } from "../../lib/v8-4/ledger-lines.js";
import {
  declareReadbackGate,
  settleReadbackOf,
  sha8,
  withdrawReadbackGate,
} from "../../lib/v8-4/readback.js";
import { attributedTaskId } from "../../projects/capabilities.js";

/** The five-field cron check schedule_task and update_schedule apply. */
function hasFiveCronFields(cronExpr: string): boolean {
  return cronExpr.trim().split(/\s+/).length === 5;
}

/**
 * A background run (cron, ritual, a run run_schedule started): refused by
 * run_schedule and update_schedule; delete_schedule accepts only the run's own
 * schedule. No run context at all = the router's confirmed call, which is not
 * background.
 */
function isBackgroundCaller(): boolean {
  return Boolean(currentRunTaskId()) && currentRunOrigin().source === "background";
}

/**
 * Declare the read-back of a stored edit: each set column still holds what the
 * store wrote (hashes taken after the store rule). Same artifact key as
 * schedule_task's gate: the latest write to this schedule in the task is the
 * one to prove. Inside a run the completion stage settles it; an approved call
 * runs after its task ended, so it is settled here, except under the gates mode
 * `off`, where no read-back runs. Returns why the edit is not confirmed, in the
 * operator's language, or null.
 */
async function editNotConfirmed(
  scheduleId: string,
  criterion: string,
  stored: NonNullable<ReturnType<typeof updateSchedule>>,
): Promise<string | null> {
  const runTaskId = currentRunTaskId();
  const taskId = runTaskId ?? attributedTaskId();
  const artifactKey = `schedule:${scheduleId}`;
  const declared = declareReadbackGate(
    taskId,
    "update_schedule",
    artifactKey,
    criterion,
    {
      schedule_id: scheduleId,
      expect: Object.fromEntries(
        Object.entries(stored).map(([column, value]) => [column, sha8(value)]),
      ),
    },
  );
  if (!declared || runTaskId || !taskId || gatesMode() === "off") return null;
  const end = await settleReadbackOf(taskId, artifactKey);
  if (end.state === "met") return null;
  if (end.state === "failed") return end.detail;
  const cause = end.detail.replace(NOT_REREAD_REASON, "").replace(/^: /, "");
  return `no se pudo hacer la relectura${cause ? ` (${cause})` : ""}`;
}

/** A stored JSON array column (tools, gates) as an array; [] when it is not one. */
function storedArray(json: string | null | undefined): unknown[] {
  if (!json) return [];
  try {
    const parsed: unknown = JSON.parse(json);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    // best-effort: a malformed column reads as empty; the rest of the row still shows
    return [];
  }
}

// ---------------------------------------------------------------------------
// schedule_task
// ---------------------------------------------------------------------------

export const scheduleTaskTool: Tool = {
  name: "schedule_task",
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
  triggerPhrases: [
    "programa un reporte",
    "hazlo cada día",
    "repite esto todos los lunes",
    "schedule a daily report",
    "avísame cada hora",
  ],
  definition: {
    type: "function",
    function: {
      name: "schedule_task",
      description: `Create a recurring scheduled task that runs automatically on a cron schedule.

DO NOT USE WHEN: the user wants a calendar appointment or an entry on their agenda (a schedule runs Jarvis tasks; it is not a calendar event).
Use this when the user asks for recurring reports, daily summaries, periodic checks, or any task that should repeat on a schedule.

The task will be executed autonomously — you write the task description (what to do), specify the tools needed, and choose the delivery method (telegram, email, or both).

Examples:
- "Send me a daily AI news report at 8am" → cron "0 8 * * *", tools: ["web_search", "gmail_send"], delivery: "email", email_to: the address the user gives
- "Every Monday remind me of my weekly goals" → cron "0 9 * * 1", tools: ["jarvis_file_read"], delivery: "telegram"
- "Check my overdue tasks twice a day" → cron "0 9,18 * * *", tools: ["jarvis_file_read"], delivery: "telegram"

Cron format: minute hour day-of-month month day-of-week
- "0 8 * * *" = every day at 8:00 AM
- "0 8 * * 1-5" = weekdays at 8:00 AM
- "0 9,18 * * *" = twice daily at 9:00 AM and 6:00 PM
- "30 7 * * 1" = every Monday at 7:30 AM

All times are in the user's timezone (Mexico City).

DO NOT schedule tasks that send emails or modify data without explicit user request.
Scheduled tasks run AUTONOMOUSLY — only schedule read/report tasks unless the user specifically asks for write actions.

AFTER CREATING: Report the schedule name, cron in human-readable form, and delivery method.`,
      parameters: {
        type: "object",
        properties: {
          name: {
            type: "string",
            description:
              "Short name for the schedule (e.g., 'AI News Report', 'Weekly Goals Review')",
          },
          description: {
            type: "string",
            description:
              "Full task description — what the agent should do when the schedule fires. Be specific: what to search, what to include, what format to use. This is the prompt the agent will receive.",
          },
          cron: {
            type: "string",
            description:
              'Cron expression (5 fields: minute hour dom month dow). Examples: "0 8 * * *" (daily 8am), "0 9 * * 1-5" (weekdays 9am). All times in Mexico City timezone.',
          },
          tools: {
            type: "array",
            items: { type: "string" },
            description:
              'Tool names the task needs. Common: ["web_search", "web_read"] for reports, ["project_list", "jarvis_file_read"] for task/goal reviews (projects list + day-log), ["gmail_send"] for email delivery.',
          },
          delivery: {
            type: "string",
            enum: ["telegram", "email", "both"],
            description:
              "How to deliver the result. 'telegram' = broadcast to chat, 'email' = send via gmail_send, 'both' = both channels.",
          },
          email_to: {
            type: "string",
            description:
              "Email recipient (required if delivery is 'email' or 'both').",
          },
          email_subject: {
            type: "string",
            description:
              "Email subject template (date appended automatically). Default: schedule name.",
          },
        },
        required: ["name", "description", "cron", "tools", "delivery"],
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const name = args.name as string;
    const description = args.description as string;
    const cronExpr = args.cron as string;
    const delivery = args.delivery as "telegram" | "email" | "both";
    const emailTo = args.email_to as string | undefined;
    const emailSubject = args.email_subject as string | undefined;

    // Validate cron (basic check)
    if (!hasFiveCronFields(cronExpr)) {
      return JSON.stringify({
        error:
          "Invalid cron expression — must have 5 fields: minute hour day-of-month month day-of-week",
      });
    }

    if ((delivery === "email" || delivery === "both") && !emailTo) {
      return JSON.stringify({
        error: "email_to is required when delivery is 'email' or 'both'",
      });
    }

    if (!isNameList(args.tools)) {
      return refuse("tools debe ser una lista de nombres de herramientas (textos no vacíos); no guardé nada.");
    }
    const tools = args.tools.map((t) => t.trim());
    const namesRefusal = toolNamesRefusal(tools);
    if (namesRefusal) return refuse(namesRefusal);

    const scheduleId = randomUUID();
    try {
      createSchedule({
        scheduleId,
        name,
        description,
        cronExpr,
        tools,
        delivery,
        emailTo,
        emailSubject,
      });

      // Phase 2 read-back: the row must exist, be active and carry this cron.
      declareReadbackGate(
        currentRunTaskId(),
        "schedule_task",
        `schedule:${scheduleId}`,
        `Schedule «${name}» creado y activo`,
        { schedule_id: scheduleId, cron_expr: cronExpr },
      );

      // v6.4 OH1.5: Execute immediately so the user gets instant feedback
      // that the schedule works. Runs asynchronously — doesn't block the
      // tool response. Errors are logged, not propagated. Submitted outside
      // this chat run's context so it runs as a root task like the cron's
      // (see run_schedule below).
      outsideRunToolContext(() => executeScheduleNow(scheduleId)).catch(
        (err) => {
          console.error(
            `[schedule_task] Immediate execution failed: ${err instanceof Error ? err.message : err}`,
          );
        },
      );

      // CONTRACT: the top-level `schedule_id` field feeds V8.3's delete_inverse
      // completion (CREATION_BY_TOOL in lib/v8-3/gated-execution.ts). Renaming
      // it silently degrades every schedule_task decision to an unreplayable
      // null-pk reversal op — update that map in the same change.
      return JSON.stringify({
        success: true,
        schedule_id: scheduleId,
        name,
        cron: cronExpr,
        delivery,
        message: `Schedule "${name}" created and executing now. It will also run on cron "${cronExpr}" (Mexico City time) and deliver via ${delivery}.`,
      });
    } catch (err) {
      return JSON.stringify({
        error: `Failed to create schedule: ${err instanceof Error ? err.message : err}`,
      });
    }
  },
};

// ---------------------------------------------------------------------------
// list_schedules
// ---------------------------------------------------------------------------

export const listSchedulesTool: Tool = {
  name: "list_schedules",
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
  definition: {
    type: "function",
    function: {
      name: "list_schedules",
      description: `List all active recurring scheduled tasks (reports, monitors, syncs). Shows: name, cron schedule, delivery method, and last run time.

DO NOT USE WHEN:
- The user asks about their agenda, meetings or events → use calendar_list when it is among your tools.

USE WHEN:
- User asks "qué tareas tengo programadas", "mis schedules", "tareas recurrentes"
- User wants to verify a report is scheduled
- Before creating/deleting a schedule — check what already exists

RELATED: schedule_task (create), run_schedule (run now), delete_schedule (remove)
RELATED: get_schedule (one schedule in full, with its task text), update_schedule (edit a schedule)`,
      parameters: {
        type: "object",
        properties: {
          include_inactive: {
            type: "boolean",
            description: "Include deactivated schedules. Default: false.",
          },
        },
      },
    },
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const includeInactive = args.include_inactive === true;
    const schedules = listSchedules(!includeInactive);

    if (schedules.length === 0) {
      return JSON.stringify({
        schedules: [],
        message: "No scheduled tasks found.",
      });
    }

    return JSON.stringify({
      schedules: schedules.map((s: ScheduledTaskRow) => ({
        schedule_id: s.schedule_id,
        name: s.name,
        cron: s.cron_expr,
        delivery: s.delivery,
        email_to: s.email_to,
        active: s.active === 1,
        last_run_at: toMexTime(s.last_run_at),
        last_run_status: getScheduleRuns(s.schedule_id, 1)[0]?.status ?? null,
        created_at: toMexTime(s.created_at),
      })),
      count: schedules.length,
    });
  },
};

// ---------------------------------------------------------------------------
// get_schedule
// ---------------------------------------------------------------------------

export const getScheduleTool: Tool = defineTool({
  name: "get_schedule",
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
  description: `Show ONE stored recurring schedule in full: its whole task text (the prompt every run receives), cron, tools, delivery, email recipient and subject, whether it is active or paused, last run, creation time and how many acceptance gates it has.

USE WHEN:
- The user wants to see what a schedule does or says: "qué dice la rutina X", "muéstrame el prompt del reporte", "show me that schedule"
- Before update_schedule: to copy the exact passage to replace

Any other tool named in this description or its parameters is usable only when it is among your tools.

DO NOT USE WHEN:
- The user wants all the schedules at once → list_schedules
- The user wants to change the schedule → update_schedule
- The user wants a run now → run_schedule

Get schedule_id from list_schedules first.`,
  parameters: {
    type: "object",
    properties: {
      schedule_id: {
        type: "string",
        description:
          "The schedule_id of an existing schedule, as returned by list_schedules.",
      },
    },
    required: ["schedule_id"],
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    const scheduleId =
      typeof args.schedule_id === "string" ? args.schedule_id.trim() : "";
    if (!scheduleId) {
      return JSON.stringify({
        error: "Falta schedule_id — obtenlo con list_schedules.",
      });
    }
    const s = getSchedule(scheduleId);
    if (!s) {
      return JSON.stringify({
        error: `No existe el schedule ${scheduleId}. Usa list_schedules para obtener un schedule_id válido.`,
      });
    }
    return JSON.stringify({
      schedule_id: s.schedule_id,
      name: s.name,
      description: s.description,
      cron: s.cron_expr,
      tools: storedArray(s.tools),
      delivery: s.delivery,
      email_to: s.email_to,
      email_subject: s.email_subject,
      active: s.active === 1,
      last_run_at: toMexTime(s.last_run_at),
      created_at: toMexTime(s.created_at),
      gates: storedArray(s.gates).length,
    });
  },
});

// ---------------------------------------------------------------------------
// run_schedule
// ---------------------------------------------------------------------------

/**
 * Schedules whose run_schedule submission is still being set up. Once
 * submitted, dynamic.ts tracks the run until its result or failure lands
 * (`inFlightScheduleRun`), so together they refuse a second run end to end.
 */
const runsStarting = new Set<string>();

// No V8.4 read-back gate and no provenance keys: the only claim is "started,
// task X", that task row is written before this tool returns, and delivery is
// checked by the spawned task's own ledger (handleScheduledTaskResult).
export const runScheduleTool: Tool = defineTool({
  name: "run_schedule",
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
  requiresConfirmation: true,
  triggerPhrases: [
    "ejecuta ahora el schedule",
    "corre el reporte ahora",
    "lanza la rutina",
    "run the schedule now",
  ],
  description: `Run an EXISTING recurring schedule now, on demand, outside its cron time. It is the same run the cron starts (same prompt, tools, gates and delivery: Telegram, email or both), marked as a manual run. It starts in the background and this tool returns at once; the report arrives later through the schedule's own delivery, not in this reply.

USE WHEN:
- "ejecuta ahora el schedule X", "corre el reporte ahora", "lanza la rutina de X", "run the daily report now"
- The user wants one extra run of a schedule that already exists

Any other tool named in this description or its parameters is usable only when it is among your tools.

DO NOT USE WHEN:
- The schedule does not exist yet → schedule_task (it also runs once on creation)
- The user only wants to see the schedules or their last run → list_schedules
- The user wants to delete a schedule → delete_schedule

Get schedule_id from list_schedules first. If the request does not make clear WHICH schedule, ask the user before calling: the run delivers, possibly an email to a third party. Refused when the id is unknown, the schedule is inactive (paused), a run of it is still in progress (no duplicate deliveries), or the caller is a background task (only a conversation with the user can start a run).

It is an extra run, not a re-send: it leaves out items already sent in earlier runs, and the items it sends count as sent for the next run. It does not re-send the last report.

AFTER STARTING: tell the user the run started and where the result will arrive (delivery, email_to).`,
  parameters: {
    type: "object",
    properties: {
      schedule_id: {
        type: "string",
        description:
          "The schedule_id of an existing schedule, as returned by list_schedules.",
      },
    },
    required: ["schedule_id"],
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    // No unbounded loops: a background run (cron, ritual, a run this tool
    // started) must not start schedules, or schedule A → B → A never ends.
    // The confirmation gate is skipped for non-interactive tasks, so this is
    // the only bound. No run context at all = the router's confirmed call.
    if (isBackgroundCaller()) {
      return JSON.stringify({
        error:
          "run_schedule solo está disponible en una conversación con el operador; no se puede usar desde una tarea en segundo plano (programada, ritual o automática).",
      });
    }
    const scheduleId =
      typeof args.schedule_id === "string" ? args.schedule_id.trim() : "";
    if (!scheduleId) {
      return JSON.stringify({
        error: "Falta schedule_id — obtenlo con list_schedules.",
      });
    }
    const schedule = getSchedule(scheduleId);
    if (!schedule) {
      return JSON.stringify({
        error: `No existe el schedule ${scheduleId}. Usa list_schedules para obtener un schedule_id válido.`,
      });
    }
    if (schedule.active !== 1) {
      return JSON.stringify({
        error: `El schedule «${schedule.name}» está inactivo (pausado); no lo ejecuté. Reanúdalo con /rituales reanuda ${schedule.name} (o en el host: ./mc-ctl schedule-resume ${scheduleId}) y vuelve a pedirlo.`,
      });
    }
    const runningTaskId = inFlightScheduleRun(scheduleId);
    if (runsStarting.has(scheduleId) || runningTaskId) {
      return JSON.stringify({
        error: `Ya hay una ejecución de «${schedule.name}» en curso${runningTaskId ? ` (task ${runningTaskId})` : ""}; no inicio otra. Su resultado llegará por ${deliveryLabel(schedule)}.`,
      });
    }

    runsStarting.add(scheduleId);
    try {
      // Submitted OUTSIDE this chat run's context, like the cron poller: a
      // nested submit would share the chat run's tool set (both runs' Rule of
      // Two priors and failure records) and ledger the run as `operator` on
      // the chat thread instead of `background`. submitTask returns once the
      // task row exists — it does not wait for the report.
      const taskId = await outsideRunToolContext(() =>
        executeScheduleNow(scheduleId),
      );
      if (!taskId) {
        return JSON.stringify({
          error: `No existe el schedule ${scheduleId}. Usa list_schedules para obtener un schedule_id válido.`,
        });
      }
      return JSON.stringify({
        success: true,
        schedule_id: scheduleId,
        task_id: taskId,
        name: schedule.name,
        delivery: schedule.delivery,
        email_to: schedule.email_to,
        message: `Ejecución de «${schedule.name}» iniciada (task ${taskId}). El resultado llegará por ${deliveryLabel(schedule)} en unos minutos; no viene en esta respuesta.`,
      });
    } catch (err) {
      console.error(
        `[run_schedule] Failed to start "${schedule.name}" (${scheduleId}): ${errMsg(err)}`,
      );
      return JSON.stringify({
        error: `No pude iniciar «${schedule.name}»: ${errMsg(err)}`,
      });
    } finally {
      runsStarting.delete(scheduleId);
    }
  },
});

/** Where a schedule's result lands, in the words the user reads. */
function deliveryLabel(schedule: ScheduledTaskRow): string {
  const email = `email a ${schedule.email_to ?? "el destinatario por defecto"}`;
  if (schedule.delivery === "email") return email;
  if (schedule.delivery === "both") return `Telegram y ${email}`;
  return "Telegram";
}

// ---------------------------------------------------------------------------
// update_schedule
// ---------------------------------------------------------------------------

const DELIVERIES = ["telegram", "email", "both"] as const;

function refuse(error: string): string {
  return JSON.stringify({ error });
}

/** A list whose entries are all non-empty texts; the empty list is one. */
function isNameList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((t) => typeof t === "string" && t.trim().length > 0);
}

/**
 * The refusal text when a name is no registered tool, or null when all are. A
 * name of a known tool server none of whose tools is registered is refused as
 * not connected, not as unknown: the server may simply be down for now.
 */
function toolNamesRefusal(names: string[]): string | null {
  const missing = names.filter((n) => !toolRegistry.has(n));
  if (missing.length === 0) return null;
  const registered = toolRegistry.list();
  const offline = ruleOfTwoMcpPrefixes().filter(
    (prefix) => !registered.some((r) => r.startsWith(prefix)),
  );
  const unknown = missing.filter((n) => !offline.some((prefix) => n.startsWith(prefix)));
  if (unknown.length === 0) {
    return `El servidor de estas herramientas no está conectado en este momento: ${missing.join(", ")}. Inténtalo más tarde; no guardé nada.`;
  }
  const listed = unknown.map((n) => {
    const closest = toolRegistry.findClosest(n);
    return closest ? `${n} (¿quisiste decir ${closest}?)` : n;
  });
  return `No existe ninguna herramienta con este nombre: ${listed.join(", ")}. Corrige tools con nombres exactos; no guardé nada.`;
}

/** True when the caller sent this argument (null counts as not sent). */
function given(args: Record<string, unknown>, key: string): boolean {
  return args[key] !== undefined && args[key] !== null;
}

/**
 * update_schedule's argument-shape checks, in refusal order. Returns the
 * refusal text of the first one that fails, or null when every shape is valid.
 */
function updateArgsRefusal(args: Record<string, unknown>): string | null {
  for (const key of ["name", "description", "replace_text", "cron", "email_to", "email_subject"]) {
    const value = args[key];
    if (given(args, key) && (typeof value !== "string" || !value.trim())) {
      return `${key} debe ser un texto no vacío; no cambié nada.`;
    }
  }
  if (given(args, "with_text") && typeof args.with_text !== "string") {
    return "with_text debe ser un texto; no cambié nada.";
  }
  if (given(args, "description") && (given(args, "replace_text") || given(args, "with_text"))) {
    return "Envía description (el texto completo) o replace_text + with_text (un pasaje), no ambos; no cambié nada.";
  }
  if (given(args, "replace_text") !== given(args, "with_text")) {
    return "replace_text y with_text van juntos: el pasaje exacto a reemplazar y el texto que lo sustituye; no cambié nada.";
  }
  if (given(args, "cron") && !hasFiveCronFields(args.cron as string)) {
    return 'cron inválido: debe tener 5 campos (minuto hora día-del-mes mes día-de-la-semana), p. ej. "0 9 * * 1-5"; no cambié nada.';
  }
  if (given(args, "tools") && !isNameList(args.tools)) {
    return "tools debe ser una lista de nombres de herramientas (textos no vacíos); no cambié nada.";
  }
  if (
    given(args, "delivery") &&
    !DELIVERIES.includes(args.delivery as (typeof DELIVERIES)[number])
  ) {
    return "delivery debe ser telegram, email o both; no cambié nada.";
  }
  return null;
}

/** The stored text with its one occurrence of passage replaced, or the refusal text. */
function replacePassageOnce(
  stored: string,
  passage: string,
  replacement: string,
  scheduleName: string,
): { text: string } | { error: string } {
  const at = stored.indexOf(passage);
  if (at === -1) {
    return {
      error: `El pasaje de replace_text no aparece en el texto guardado de «${scheduleName}»; no cambié nada. Copia el pasaje exacto con get_schedule.`,
    };
  }
  if (stored.indexOf(passage, at + 1) !== -1) {
    return {
      error: `El pasaje de replace_text aparece más de una vez en el texto de «${scheduleName}»; no cambié nada. Envía un pasaje más largo que aparezca una sola vez.`,
    };
  }
  const next = stored.slice(0, at) + replacement + stored.slice(at + passage.length);
  if (!next.trim()) {
    return { error: "El texto de la tarea quedaría vacío; no cambié nada." };
  }
  return { text: next };
}

/** What update_schedule writes: the store changes, the changed field names and their previous values. */
interface ScheduleEditPlan {
  changes: UpdateScheduleChanges;
  changed: string[];
  previous: Record<string, unknown>;
}

/**
 * The planned edit from the stored row and the shape-checked arguments, or the
 * refusal text when the passage is not there exactly once, the text would be
 * empty, no change field is sent, or email delivery would have no recipient. Writes
 * nothing.
 */
function planScheduleEdit(
  schedule: ScheduledTaskRow,
  args: Record<string, unknown>,
): ScheduleEditPlan | { error: string } {
  const text = (key: string) => args[key] as string;
  const changes: UpdateScheduleChanges = {};
  const changed: string[] = [];
  const previous: Record<string, unknown> = {};
  if (given(args, "name")) {
    changes.name = text("name").trim();
    changed.push("name");
    previous.name = schedule.name;
  }
  if (given(args, "description")) {
    changes.description = text("description");
    changed.push("description");
    previous.description = schedule.description;
  }
  if (given(args, "replace_text")) {
    const passage = text("replace_text");
    const replacement = text("with_text");
    const replaced = replacePassageOnce(schedule.description, passage, replacement, schedule.name);
    if ("error" in replaced) return replaced;
    changes.description = replaced.text;
    changed.push("description");
    previous.description = { old_passage: passage };
  }
  if (given(args, "cron")) {
    changes.cronExpr = text("cron").trim();
    changed.push("cron");
    previous.cron = schedule.cron_expr;
  }
  if (given(args, "tools")) {
    changes.tools = (args.tools as string[]).map((t) => t.trim());
    changed.push("tools");
    previous.tools = storedArray(schedule.tools);
  }
  if (given(args, "delivery")) {
    changes.delivery = args.delivery as UpdateScheduleChanges["delivery"];
    changed.push("delivery");
    previous.delivery = schedule.delivery;
  }
  if (given(args, "email_to")) {
    changes.emailTo = text("email_to").trim();
    changed.push("email_to");
    previous.email_to = schedule.email_to;
  }
  if (given(args, "email_subject")) {
    changes.emailSubject = text("email_subject").trim();
    changed.push("email_subject");
    previous.email_subject = schedule.email_subject;
  }
  if (changed.length === 0) {
    return {
      error:
        "No indicaste ningún cambio: envía al menos uno de name, description, replace_text + with_text, cron, tools, delivery, email_to o email_subject.",
    };
  }
  const finalDelivery = changes.delivery ?? schedule.delivery;
  if (
    (finalDelivery === "email" || finalDelivery === "both") &&
    !(changes.emailTo ?? schedule.email_to)
  ) {
    return {
      error: `La entrega por ${finalDelivery} necesita un destinatario y «${schedule.name}» no tiene: envía email_to; no cambié nada.`,
    };
  }
  return { changes, changed, previous };
}

export const updateScheduleTool: Tool = defineTool({
  name: "update_schedule",
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
  requiresConfirmation: true,
  triggerPhrases: [
    "cambia la rutina",
    "corrige el paso del reporte",
    "edita el schedule",
    "edit the schedule",
  ],
  description: `Edit an EXISTING recurring schedule in place: its task text (the prompt every run receives), name, cron, tools, delivery, email recipient or email subject. Fields left out keep their value. For the text send EITHER description (the whole new text) OR replace_text + with_text (one exact passage of the stored text and what replaces it).

USE WHEN:
- "corrige el paso 2 de la rutina X", "cambia el prompt del reporte", "muévelo a las 9", "change the schedule's recipient"

Any other tool named in this description or its parameters is usable only when it is among your tools.

DO NOT USE WHEN:
- The schedule does not exist yet → schedule_task
- The user only wants to read the schedule → get_schedule
- The user wants to delete the schedule → delete_schedule

Get schedule_id from list_schedules and the stored text from get_schedule first, and copy the passage exactly. A paused schedule can be edited and stays paused. Refused when the id is unknown, no field to change is sent, the passage occurs 0 times or more than once, the cron does not have 5 fields, email delivery would have no recipient, or the caller is a background task.

The change applies from the next run. This tool does not start a run and does not touch a run in progress; for an immediate run use run_schedule after the edit.

AFTER EDITING: tell the user which fields changed.`,
  parameters: {
    type: "object",
    properties: {
      schedule_id: {
        type: "string",
        description:
          "The schedule_id of an existing schedule, as returned by list_schedules.",
      },
      name: {
        type: "string",
        description: "New short name for the schedule.",
      },
      description: {
        type: "string",
        description:
          "The WHOLE new task text; replaces the stored text entirely. Not together with replace_text.",
      },
      replace_text: {
        type: "string",
        description:
          "One exact passage of the stored task text (copy it from get_schedule); it must occur exactly once. Send with with_text.",
      },
      with_text: {
        type: "string",
        description:
          "The text that takes the place of replace_text (empty removes the passage). Send with replace_text.",
      },
      cron: {
        type: "string",
        description:
          'New cron expression (5 fields: minute hour dom month dow), Mexico City time. Example: "0 9 * * 1-5" (weekdays 9am).',
      },
      tools: {
        type: "array",
        items: { type: "string" },
        description:
          "The new FULL list of tool names the task needs; replaces the stored list.",
      },
      delivery: {
        type: "string",
        enum: [...DELIVERIES],
        description:
          "New delivery: 'telegram', 'email' (via gmail_send) or 'both'. Email or both needs a recipient: email_to here or the one already stored.",
      },
      email_to: {
        type: "string",
        description: "New email recipient.",
      },
      email_subject: {
        type: "string",
        description:
          "New email subject template (date appended automatically).",
      },
    },
    required: ["schedule_id"],
  },

  async execute(args: Record<string, unknown>): Promise<string> {
    // Same bound as run_schedule: a background run never rewrites schedules.
    if (isBackgroundCaller()) {
      return refuse(
        "update_schedule solo está disponible en una conversación con el operador; no se puede usar desde una tarea en segundo plano (programada, ritual o automática).",
      );
    }
    const scheduleId =
      typeof args.schedule_id === "string" ? args.schedule_id.trim() : "";
    if (!scheduleId) {
      return refuse("Falta schedule_id — obtenlo con list_schedules.");
    }
    const schedule = getSchedule(scheduleId);
    if (!schedule) {
      return refuse(
        `No existe el schedule ${scheduleId}. Usa list_schedules para obtener un schedule_id válido.`,
      );
    }

    // Every check runs before the one write below.
    const shapeRefusal = updateArgsRefusal(args);
    if (shapeRefusal) return refuse(shapeRefusal);
    const plan = planScheduleEdit(schedule, args);
    if ("error" in plan) return refuse(plan.error);
    const { changes, changed, previous } = plan;
    const namesRefusal = changes.tools ? toolNamesRefusal(changes.tools) : null;
    if (namesRefusal) return refuse(namesRefusal);

    let stored: ReturnType<typeof updateSchedule>;
    try {
      stored = updateSchedule(scheduleId, changes);
    } catch (err) {
      return refuse(`No pude editar «${schedule.name}»: ${errMsg(err)}`);
    }
    if (!stored) {
      return refuse(
        `No existe el schedule ${scheduleId}. Usa list_schedules para obtener un schedule_id válido.`,
      );
    }
    const name = stored.name ?? schedule.name;
    const notConfirmed = await editNotConfirmed(
      scheduleId,
      `Schedule «${name}» editado (${changed.join(", ")})`,
      stored,
    );
    if (notConfirmed !== null) {
      return JSON.stringify({
        error: `La edición de «${name}» se guardó, pero al leer de nuevo el schedule no quedó confirmada: ${notConfirmed}.`,
        schedule_id: scheduleId,
        name,
        changed,
        previous,
      });
    }
    return JSON.stringify({
      success: true,
      schedule_id: scheduleId,
      name,
      changed,
      previous,
      message: `Schedule «${name}» editado (${changed.join(", ")}). El cambio aplica desde la próxima ejecución; no inicié ninguna (para una inmediata, run_schedule).`,
    });
  },
});

// ---------------------------------------------------------------------------
// delete_schedule
// ---------------------------------------------------------------------------

export const deleteScheduleTool: Tool = {
  name: "delete_schedule",
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
  deferred: true,
  triggerPhrases: [
    "elimina la rutina",
    "elimina el schedule",
    "borra la rutina",
    "delete schedule",
    "quita esa programación",
    "cancela la rutina",
  ],
  definition: {
    type: "function",
    function: {
      name: "delete_schedule",
      description: `Delete a recurring scheduled task by its schedule_id. Use list_schedules when it is among your tools to look up the IDs.

DO NOT USE WHEN:
- The user wants to pause a schedule or stop it for a while: this tool deletes the schedule for good, with no undo; the /rituales pausa command pauses it and keeps it resumable.
- The routine is a built-in ritual: this tool deletes only stored schedules and returns "not found" for any other id.
- A run of the schedule has already started and the user wants it stopped: deleting the schedule does not cancel a run in progress.
- The user wants to change a schedule (its text, cron, tools or delivery): use update_schedule when it is among your tools; it edits the schedule in place.`,
      parameters: {
        type: "object",
        properties: {
          schedule_id: {
            type: "string",
            description: "The schedule_id to delete.",
          },
        },
        required: ["schedule_id"],
      },
    },
  },
  requiresConfirmation: true,

  async execute(args: Record<string, unknown>): Promise<string> {
    const scheduleId = args.schedule_id as string;
    const schedule = getSchedule(scheduleId);
    if (schedule && declaresCheck(schedule)) {
      return refuse(
        `No borré «${schedule.name}»: tiene una comprobación declarada por el operador y borrarlo la perdería. Para cambiarlo usa update_schedule, que conserva la comprobación; no crees otro en su lugar. Para detenerlo, el operador usa /rituales pausa ${schedule.name}. Para borrarlo de verdad, el operador ejecuta en el servidor: ./mc-ctl schedule-delete ${scheduleId}`,
      );
    }
    // A background run removes only the schedule it came from (a one-time job
    // cleaning up after itself). One that cannot say where it came from
    // removes nothing.
    if (isBackgroundCaller()) {
      const ownId = currentExecutionContext()?.originScheduleId;
      if (!ownId || scheduleId !== ownId) {
        return refuse(
          "delete_schedule, desde una tarea en segundo plano (programada, ritual o automática), solo puede borrar el schedule al que pertenece esa tarea; cualquier otro se borra desde una conversación con el operador.",
        );
      }
    }
    const deleted = deleteSchedule(scheduleId);

    if (deleted) {
      // A schedule created or edited, then deleted in the same task: its
      // read-back is moot, not failed (R1 audit C1). The gate id comes from
      // the artifact key alone, so this withdraws update_schedule's gate too.
      withdrawReadbackGate(
        currentRunTaskId() ?? attributedTaskId(),
        "schedule_task",
        `schedule:${scheduleId}`,
        "deleted in the same task",
      );
      return JSON.stringify({
        success: true,
        message: `Schedule ${scheduleId} deleted.`,
      });
    }
    return JSON.stringify({
      error: `Schedule ${scheduleId} not found.`,
    });
  },
};
