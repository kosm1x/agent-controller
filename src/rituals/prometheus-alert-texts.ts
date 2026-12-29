/**
 * Spanish texts of the system alerts, keyed by the rule name in
 * monitoring/alerts.yml. The reader is the operator, on a phone, and not a
 * programmer. prometheus-alert-texts.test.ts keeps the table and the rule file
 * in step, both ways.
 *
 * Per rule:
 * - `what`: what is happening;
 * - `todo`: ONE sentence that says what to do, or that nothing is needed; work
 *   on the server is named as such, with when it is due, and without commands,
 *   paths or internal names. "Si dura más de…" also reads right in a reminder;
 * - `resolved`: the problem that ended, as a phrase under the "resolved" header
 *   (a rule can also stop firing because its data went away, so it does not
 *   claim how it ended).
 *
 * `{label}` in `what` and `resolved` is replaced by that label of the alert,
 * `{value}` by its live number written by `value`. `{ritual_id}` shows the title
 * the routines list in the chat shows. Channels escape on send
 * (messaging/formatter.ts), so nothing is escaped here.
 */
import { rituals } from "./config.js";

interface AlertText {
  what: string;
  todo: string;
  resolved: string;
  value?: (v: number) => string;
}

const NO_DATA = "(sin dato)";

const ritualTitle = (id: string): string =>
  rituals.find((r) => r.id === id)?.title ?? id;

/** Four significant digits, as the rule file's humanizePercentage writes it. */
const percent = (ratio: number): string =>
  `${Number((ratio * 100).toPrecision(4))}%`;
const whole = (v: number): string => v.toFixed(0);
const oneDecimal = (v: number): string => v.toFixed(1);

export const ALERT_TEXTS: Readonly<Record<string, AlertText>> = {
  // --- the server ---
  HighCPU: {
    what: "El procesador del servidor lleva más de 5 minutos por arriba del 80%.",
    todo: "Si dura más de una hora, hay que revisar en el servidor qué lo está ocupando.",
    resolved: "Procesador del servidor por arriba del 80%",
  },
  CriticalCPU: {
    what: "El procesador del servidor lleva más de 10 minutos casi al tope (más del 95%); Jarvis puede tardar en responder.",
    todo: "Si dura más de media hora, hay que revisar en el servidor qué lo está ocupando.",
    resolved: "Procesador del servidor casi al tope (más del 95%)",
  },
  LowMemory: {
    what: "Al servidor le quedan menos de 500 MB de memoria disponible.",
    todo: "Si dura más de una hora, hay que revisar en el servidor qué la está ocupando.",
    resolved: "Poca memoria en el servidor (menos de 500 MB disponibles)",
  },
  CriticalMemory: {
    what: "Al servidor le quedan menos de 200 MB de memoria disponible; algún programa podría cerrarse solo.",
    todo: "Si dura más de 15 minutos, hay que revisar en el servidor qué la está ocupando.",
    resolved: "Memoria del servidor casi agotada (menos de 200 MB disponibles)",
  },
  HighDiskUsage: {
    what: "El disco del servidor está a más del 85% de su capacidad.",
    todo: "No es urgente, pero hay que liberar espacio en el servidor esta semana.",
    resolved: "Disco del servidor a más del 85%",
  },
  CriticalDiskUsage: {
    what: "El disco del servidor está a más del 95% y está por llenarse.",
    todo: "Hay que liberar espacio en el servidor hoy mismo.",
    resolved: "Disco del servidor a más del 95%",
  },
  HighLoadAverage: {
    what: "El servidor lleva más de 10 minutos con más trabajo del que puede atender a la vez (carga mayor a 8).",
    todo: "Si dura más de una hora, hay que revisar en el servidor qué lo está ocupando.",
    resolved: "Servidor con demasiado trabajo a la vez (carga mayor a 8)",
  },
  HighSwapUsage: {
    what: "El servidor está corto de memoria: le queda menos del 15% disponible y ya usa más de la mitad de la memoria de reserva.",
    todo: "Si dura más de una hora, hay que revisar en el servidor qué la está ocupando.",
    resolved: "Servidor corto de memoria (menos del 15% disponible)",
  },
  HighStealTime: {
    what: "El servidor pierde más del 20% de su procesador porque el equipo del proveedor está saturado.",
    todo: "Si dura más de un día, hay que revisarlo en el servidor y reclamarlo al proveedor.",
    resolved: "Procesador del servidor frenado por el proveedor (más del 20%)",
  },

  // --- Jarvis ---
  MCHighMemory: {
    what: "Jarvis lleva más de 10 minutos usando más de 500 MB de memoria.",
    todo: "Si dura más de un día, hay que revisarlo en el servidor.",
    resolved: "Jarvis usando más de 500 MB de memoria",
  },
  MCEventLoopLag: {
    what: "Jarvis lleva más de 5 minutos trabajando con lentitud (pausas de más de medio segundo).",
    todo: "Si dura más de una hora, hay que revisarlo en el servidor.",
    resolved: "Jarvis trabajando con lentitud",
  },
  MCEventLoopBlock: {
    what: "Jarvis se quedó trabado {value} s en algún momento de los últimos 10 minutos.",
    todo: "No hace falta nada, se recupera solo; pero si llega varias veces en un día, hay que revisarlo en el servidor.",
    resolved: "Jarvis trabado por un momento (último dato: {value} s)",
    value: oneDecimal,
  },
  MCTelegramPollStalled: {
    what: "Jarvis lleva {value} s sin poder recibir mensajes de Telegram.",
    todo: "Tus mensajes pueden tardar en llegarle; si dura más de una hora, hay que revisarlo en el servidor.",
    resolved: "Jarvis sin recibir mensajes de Telegram (último dato: {value} s)",
    value: whole,
  },
  MCStuckTasks: {
    what: "Jarvis lleva más de 30 minutos seguidos con tareas en curso.",
    todo: "Puede ser un trabajo largo; si dura más de dos horas, hay que revisar en el servidor si algo se atoró.",
    resolved: "Tareas de Jarvis en curso por más de 30 minutos",
  },
  KbReindexDrift: {
    what: "Desde hace más de 2 horas hay más de 10 archivos de la base de conocimiento de Jarvis sin registrar.",
    todo: "Si dura más de un día, hay que revisarlo en el servidor.",
    resolved: "Archivos de la base de conocimiento sin registrar (más de 10)",
  },
  RetainOutcomeConcerns: {
    what: "Más del 35% de los resultados que Jarvis guardó en su memoria en los últimos 7 días quedaron marcados con problemas.",
    todo: "No es urgente, pero si dura más de una semana, hay que revisar esa memoria en el servidor.",
    resolved: "Demasiados resultados con problemas en la memoria de Jarvis (más del 35%)",
  },
  MCRitualLoopStale: {
    what: "La rutina diaria «{ritual_id}» lleva más de 26 horas sin completarse bien.",
    todo: "Mira la lista de rutinas de este chat: si la pausaste tú no hace falta nada, aunque este aviso se repetirá algunos días; si no está en pausa, hay que revisarla hoy en el servidor.",
    resolved: "Rutina diaria «{ritual_id}» sin completarse en más de 26 horas",
  },
  MCScrapeDown: {
    what: "El monitoreo lleva más de 3 minutos sin poder leer los datos de Jarvis.",
    todo: "Mientras tanto no puede llegar casi ninguna otra alerta sobre Jarvis; si dura más de una hora, hay que revisarlo en el servidor.",
    resolved: "Monitoreo sin datos de Jarvis",
  },
  BudgetDailyHigh: {
    what: "El gasto de Jarvis de hoy lleva más de una hora por arriba del 80% del límite diario.",
    todo: "Si hoy no le pediste más trabajo de lo normal, hay que revisar hoy mismo en el servidor en qué se está gastando.",
    resolved: "Gasto diario de Jarvis por arriba del 80% del límite",
  },
  BudgetHourlySpike: {
    what: "El gasto de Jarvis en esta hora lleva más de 10 minutos por arriba del 95% del límite por hora.",
    todo: "Si dura más de una hora o se repite hoy, hay que revisar en el servidor si una tarea se está repitiendo sin parar.",
    resolved: "Gasto por hora de Jarvis por arriba del 95% del límite",
  },
  MCProviderFailing: {
    what: "El proveedor de modelos {provider} solo responde bien {value} de las llamadas (últimos 10 minutos).",
    todo: "Si dura más de una hora, hay que revisarlo en el servidor.",
    resolved: "Proveedor de modelos {provider} con fallas (último dato: {value} de llamadas bien)",
    value: percent,
  },
  MCToolCallsFailing: {
    what: "A Jarvis le están fallando sus herramientas: {value} de los usos en los últimos 30 minutos.",
    todo: "Si dura más de una hora, hay que revisar en el servidor cuáles fallan.",
    resolved: "Herramientas de Jarvis con fallas (último dato: {value} de los usos)",
    value: percent,
  },
  MCApiWrongKey: {
    what: "Alguien o algún programa intentó entrar a Jarvis con una clave equivocada en los últimos 15 minutos, y fue rechazado.",
    todo: "Hay que revisar hoy en el servidor si es un programa propio con una clave vieja y, si no lo es, cambiar la clave.",
    resolved: "Intentos de entrar a Jarvis con una clave equivocada",
  },
  MCApiRefusalBurst: {
    what: "Jarvis rechazó {value} solicitudes sin clave o por exceso en los últimos 15 minutos.",
    todo: "Hay que revisar hoy en el servidor si vienen de un programa propio o de alguien de fuera.",
    resolved: "Muchas solicitudes rechazadas por Jarvis (último dato: {value})",
    value: whole,
  },
  MCOutboundSendFailing: {
    what: "Los mensajes que Jarvis manda por su cuenta por {channel} están fallando: en la última hora no salió ninguno.",
    todo: "Si dura más de dos horas, hay que revisar en el servidor la conexión de ese canal.",
    resolved: "Mensajes de Jarvis fallando por {channel}",
  },
  MCOutboundSendQueued: {
    what: "Los mensajes que Jarvis manda por {channel} están en espera: en la última hora no salió ninguno.",
    todo: "Deberían salir cuando el canal se reconecte, pero se pierden si Jarvis se reinicia antes; si dura más de dos horas, hay que revisar en el servidor la conexión de ese canal.",
    resolved: "Mensajes de Jarvis en espera por {channel}",
  },

  // --- the monitoring itself ---
  NodeExporterDown: {
    what: "El monitoreo lleva más de 5 minutos sin datos del servidor: no puede avisar si falta procesador, memoria o disco.",
    todo: "Si dura más de una hora, hay que revisarlo en el servidor.",
    resolved: "Monitoreo sin datos del servidor (procesador, memoria y disco)",
  },
  PostgresExporterDown: {
    what: "El monitoreo lleva más de 5 minutos sin datos de la base de datos: no puede avisar si tiene problemas.",
    todo: "Si dura más de una hora, hay que revisarlo en el servidor.",
    resolved: "Monitoreo sin datos de la base de datos",
  },

  // --- the salons' WhatsApp service ---
  SalonWhatsAppLoggedOut: {
    what: "El WhatsApp del salón {salon_id} lleva más de una hora con la sesión cerrada.",
    todo: "No se arregla solo: hay que volver a vincularlo hoy mismo.",
    resolved: "WhatsApp del salón {salon_id} con la sesión cerrada",
  },
  SalonWhatsAppDisconnected: {
    what: "El WhatsApp del salón {salon_id} lleva más de 24 horas desconectado.",
    todo: "Ya no se arregló solo: hay que revisarlo hoy mismo en el servidor, y quizá volver a vincularlo.",
    resolved: "WhatsApp del salón {salon_id} desconectado",
  },
  SalonesWaScrapeDown: {
    what: "El monitoreo lleva más de 10 minutos sin poder leer los datos del WhatsApp de los salones; puede que el servicio esté caído.",
    todo: "Si dura más de una hora, hay que revisarlo en el servidor.",
    resolved: "Monitoreo sin datos del WhatsApp de los salones",
  },
};

/** Added to a rule that has no entry above yet. */
const UNKNOWN_RULE_TODO =
  "Esta alerta aún no tiene explicación en español; si dura más de una hora, hay que revisarla en el servidor.";

/**
 * The texts to send for one alert. `fallback` is the rule's own text; it is
 * what goes out for a rule that is not in the table.
 */
export function spanishAlertText(
  labels: Record<string, string>,
  value: string | undefined,
  fallback: string,
): { summary: string; resolvedText: string } {
  const name = labels.alertname ?? "";
  if (!Object.hasOwn(ALERT_TEXTS, name)) {
    return {
      summary: `${fallback}\n→ ${UNKNOWN_RULE_TODO}`,
      resolvedText: fallback,
    };
  }
  const text = ALERT_TEXTS[name];
  const num = Number.parseFloat(value ?? "");
  const shown =
    text.value && Number.isFinite(num) ? text.value(num) : NO_DATA;
  const fill = (s: string): string =>
    s.replace(/\{(\w+)\}/g, (_m, key: string) => {
      if (key === "value") return shown;
      const label = labels[key] || NO_DATA;
      return key === "ritual_id" ? ritualTitle(label) : label;
    });
  return {
    summary: `${fill(text.what)}\n→ ${text.todo}`,
    resolvedText: fill(text.resolved),
  };
}
