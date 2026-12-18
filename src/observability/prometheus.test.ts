/**
 * Outcome counter tests (W8 audit fix, queue #7 part 3, 2026-05-07).
 *
 * Reads the prom-client registry directly via `getSingleMetric()` rather
 * than mocking — these helpers are pure-ish and the registry lookup is
 * deterministic per-process. We reset the metric values between cases.
 */

import { describe, it, expect, beforeEach, afterAll } from "vitest";
import client from "prom-client";
import {
  _resetRitualHeartbeats,
  getRitualStaleness,
  recordMemoryInjection,
  recordPromptSectionDropped,
  recordRecallOutcomes,
  recordRetainOutcome,
  recordRitualSuccess,
  recordSkillRun,
  recordSwarmSubtaskRetry,
  recordTelegramInboundLag,
  recordTelegramPollFailure,
  recordTelegramPollSuccess,
} from "./prometheus.js";
import { recordOutboundSend, recordToolExecution } from "./outcome-counters.js";

// W3-R2 audit fix (round-2 2026-05-07): protect the prom-client registry
// from cross-test leakage. If a parallel test file imports prometheus.ts
// after this one runs, the counters would carry over their accumulated
// values. resetMetrics() zeros all counters owned by the registry.
afterAll(() => {
  client.register.resetMetrics();
});

function getCounterValue(name: string, labels: Record<string, string>): number {
  const metric = client.register.getSingleMetric(name);
  if (!metric) return 0;
  const data = (
    metric as unknown as {
      hashMap: Record<
        string,
        { value: number; labels: Record<string, string> }
      >;
    }
  ).hashMap;
  for (const entry of Object.values(data)) {
    let match = true;
    for (const k of Object.keys(labels)) {
      if (entry.labels[k] !== labels[k]) {
        match = false;
        break;
      }
    }
    if (match) return entry.value;
  }
  return 0;
}

describe("recordRetainOutcome", () => {
  beforeEach(() => {
    const m = client.register.getSingleMetric("mc_retain_outcome_total");
    if (m) (m as client.Counter).reset();
  });

  it("extracts outcome:success from tags and increments matching counter", () => {
    recordRetainOutcome("mc-jarvis", ["telegram", "outcome:success"]);
    expect(
      getCounterValue("mc_retain_outcome_total", {
        outcome: "success",
        bank: "mc-jarvis",
      }),
    ).toBe(1);
  });

  it("first outcome:* match wins on multi-tag arrays", () => {
    // ["outcome:concerns", "outcome:success"] → concerns
    recordRetainOutcome("mc-jarvis", ["outcome:concerns", "outcome:success"]);
    expect(
      getCounterValue("mc_retain_outcome_total", {
        outcome: "concerns",
        bank: "mc-jarvis",
      }),
    ).toBe(1);
    expect(
      getCounterValue("mc_retain_outcome_total", {
        outcome: "success",
        bank: "mc-jarvis",
      }),
    ).toBe(0);
  });

  it("tags=undefined → outcome:unknown", () => {
    recordRetainOutcome("mc-operational", undefined);
    expect(
      getCounterValue("mc_retain_outcome_total", {
        outcome: "unknown",
        bank: "mc-operational",
      }),
    ).toBe(1);
  });

  it("no outcome:* tag → outcome:unknown", () => {
    recordRetainOutcome("mc-jarvis", ["telegram", "conversation"]);
    expect(
      getCounterValue("mc_retain_outcome_total", {
        outcome: "unknown",
        bank: "mc-jarvis",
      }),
    ).toBe(1);
  });

  it("unknown bank label folds to 'unknown' (W4 cardinality guard)", () => {
    recordRetainOutcome("mc-typo-fake-bank", ["outcome:success"]);
    expect(
      getCounterValue("mc_retain_outcome_total", {
        outcome: "success",
        bank: "unknown",
      }),
    ).toBe(1);
  });
});

describe("recordRecallOutcomes", () => {
  beforeEach(() => {
    const m = client.register.getSingleMetric("mc_recall_outcome_total");
    if (m) (m as client.Counter).reset();
  });

  it("increments by per-class count from breakdown", () => {
    recordRecallOutcomes("mc-jarvis", {
      success: 3,
      concerns: 1,
      failed: 0,
      unknown: 2,
    });
    expect(
      getCounterValue("mc_recall_outcome_total", {
        outcome: "success",
        bank: "mc-jarvis",
      }),
    ).toBe(3);
    expect(
      getCounterValue("mc_recall_outcome_total", {
        outcome: "concerns",
        bank: "mc-jarvis",
      }),
    ).toBe(1);
    expect(
      getCounterValue("mc_recall_outcome_total", {
        outcome: "failed",
        bank: "mc-jarvis",
      }),
    ).toBe(0);
    expect(
      getCounterValue("mc_recall_outcome_total", {
        outcome: "unknown",
        bank: "mc-jarvis",
      }),
    ).toBe(2);
  });

  it("zero-only breakdown produces no increments", () => {
    recordRecallOutcomes("mc-operational", {
      success: 0,
      concerns: 0,
      failed: 0,
      unknown: 0,
    });
    for (const outcome of ["success", "concerns", "failed", "unknown"]) {
      expect(
        getCounterValue("mc_recall_outcome_total", {
          outcome,
          bank: "mc-operational",
        }),
      ).toBe(0);
    }
  });
});

// ---------------------------------------------------------------------------
// recordSwarmSubtaskRetry — queue #231 + qa-audit W1 fold (2026-05-23)
// W1 caught that unknown labels collapsed to a real bucket (`skipped_terminal`
// for unknown decisions) which silently masked call-site typos. The fix
// promotes unknown labels to a distinguished `unknown_label` sentinel that
// no legitimate caller produces — so a future typo shows up in dashboards
// as its own bucket instead of mixing with a real one. These tests pin it.
// ---------------------------------------------------------------------------

describe("recordSwarmSubtaskRetry", () => {
  beforeEach(() => {
    const m = client.register.getSingleMetric("mc_swarm_subtask_retry_total");
    if (m) (m as client.Counter).reset();
  });

  it("records known labels verbatim", () => {
    recordSwarmSubtaskRetry({
      decision: "retried",
      reason: "provider_transient",
      recoveryMode: "plain",
    });
    expect(
      getCounterValue("mc_swarm_subtask_retry_total", {
        decision: "retried",
        reason: "provider_transient",
        recovery_mode: "plain",
      }),
    ).toBe(1);
  });

  it("records shadow_skipped + hallucination labels (preserved per W3 fold)", () => {
    recordSwarmSubtaskRetry({
      decision: "shadow_skipped",
      reason: "hallucination",
      recoveryMode: "hallucination",
    });
    expect(
      getCounterValue("mc_swarm_subtask_retry_total", {
        decision: "shadow_skipped",
        reason: "hallucination",
        recovery_mode: "hallucination",
      }),
    ).toBe(1);
  });

  it("collapses an UNKNOWN decision label to 'unknown_label' (NOT a real bucket like 'skipped_terminal')", () => {
    // W1 pin: a future typo at the call site (e.g. "skipped_taint" instead
    // of "skipped_side_effect") must land in its own bucket so the bug is
    // visible, not silently mixed with real skipped_terminal events.
    recordSwarmSubtaskRetry({
      decision: "skipped_taint", // typo — not in KNOWN_RETRY_DECISIONS
      reason: "provider_transient",
      recoveryMode: "none",
    });
    expect(
      getCounterValue("mc_swarm_subtask_retry_total", {
        decision: "unknown_label",
        reason: "provider_transient",
        recovery_mode: "none",
      }),
    ).toBe(1);
    // And the real 'skipped_terminal' bucket stays empty.
    expect(
      getCounterValue("mc_swarm_subtask_retry_total", {
        decision: "skipped_terminal",
        reason: "provider_transient",
        recovery_mode: "none",
      }),
    ).toBe(0);
  });

  it("collapses an UNKNOWN reason to 'unknown_label' (NOT 'unknown_failure')", () => {
    // unknown_failure is a real classifier output for empty/unparseable
    // errors. Conflating dashboard typos with that bucket would mask both.
    recordSwarmSubtaskRetry({
      decision: "retried",
      reason: "providr_trnsient", // typo
      recoveryMode: "plain",
    });
    expect(
      getCounterValue("mc_swarm_subtask_retry_total", {
        decision: "retried",
        reason: "unknown_label",
        recovery_mode: "plain",
      }),
    ).toBe(1);
  });

  it("collapses an UNKNOWN recoveryMode to 'unknown_label' (NOT 'none')", () => {
    recordSwarmSubtaskRetry({
      decision: "retried",
      reason: "provider_transient",
      recoveryMode: "fancy_new_mode", // typo / forward-ref
    });
    expect(
      getCounterValue("mc_swarm_subtask_retry_total", {
        decision: "retried",
        reason: "provider_transient",
        recovery_mode: "unknown_label",
      }),
    ).toBe(1);
  });
});

// Queue #233 S5-P4-B1-R2: counter-increment regression for
// `mc_skills_run_total`. The counter has shipped live since v7.7 Spine 3
// Phase 4 but no test pinned the contract that recordSkillRun() actually
// bumps it. Without this, a future refactor (e.g. swapping in a typed
// wrapper, dropping prom-client, renaming the metric) could silently
// break the observation pipeline that mc-ctl + Grafana depend on.
describe("recordSkillRun", () => {
  beforeEach(() => {
    const m = client.register.getSingleMetric("mc_skills_run_total");
    if (m) (m as client.Counter).reset();
  });

  it("increments mc_skills_run_total{name, result='ok'} on a successful run", () => {
    recordSkillRun("my-skill", "ok");
    expect(
      getCounterValue("mc_skills_run_total", {
        name: "my-skill",
        result: "ok",
      }),
    ).toBe(1);
  });

  it("partitions by result class — repeated names with different results", () => {
    recordSkillRun("my-skill", "ok");
    recordSkillRun("my-skill", "ok");
    recordSkillRun("my-skill", "timeout");
    expect(
      getCounterValue("mc_skills_run_total", {
        name: "my-skill",
        result: "ok",
      }),
    ).toBe(2);
    expect(
      getCounterValue("mc_skills_run_total", {
        name: "my-skill",
        result: "timeout",
      }),
    ).toBe(1);
  });

  it("collapses an unknown result class into 'other'", () => {
    recordSkillRun("my-skill", "fancy_new_failure_mode");
    expect(
      getCounterValue("mc_skills_run_total", {
        name: "my-skill",
        result: "other",
      }),
    ).toBe(1);
  });

  it("clips absurdly long skill names to 64 chars (cardinality guard)", () => {
    const longName = "x".repeat(200);
    recordSkillRun(longName, "ok");
    expect(
      getCounterValue("mc_skills_run_total", {
        name: "x".repeat(64),
        result: "ok",
      }),
    ).toBe(1);
  });

  // Defensive: dispatcher never calls with "" (NAME_RE enforces ≥1 char
  // in frontmatter), but pinning the cardinality-guard contract for
  // future call sites that may bypass NAME_RE.
  it("does not crash on empty-string name (cardinality guard)", () => {
    recordSkillRun("", "ok");
    expect(
      getCounterValue("mc_skills_run_total", { name: "", result: "ok" }),
    ).toBe(1);
  });
});

// Lane C: ritual heartbeat gauge + /health staleness reporter. The gauge name
// `mc_ritual_last_success_timestamp` is a contract with monitoring/alerts.yml —
// these pin the unix-second stamp and the 1.5×-interval staleness rule.
const DAY_MS = 86_400_000;

describe("recordRitualSuccess / getRitualStaleness", () => {
  beforeEach(() => {
    _resetRitualHeartbeats();
  });

  it("stamps mc_ritual_last_success_timestamp in unix seconds", () => {
    const before = Math.floor(Date.now() / 1000);
    recordRitualSuccess("morning-briefing", DAY_MS);
    const v = getCounterValue("mc_ritual_last_success_timestamp", {
      ritual_id: "morning-briefing",
    });
    expect(v).toBeGreaterThanOrEqual(before);
    expect(v).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 1);
  });

  it("a fresh run is not stale and the report is healthy", () => {
    recordRitualSuccess("morning-briefing", DAY_MS);
    const report = getRitualStaleness();
    const entry = report.rituals.find(
      (r) => r.ritual_id === "morning-briefing",
    );
    expect(entry?.stale).toBe(false);
    expect(entry?.staleAfterSeconds).toBe(Math.round((DAY_MS * 1.5) / 1000));
    expect(report.healthy).toBe(true);
  });

  it("flags a ritual stale past 1.5x its interval → report unhealthy", () => {
    recordRitualSuccess("nightly-close", DAY_MS);
    const report = getRitualStaleness(Date.now() + 2 * DAY_MS); // 2d > 1.5d
    const entry = report.rituals.find((r) => r.ritual_id === "nightly-close");
    expect(entry?.stale).toBe(true);
    expect(report.healthy).toBe(false);
  });

  it("within 1.5x its interval is NOT stale (no weekend false-positive)", () => {
    recordRitualSuccess("signal-intelligence", DAY_MS);
    const report = getRitualStaleness(Date.now() + 1.2 * DAY_MS); // 1.2d < 1.5d
    const entry = report.rituals.find(
      (r) => r.ritual_id === "signal-intelligence",
    );
    expect(entry?.stale).toBe(false);
  });

  it("empty heartbeat map (fresh boot) reports healthy", () => {
    expect(getRitualStaleness()).toEqual({ healthy: true, rituals: [] });
  });
});

// Agent-memory 5-layer plan P0: memory-tax telemetry. Both helpers keep the
// label set CLOSED so a typo'd block/tier can never mint a new series.
describe("recordMemoryInjection / recordPromptSectionDropped", () => {
  beforeEach(() => {
    client.register.resetMetrics();
  });

  function histogramCount(block: string): number {
    const m = client.register.getSingleMetric("mc_memory_injection_tokens");
    const data = (m as unknown as { hashMap: Record<string, { count: number; labels: Record<string, string> }> }).hashMap;
    for (const e of Object.values(data)) if (e.labels.block === block) return e.count;
    return 0;
  }

  it("observes chars/4 as tokens under a known block label", () => {
    recordMemoryInjection("user_facts", 400);
    expect(histogramCount("user_facts")).toBe(1);
  });

  it("drops unknown blocks and non-positive sizes without minting a series", () => {
    recordMemoryInjection("not-a-block", 400);
    recordMemoryInjection("jme", 0);
    expect(histogramCount("not-a-block")).toBe(0);
    expect(histogramCount("jme")).toBe(0);
  });

  it("folds an unknown tier to 'unknown' and counts known tiers", () => {
    recordPromptSectionDropped("p4");
    recordPromptSectionDropped("p4");
    recordPromptSectionDropped("p9");
    expect(getCounterValue("mc_prompt_section_dropped_total", { tier: "p4" })).toBe(2);
    expect(getCounterValue("mc_prompt_section_dropped_total", { tier: "unknown" })).toBe(1);
    expect(getCounterValue("mc_prompt_section_dropped_total", { tier: "p9" })).toBe(0);
  });
});

// Queue 4ar (2026-10-27): the inbound-lag gauge must reach the scrape output.
describe("recordTelegramInboundLag", () => {
  it("sets mc_telegram_inbound_lag_seconds to the last inbound lag", async () => {
    recordTelegramInboundLag(12.5);
    expect(await client.register.metrics()).toContain(
      "mc_telegram_inbound_lag_seconds 12.5",
    );
  });

  it("exports the getUpdates last-success gauge and failure counter (2026-11-08)", async () => {
    recordTelegramPollSuccess(1700000000000);
    recordTelegramPollFailure("timeout");
    const out = await client.register.metrics();
    expect(out).toContain(
      "mc_telegram_poll_last_success_timestamp_seconds 1700000000",
    );
    expect(out).toContain('mc_telegram_poll_failures_total{kind="timeout"} 1');
  });
});

/** Every series of a counter as "label=value,…" → value, read synchronously. */
function seriesOf(name: string): Record<string, number> {
  const metric = client.register.getSingleMetric(name) as unknown as {
    hashMap: Record<string, { value: number; labels: Record<string, string> }>;
  };
  const out: Record<string, number> = {};
  for (const e of Object.values(metric.hashMap)) {
    const key = Object.keys(e.labels)
      .sort()
      .map((k) => `${k}=${e.labels[k]}`)
      .join(",");
    out[key] = e.value;
  }
  return out;
}

describe("recordToolExecution (mc_tool_executions_total)", () => {
  // Read while the file is collected, before any case runs or resets a metric.
  const atLoad = seriesOf("mc_tool_executions_total");

  it("every outcome series exists at 0 before any event", () => {
    expect(atLoad).toEqual({ "outcome=ok": 0, "outcome=error": 0, "outcome=thrown": 0 });
  });

  it("each outcome increments its own series only", () => {
    for (const outcome of ["ok", "error", "thrown"] as const) {
      const before = seriesOf("mc_tool_executions_total");
      recordToolExecution(outcome);
      const after = seriesOf("mc_tool_executions_total");
      for (const other of ["ok", "error", "thrown"]) {
        expect(after[`outcome=${other}`] ?? 0, `${outcome} → ${other}`).toBe(
          (before[`outcome=${other}`] ?? 0) + (other === outcome ? 1 : 0),
        );
      }
    }
  });
});

describe("recordOutboundSend (mc_outbound_sends_total)", () => {
  const atLoad = seriesOf("mc_outbound_sends_total");
  const key = (channel: string, outcome: string) => `channel=${channel},outcome=${outcome}`;
  const value = (channel: string, outcome: string) =>
    seriesOf("mc_outbound_sends_total")[key(channel, outcome)] ?? 0;

  it("every channel × outcome series exists at 0 before any event", () => {
    const expected: Record<string, number> = {};
    for (const c of ["whatsapp", "telegram", "email", "unknown"])
      for (const o of ["sent", "queued", "failed"]) expected[key(c, o)] = 0;
    expect(atLoad).toEqual(expected);
  });

  it("each outcome increments its own series only", () => {
    for (const outcome of ["sent", "queued", "failed"] as const) {
      const before = seriesOf("mc_outbound_sends_total");
      recordOutboundSend("telegram", outcome);
      const after = seriesOf("mc_outbound_sends_total");
      for (const k of Object.keys(after)) {
        expect(after[k], `${outcome} → ${k}`).toBe(
          (before[k] ?? 0) + (k === key("telegram", outcome) ? 1 : 0),
        );
      }
    }
  });

  it("email:<id> folds to email", () => {
    const before = value("email", "sent");
    recordOutboundSend("email:box-zz-1", "sent");
    expect(value("email", "sent")).toBe(before + 1);
    expect(Object.keys(seriesOf("mc_outbound_sends_total")).some((k) => k.includes("box-zz-1"))).toBe(false);
  });

  it("an unknown channel name folds to unknown", () => {
    const before = value("unknown", "failed");
    recordOutboundSend("pigeon-zz", "failed");
    expect(value("unknown", "failed")).toBe(before + 1);
    expect(Object.keys(seriesOf("mc_outbound_sends_total")).some((k) => k.includes("pigeon-zz"))).toBe(false);
  });
});
