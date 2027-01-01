/**
 * Alert delivery — formats and sends pending alerts via Telegram.
 *
 * FLASH + PRIORITY → immediate Telegram broadcast.
 * ROUTINE → stored only (consumed by morning briefing digest).
 *
 * The chat text is Spanish, built here from the stored English row, which is
 * never rewritten. With the world-alerts switch off nothing is sent and the
 * waiting alerts are retired.
 */

import {
  getUndeliveredAlerts,
  markDelivered,
  skipPendingAlerts,
  type AlertTier,
} from "./alert-router.js";
import { alertTextEs } from "./alert-text-es.js";
import { worldAlertsOn } from "../rituals/ritual-controls.js";
import { errMsg } from "../lib/err-msg.js";

/**
 * Deliver pending FLASH and PRIORITY alerts via the provided broadcast function.
 * Returns the number of alerts delivered.
 */
export async function deliverPendingAlerts(
  broadcastFn: (text: string) => Promise<void>,
): Promise<number> {
  const tiers: AlertTier[] = ["FLASH", "PRIORITY"];
  let delivered = 0;

  for (const tier of tiers) {
    // Read per tier: the switch can go off while the first message is sent.
    if (!worldAlertsOn()) {
      skipPendingAlerts();
      break;
    }
    const alerts = getUndeliveredAlerts(tier);
    if (alerts.length === 0) continue;

    // Batch alerts of same tier into one message
    const lines: string[] = [];
    const tierLabel = tier === "FLASH" ? "🚨 Alerta urgente" : "⚠️ Alerta prioritaria";
    lines.push(`<b>${tierLabel} — Eventos del mundo</b>\n`);

    for (const alert of alerts) {
      const es = alertTextEs(alert.title, alert.body);
      lines.push(es ? es.title : alert.title);
      if (es) {
        lines.push(`<i>${es.body}</i>`); // whole: a cut could drop a number
      } else if (alert.body) {
        lines.push(`<i>${truncate(alert.body, 200)}</i>`);
      }
      lines.push("");
    }

    try {
      await broadcastFn(lines.join("\n"));

      // Mark all as delivered
      for (const alert of alerts) {
        markDelivered(alert.id, "telegram");
        delivered++;
      }
    } catch (err) {
      console.warn(
        `[intel-delivery] Failed to deliver ${tier} alerts:`,
        errMsg(err),
      );
    }
  }

  return delivered;
}

function truncate(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) + "..." : text;
}
