/**
 * Signal Intelligence ritual task template.
 *
 * Runs at 6:08 AM daily, before the morning briefing (7:08 AM).
 * Scans multiple sources for relevant signals, scores them by relevance
 * to active projects and interests, and emails a structured digest.
 *
 * Inspired by DevPulse signal intelligence architecture:
 * - Collection is mechanical (web_search, rss_read, exa_search)
 * - Scoring uses relevance × risk multiplier
 * - Synthesis uses the fast runner (sequential tool chain)
 *
 * The digest is delivered by email and recorded in ritual_deliveries only;
 * it is not stored as a user fact.
 */

import type { TaskSubmission } from "../dispatch/dispatcher.js";
import { operatorMail, operatorMailConfigured, operatorName } from "./operator-contact.js";

export function createSignalIntelligence(
  dateLabel: string,
  movesBlock = "",
): TaskSubmission {
  return {
    title: `Signal intelligence — ${dateLabel}`,
    description: `You are Jarvis, ${operatorName("the operator")}'s strategic intelligence analyst. Execute the daily signal intelligence scan.

## Objective

Scan the web for signals relevant to ${operatorName("the operator")}'s active projects and interests.
Email a structured digest.${movesBlock}

## Step 0: Check the Intelligence Depot first

Call intel_query with hours=24 to get signals already collected by the depot (earthquakes, weather alerts, FX rates, crypto prices, geopolitical articles, cyber vulnerabilities, breaking news). Also call intel_alert_history with hours=24 for any FLASH/PRIORITY alerts. Use depot data as your PRIMARY signal source; the seven searches in Step 2 run every time, in addition to the depot.

## Step 1: Gather context

Call user_fact_list to retrieve:
- Active projects (category "projects") — these define what's relevant

## Step 2: Collect signals (7 searches, run every one — supplement depot data)

Run all seven searches below; they cover different signal types:

### A. Industry & tech trends
Use exa_search with category "news" and start_published_date set to yesterday's date (${dateLabel} minus 1 day):
1. "AI agents autonomous systems production deployment" (include_text: true)
2. "LLM tool calling function calling improvements" (include_text: true)

### B. Project-relevant signals
Use web_search for these three project areas:
3. CRM: "AI CRM WhatsApp business automation 2026"
4. Media/advertising: "programmatic advertising Mexico media sales trends"
5. Voice AI: "voice AI phone agents real-time conversation"
Adapt their wording to what you find in user_fact_list.

### C. Competitive intelligence
Use exa_search with category "company":
6. "AI agent orchestrator platform startup" (competitors to agent-controller)
7. "WhatsApp CRM AI Latin America" (competitors to CRM-Azteca)

## Step 3: Score and filter

For each signal found, assess:
- **Relevance** (0-10): How directly does this relate to an active project or interest?
- **Risk level**: CRITICAL (immediate action needed), HIGH (this week), MEDIUM (monitor), LOW (informational)
- **Risk multiplier**: CRITICAL=2.0, HIGH=1.5, MEDIUM=1.0, LOW=0.5
- **Priority score** = relevance × risk_multiplier

Keep only signals with priority score >= 5.0. Aim for 5-10 top signals.

## Step 4: Send digest via email

Send the digest via gmail_send to ${operatorMail()} with subject "🔍 Señales del día — ${dateLabel}".

Format the email body in Spanish:

**Señales de Inteligencia — ${dateLabel}**

🔴 **Señales Críticas** (acción inmediata)
- [signal title] — [summary] | Relevancia: X/10
  → Acción: [suggested action]
  → Fuente: [url]

🟠 **Señales Altas** (esta semana)
- ...

🟡 **Señales Medias** (monitorear)
- ...

📊 **Meta**: X fuentes escaneadas, Y señales encontradas, Z retenidas.

IMPORTANT:
- Do NOT fabricate signals. Every signal must come from an actual search result.
- If a search returns no useful results, leave it out of the digest. Quality over quantity.
- Prefer actionable intelligence over general news.
- Do NOT write to the journal.`,
    agentType: "fast",
    tools: [
      "user_fact_list",
      "web_search",
      "web_read",
      "exa_search",
      "rss_read",
      ...(operatorMailConfigured() ? ["gmail_send"] : []),
      "memory_search",
      "intel_query",
      "intel_alert_history",
    ],
    // Without an operator address the text says to send no mail, so the
    // mail tool is neither offered (above) nor required.
    requiredTools: operatorMailConfigured() ? ["exa_search", "gmail_send"] : ["exa_search"],
  };
}
