/**
 * Confirmation gate on the Claude SDK path (2026-09-29): `wrapTool` — the MCP
 * bridge handler every SDK tool call runs through — applies the ONE
 * confirmation gate (task-executor.ts) before `toolRegistry.execute`.
 * Before this, the SDK path (`permissionMode: "dontAsk"`) never asked.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import promClient from "prom-client";

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  tool: (name: string, desc: string, shape: unknown, handler: unknown) => ({
    name,
    desc,
    shape,
    handler,
  }),
  createSdkMcpServer: (config: unknown) => ({ type: "mcp", config }),
  query: vi.fn(),
}));

const reg = vi.hoisted(() => ({
  tiers: {} as Record<string, "low" | "medium" | "high">,
  /** Registered names that carry the confirmation mark. */
  marked: new Set<string>(),
  execute: vi.fn(async (name: string) => JSON.stringify({ ok: true, name })),
}));
vi.mock("../tools/registry.js", async (importOriginal) => ({
  // The real failed-write recorder; its record is read back with takeWriteOutcome.
  recordFailedWrite: (
    await importOriginal<typeof import("../tools/registry.js")>()
  ).recordFailedWrite,
  toolRegistry: {
    get: () => undefined,
    has: (name: string) => name in reg.tiers,
    execute: reg.execute,
    getEffectiveRiskTier: (name: string) => reg.tiers[name] ?? "low",
    // Every registered name is read-only except the command tool; web_read is
    // the one registered name that takes outside content.
    annotationsOf: (name: string) =>
      name in reg.tiers
        ? {
            readOnlyHint: name !== "shell_exec",
            untrustedInputHint: name === "web_read",
            ...(reg.marked.has(name) ? { requiresConfirmation: true } : {}),
          }
        : undefined,
  },
}));

const emitTraceMock = vi.hoisted(() => vi.fn());
vi.mock("../observability/task-trace.js", () => ({
  emitTraceEvent: emitTraceMock,
}));
vi.mock("../lib/v8-4/stop-hook.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lib/v8-4/stop-hook.js")>()),
  makeGatesStopHook: () => null,
}));
vi.mock("../config.js", () => ({
  getConfig: () => ({ budgetEnabled: false, budgetEnforce: false }),
}));

// The outbound scrub, overridable per test (null = the real one) so a scrub
// failure inside wrapTool's catch can be driven.
const scrub = vi.hoisted(() => ({ throws: null as Error | null }));
vi.mock("./adapter.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./adapter.js")>();
  return {
    ...actual,
    scrubOutboundText: (text: string) => {
      if (scrub.throws) throw scrub.throws;
      return actual.scrubOutboundText(text);
    },
  };
});

import { query } from "@anthropic-ai/claude-agent-sdk";
import {
  wrapToolCached,
  queryClaudeSdk,
  PENDING_TURN_ENDED_ABORT_REASON,
  pendingSetListenerCount,
} from "./claude-sdk.js";
import { SecretScrubUnavailableError } from "./adapter.js";
import { providerMetrics } from "./adapter-openai.js";
import {
  TaskExecutionContext,
  currentExecutionContext,
  runWithExecutionContext,
  runnerExecutionContext,
  CONFIRMATION_LIST_MAX,
  type ConfirmationFacts,
} from "./execution-context.js";
import {
  enterRunToolContext,
  outsideRunToolContext,
  recordRunTool,
  type RunOrigin,
} from "../tools/rule-of-two.js";
import {
  NO_CONFIRM_CHANNEL_ERROR,
  NO_CONFIRM_IN_CHAT_ERROR,
  NO_CONFIRM_A2A_ERROR,
  noConfirmBackgroundScheduleError,
  undeclaredToolError,
  placeholderRefusalBeforeGate,
  createTaskExecutor,
  memoryStoreLimitRefusal,
} from "../tools/task-executor.js";
import {
  takeWriteOutcome,
  recordWriteOutcome,
  takeHiddenWriteFailures,
} from "../lib/v8-4/numbers.js";
import type { Tool } from "../tools/types.js";

const OPERATOR: RunOrigin = { source: "operator", threadId: "telegram:1" };

/** A one-call card (queue 4l shape: the first call's fields + `items`). */
const WP_DELETE_CARD = {
  toolName: "wp_delete",
  args: { id: 7 },
  items: [{ toolName: "wp_delete", args: { id: 7 } }],
};
const BACKGROUND: RunOrigin = { source: "background", threadId: "background" };

function makeTool(name: string): Tool {
  return {
    name,
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
    definition: {
      type: "function",
      function: {
        name,
        description: `${name} test tool`,
        parameters: { type: "object", properties: {} },
      },
    },
    execute: vi.fn(),
  };
}

type Handler = (
  args: Record<string, unknown>,
) => Promise<{ content: Array<{ type: string; text: string }> }>;

const tools = new Map<string, Tool>();
function call(name: string, args: Record<string, unknown> = {}) {
  let t = tools.get(name);
  if (!t) {
    t = makeTool(name);
    tools.set(name, t);
  }
  const wrapped = wrapToolCached(t) as unknown as { handler: Handler };
  return wrapped.handler(args).then((r) => r.content[0].text);
}

/** Run `fn` as a dispatcher run (origin) with `ctx` entered (or none). */
function inRun<T>(
  origin: RunOrigin,
  ctx: TaskExecutionContext | null,
  fn: () => Promise<T>,
): Promise<T> {
  return enterRunToolContext(
    ctx?.taskId ?? "task-x",
    () => (ctx ? runWithExecutionContext(ctx, fn) : fn()),
    origin,
  );
}

/** The fast runner's context on a router-tracked operator chat root. */
const fastChatRoot = (taskId: string) =>
  new TaskExecutionContext(taskId, true, {
    routerRoot: true,
    canAskOperator: true,
    chatOrigin: true,
  });

/** What the dispatcher enters around a runner (never asks by itself). */
const dispatcherCtx = (
  taskId: string,
  interactive: boolean,
  facts: ConfirmationFacts,
) => new TaskExecutionContext(taskId, interactive, facts);

beforeEach(() => {
  scrub.throws = null;
  reg.execute.mockClear();
  emitTraceMock.mockReset();
  reg.marked.clear();
  reg.tiers = {
    wp_delete: "high",
    gmail_send: "high",
    google_workspace_cli: "high",
    web_search: "low",
    kb_ingest_pdf_structured: "high",
  };
});

describe("wrapTool confirmation gate (claude-sdk path)", () => {
  it("runs a low-risk tool in an interactive chat run", async () => {
    const ctx = fastChatRoot("t-low");
    const text = await inRun(OPERATOR, ctx, () =>
      call("web_search", { q: "x" }),
    );
    expect(reg.execute).toHaveBeenCalledWith("web_search", { q: "x" });
    expect(JSON.parse(text)).toEqual({ ok: true, name: "web_search" });
    expect(ctx.getPendingConfirmation()).toBeNull();
  });

  it("does NOT execute a high-risk tool in an interactive chat run; stores the pending action", async () => {
    const ctx = fastChatRoot("t-chat");
    const text = await inRun(OPERATOR, ctx, () => call("wp_delete", { id: 7 }));
    expect(reg.execute).not.toHaveBeenCalled();
    const parsed = JSON.parse(text);
    expect(parsed.error).toBe("CONFIRMATION_REQUIRED");
    expect(parsed.tool).toBe("wp_delete");
    expect(parsed.message).toContain("NO se ejecutó");
    expect(ctx.getPendingConfirmation()).toEqual(WP_DELETE_CARD);
    expect(ctx.getGatedCalls()).toEqual(["wp_delete"]);
    expect(emitTraceMock).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: "t-chat",
        name: "tool.gated",
        tool: "wp_delete",
        attrs: { decision: "confirmation_required", origin: "operator" },
      }),
    );
  });

  // Combined audit 2026-10-03 (should-fix 3): the registry refuses a call
  // carrying a rendered placeholder; asking first showed a card the operator
  // approved for nothing.
  it("a high-risk call carrying a rendered placeholder is refused BEFORE any card", async () => {
    const ctx = fastChatRoot("t-ph");
    const ph = "[oculto · úsalo por nombre: $SECRET_DEMO_X en shell_exec, {{SECRET_DEMO_X}} en http_fetch/navegador]";
    const text = await inRun(OPERATOR, ctx, () =>
      call("gmail_send", { to: "user27@example.com", body: `clave: ${ph}` }),
    );
    expect(reg.execute).not.toHaveBeenCalled();
    const parsed = JSON.parse(text);
    expect(parsed.error).toMatch(/^No ejecuté gmail_send: los argumentos contienen un dato oculto/);
    expect(ctx.getPendingConfirmation()).toBeNull();
    // SF-C (2026-10-03): it never ran, so it is recorded as gated — the
    // fast runner's withoutGated drops it from "Herramientas YA ejecutadas",
    // the run output and telemetry.
    expect(ctx.getGatedCalls()).toEqual(["gmail_send"]);
    expect(emitTraceMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ name: "tool.gated" }),
    );
    expect(emitTraceMock).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: "t-ph",
        name: "tool.secret_ref_refused",
        tool: "gmail_send",
        attrs: { tool: "gmail_send", reason: "rendered_placeholder", stage: "pre_gate" },
      }),
    );
    // The same call without the placeholder still asks.
    const ok = await inRun(OPERATOR, fastChatRoot("t-ph2"), () =>
      call("gmail_send", { to: "user27@example.com", body: "hola" }),
    );
    expect(JSON.parse(ok).error).toBe("CONFIRMATION_REQUIRED");
  });

  // Queue 4l (ruling a): two gated calls in one response produced two cards
  // and two full re-reads; the second now joins the first card.
  it("4l: a second gated call is QUEUED on the same card — not executed, no abort, traced queued_with_pending", async () => {
    const ctx = fastChatRoot("t-two");
    await inRun(OPERATOR, ctx, () => call("wp_delete", { id: 7 }));
    const second = await inRun(OPERATOR, ctx, () =>
      call("gmail_send", { to: "user27@example.com" }),
    );
    expect(reg.execute).not.toHaveBeenCalled();
    const parsed = JSON.parse(second);
    expect(parsed.error).toBe("CONFIRMATION_REQUIRED");
    expect(parsed.tool).toBe("gmail_send");
    expect(parsed.message).toContain("NO se ejecutó");
    expect(parsed.message).toContain("No la reintentes");
    expect(parsed.message).toContain("(2 en total)");
    expect(ctx.getPendingConfirmation()).toEqual({
      toolName: "wp_delete",
      args: { id: 7 },
      items: [
        { toolName: "wp_delete", args: { id: 7 } },
        { toolName: "gmail_send", args: { to: "user27@example.com" } },
      ],
    });
    expect(ctx.getGatedCalls()).toEqual(["wp_delete", "gmail_send"]);
    expect(emitTraceMock).toHaveBeenLastCalledWith({
      taskId: "t-two",
      name: "tool.gated",
      tool: "gmail_send",
      attrs: { decision: "queued_with_pending", origin: "operator" },
    });
  });

  it("after an outside read an outward call asks unexecuted with the reason on its row; in the dispatcher's context it runs with no row", async () => {
    reg.tiers.web_read = "low";
    reg.tiers.gdocs_replace = "low";
    const ctx = fastChatRoot("t-out");
    const text = await inRun(OPERATOR, ctx, () => {
      recordRunTool("web_read");
      return call("gdocs_replace", { document_id: "doc-1", text: "plain words" });
    });
    expect(JSON.parse(text).error).toBe("CONFIRMATION_REQUIRED");
    expect(reg.execute).not.toHaveBeenCalled();
    expect(ctx.getPendingConfirmation()?.toolName).toBe("gdocs_replace");
    expect(emitTraceMock).toHaveBeenLastCalledWith({
      taskId: "t-out",
      name: "tool.gated",
      tool: "gdocs_replace",
      attrs: {
        decision: "confirmation_required",
        origin: "operator",
        reason: "outside_read",
      },
    });
    // The dispatcher's chat context cannot ask: the same call runs, no row.
    emitTraceMock.mockReset();
    const run = await inRun(
      OPERATOR,
      dispatcherCtx("t-out-d", true, { chatOrigin: true }),
      () => {
        recordRunTool("web_read");
        return call("gdocs_replace", { document_id: "doc-1" });
      },
    );
    expect(JSON.parse(run)).toEqual({ ok: true, name: "gdocs_replace" });
    expect(emitTraceMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ name: "tool.gated" }),
    );
  });

  it("after an outside read a push in a chat run that cannot ask is refused unexecuted, with the reason on its row", async () => {
    reg.tiers.web_read = "low";
    reg.tiers.git_push = "low";
    const ctx = dispatcherCtx("t-push", true, { chatOrigin: true });
    const text = await inRun(OPERATOR, ctx, () => {
      recordRunTool("web_read");
      return call("git_push", { remote: "origin" });
    });
    expect(JSON.parse(text)).toEqual({ error: NO_CONFIRM_IN_CHAT_ERROR });
    expect(reg.execute).not.toHaveBeenCalled();
    expect(ctx.getPendingConfirmation()).toBeNull();
    expect(emitTraceMock).toHaveBeenLastCalledWith({
      taskId: "t-push",
      name: "tool.gated",
      tool: "git_push",
      attrs: {
        decision: "refused_cannot_ask",
        origin: "operator",
        reason: "outside_read",
      },
    });
  });

  it("with no execution context a push is refused after an outside read and runs without one", async () => {
    reg.tiers.web_read = "low";
    reg.tiers.git_push = "low";
    const push = () => call("git_push", { remote: "origin" });
    // A thread remembers its previous turn's tools: each half has its own.
    const readThread: RunOrigin = { ...OPERATOR, threadId: "telegram:push-read" };
    const cleanThread: RunOrigin = { ...OPERATOR, threadId: "telegram:push-clean" };
    const refused = await inRun(readThread, null, () => {
      recordRunTool("web_read");
      return push();
    });
    expect(JSON.parse(refused)).toEqual({ error: NO_CONFIRM_IN_CHAT_ERROR });
    expect(reg.execute).not.toHaveBeenCalled();
    const ran = await inRun(cleanThread, null, push);
    expect(JSON.parse(ran)).toEqual({ ok: true, name: "git_push" });
  });

  it("the unmarked upload tool asks unexecuted with one row and no reason where the run can ask; with no context and in the dispatcher's context it runs with no row", async () => {
    reg.tiers.gemini_upload = "low";
    const ctx = fastChatRoot("t-up");
    const text = await inRun(OPERATOR, ctx, () =>
      call("gemini_upload", { source: "doc-1.pdf" }),
    );
    expect(JSON.parse(text).error).toBe("CONFIRMATION_REQUIRED");
    expect(reg.execute).not.toHaveBeenCalled();
    expect(ctx.getPendingConfirmation()?.toolName).toBe("gemini_upload");
    expect(
      emitTraceMock.mock.calls.filter(([e]) => e.name === "tool.gated"),
    ).toEqual([
      [
        {
          taskId: "t-up",
          name: "tool.gated",
          tool: "gemini_upload",
          attrs: { decision: "confirmation_required", origin: "operator" },
        },
      ],
    ]);
    emitTraceMock.mockReset();
    for (const runCtx of [
      null,
      dispatcherCtx("t-up-d", true, { chatOrigin: true }),
    ]) {
      const run = await inRun(OPERATOR, runCtx, () =>
        call("gemini_upload", { source: "doc-1.pdf" }),
      );
      expect(JSON.parse(run)).toEqual({ ok: true, name: "gemini_upload" });
    }
    expect(reg.execute).toHaveBeenCalledTimes(2);
    expect(emitTraceMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ name: "tool.gated" }),
    );
  });

  it("a marked medium tool asks unexecuted where the run can ask: one pending entry and one row with no reason", async () => {
    reg.tiers.video_create = "medium";
    reg.marked.add("video_create");
    const ctx = fastChatRoot("t-mark");
    const text = await inRun(OPERATOR, ctx, () =>
      call("video_create", { topic: "t" }),
    );
    expect(JSON.parse(text).error).toBe("CONFIRMATION_REQUIRED");
    expect({
      executed: reg.execute.mock.calls.length,
      pendingTools: ctx.getPendingConfirmation()?.items.map((i) => i.toolName),
    }).toEqual({ executed: 0, pendingTools: ["video_create"] });
    const rows = emitTraceMock.mock.calls.filter(
      ([e]) => e.name === "tool.gated",
    );
    expect(rows).toEqual([
      [
        {
          taskId: "t-mark",
          name: "tool.gated",
          tool: "video_create",
          attrs: { decision: "confirmation_required", origin: "operator" },
        },
      ],
    ]);
    expect("reason" in rows[0][0].attrs).toBe(false);
  });

  it("two outward calls after one outside read make ONE card; a later refusal row has no reason", async () => {
    reg.tiers.web_read = "low";
    reg.tiers.gdocs_replace = "low";
    reg.tiers.git_push = "low";
    const ctx = fastChatRoot("t-out2");
    const [first, second, third] = await inRun(OPERATOR, ctx, async () => {
      recordRunTool("web_read");
      return [
        await call("gdocs_replace", { document_id: "doc-1" }),
        await call("git_push", { remote: "origin" }),
        await call("web_search", { q: "x" }),
      ];
    });
    const rows = emitTraceMock.mock.calls
      .map(([e]) => e as { name: string; attrs: Record<string, unknown> })
      .filter((e) => e.name === "tool.gated")
      .map((e) => e.attrs);
    const facts = {
      firstAsks: JSON.parse(first).error === "CONFIRMATION_REQUIRED",
      secondAsks: JSON.parse(second).error === "CONFIRMATION_REQUIRED",
      oneCardWithBoth:
        JSON.stringify(ctx.getPendingConfirmation()?.items.map((c) => c.toolName)) ===
        JSON.stringify(["gdocs_replace", "git_push"]),
      nothingExecuted: reg.execute.mock.calls.length === 0,
      thirdRefused: typeof JSON.parse(third).error === "string",
      decisions: rows.map((a) => `${String(a.decision)}:${String(a.reason)}`),
    };
    expect(facts).toEqual({
      firstAsks: true,
      secondAsks: true,
      oneCardWithBoth: true,
      nothingExecuted: true,
      thirdRefused: true,
      decisions: [
        "confirmation_required:outside_read",
        "queued_with_pending:outside_read",
        "refused_turn_ended:undefined",
      ],
    });
  });

  it("past the card's limit an outward call after an outside read is refused as already pending, with no reason on its row", async () => {
    reg.tiers.web_read = "low";
    reg.tiers.gdocs_replace = "low";
    reg.tiers.git_push = "low";
    const ctx = fastChatRoot("t-out-cap");
    await inRun(OPERATOR, ctx, async () => {
      recordRunTool("web_read");
      for (let i = 1; i <= CONFIRMATION_LIST_MAX; i++) {
        await call("gdocs_replace", { document_id: `doc-${i}` });
      }
      await call("git_push", { remote: "origin" });
    });
    const last = emitTraceMock.mock.lastCall?.[0] as {
      tool: string;
      attrs: Record<string, unknown>;
    };
    expect({
      cardFull:
        ctx.getPendingConfirmation()?.items.length === CONFIRMATION_LIST_MAX,
      rowIsPushAlreadyPending:
        last.tool === "git_push" &&
        last.attrs.decision === "refused_already_pending",
      rowHasNoReason: !("reason" in last.attrs),
      notExecuted: reg.execute.mock.calls.length === 0,
    }).toEqual({
      cardFull: true,
      rowIsPushAlreadyPending: true,
      rowHasNoReason: true,
      notExecuted: true,
    });
  });

  it("4l: the card holds at most CONFIRMATION_LIST_MAX calls; the next gated call is refused_already_pending", async () => {
    expect(CONFIRMATION_LIST_MAX).toBe(8);
    const ctx = fastChatRoot("t-cap");
    for (let i = 1; i <= CONFIRMATION_LIST_MAX; i++) {
      const text = await inRun(OPERATOR, ctx, () => call("wp_delete", { id: i }));
      expect(JSON.parse(text).error).toBe("CONFIRMATION_REQUIRED");
    }
    expect(ctx.getPendingConfirmation()!.items.map((c) => c.args.id)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8,
    ]);
    const ninth = await inRun(OPERATOR, ctx, () =>
      call("gmail_send", { to: "user27@example.com" }),
    );
    const error = JSON.parse(ninth).error as string;
    expect(error).toContain("Ya hay una confirmación pendiente");
    expect(error).toContain("(wp_delete)");
    expect(error).toContain("NO se ejecutó");
    expect(error).toContain("Tu turno terminó");
    expect(error).toContain("no llames más herramientas");
    expect(ctx.getPendingConfirmation()!.items).toHaveLength(CONFIRMATION_LIST_MAX);
    expect(ctx.getGatedCalls()).toHaveLength(CONFIRMATION_LIST_MAX + 1);
    expect(reg.execute).not.toHaveBeenCalled();
    expect(emitTraceMock).toHaveBeenLastCalledWith({
      taskId: "t-cap",
      name: "tool.gated",
      tool: "gmail_send",
      attrs: { decision: "refused_already_pending", origin: "operator" },
    });
  });

  it("4l: a queued call carrying a rendered placeholder is refused, never added to the card", async () => {
    const ctx = fastChatRoot("t-q-ph");
    await inRun(OPERATOR, ctx, () => call("wp_delete", { id: 7 }));
    const ph = "[oculto · úsalo por nombre: $SECRET_DEMO_X en shell_exec, {{SECRET_DEMO_X}} en http_fetch/navegador]";
    const text = await inRun(OPERATOR, ctx, () =>
      call("gmail_send", { to: "user27@example.com", body: `clave: ${ph}` }),
    );
    expect(JSON.parse(text).error).toMatch(/^No ejecuté gmail_send/);
    expect(ctx.getPendingConfirmation()).toEqual(WP_DELETE_CARD);
    expect(ctx.getGatedCalls()).toEqual(["wp_delete", "gmail_send"]);
    expect(reg.execute).not.toHaveBeenCalled();
    // qa R1 W5: visible like every other gated decision.
    expect(emitTraceMock).toHaveBeenCalledWith({
      taskId: "t-q-ph",
      name: "tool.gated",
      tool: "gmail_send",
      attrs: { decision: "refused_placeholder", origin: "operator" },
    });
  });

  // qa R1 W1: the same call twice in one response would put two identical
  // rows on the card (and run the action twice on one yes).
  it("4l: a repeat of a call already on the card (same tool, same args) is answered as queued but not added — traced queued_duplicate", async () => {
    const ctx = fastChatRoot("t-dup");
    await inRun(OPERATOR, ctx, () => call("wp_delete", { id: 7 }));
    const again = await inRun(OPERATOR, ctx, () => call("wp_delete", { id: 7 }));
    const parsed = JSON.parse(again);
    expect(parsed.error).toBe("CONFIRMATION_REQUIRED");
    expect(parsed.message).toContain("NO se ejecutó");
    // R2: the wording says it was already on the card, not "añadida".
    expect(parsed.message).toContain("ya estaba en la confirmación pendiente");
    expect(parsed.message).toContain("(1 en total)");
    expect(parsed.message).not.toContain("añadida");
    expect(ctx.getPendingConfirmation()).toEqual(WP_DELETE_CARD);
    expect(ctx.getGatedCalls()).toEqual(["wp_delete", "wp_delete"]);
    expect(emitTraceMock).toHaveBeenLastCalledWith({
      taskId: "t-dup",
      name: "tool.gated",
      tool: "wp_delete",
      attrs: { decision: "queued_duplicate", origin: "operator" },
    });
    // Same tool, other args: a new item.
    await inRun(OPERATOR, ctx, () => call("wp_delete", { id: 8 }));
    expect(ctx.getPendingConfirmation()!.items.map((i) => i.args)).toEqual([{ id: 7 }, { id: 8 }]);
    expect(reg.execute).not.toHaveBeenCalled();
  });

  // Queue 3r: the model kept calling tools after the first pending card,
  // one paid turn per refusal. The pending ends the turn for EVERY call.
  // Queue 4l fold 1: the first card states the REAL rule — other gated
  // calls of the same request join the card; anything ungated ends the turn.
  // The old "no llames más herramientas" told the model never to issue the
  // 2nd gated call, so the 4l list could never form.
  it("3r+4l: the first pending result invites same-request gated calls onto the card and says ungated calls end the turn", async () => {
    const ctx = fastChatRoot("t-3r-first");
    const text = await inRun(OPERATOR, ctx, () => call("wp_delete", { id: 7 }));
    const message = JSON.parse(text).message as string;
    expect(message).toContain("NO se ejecutó");
    expect(message).toContain("no la reintentes");
    expect(message).toContain("no digas que ya se hizo");
    expect(message).toContain(
      `se añadirán a la misma tarjeta (hasta ${CONFIRMATION_LIST_MAX}) sin ejecutarse`,
    );
    expect(message).toContain(
      "Cualquier llamada que no requiera confirmación será rechazada y terminará tu turno",
    );
    expect(message).not.toContain("no llames más herramientas");
    expect(message).not.toContain("Tu turno terminó");
  });

  it("3r: an UNGATED call after the pending is refused (refused_turn_ended), never executed", async () => {
    const ctx = fastChatRoot("t-3r-ungated");
    await inRun(OPERATOR, ctx, () => call("wp_delete", { id: 7 }));
    // Queue 4l: a queued second gated call does not change 3r for the next.
    await inRun(OPERATOR, ctx, () => call("gmail_send", { to: "user27@example.com" }));
    const text = await inRun(OPERATOR, ctx, () =>
      call("web_search", { q: "x" }),
    );
    expect(reg.execute).not.toHaveBeenCalled();
    const error = JSON.parse(text).error as string;
    expect(error).toContain("(wp_delete)");
    expect(error).toContain("NO se ejecutó");
    expect(error).toContain("Tu turno terminó");
    // It never ran: the fast runner's withoutGated drops it from "ran".
    expect(ctx.getGatedCalls()).toEqual(["wp_delete", "gmail_send", "web_search"]);
    expect(ctx.getPendingConfirmation()!.items.map((c) => c.toolName)).toEqual([
      "wp_delete",
      "gmail_send",
    ]);
    expect(emitTraceMock).toHaveBeenLastCalledWith({
      taskId: "t-3r-ungated",
      name: "tool.gated",
      tool: "web_search",
      attrs: { decision: "refused_turn_ended", origin: "operator" },
    });
  });

  it("3r: with no pending, an ungated call executes and emits no gate trace (regression lock)", async () => {
    const ctx = fastChatRoot("t-3r-none");
    const text = await inRun(OPERATOR, ctx, () =>
      call("web_search", { q: "y" }),
    );
    expect(reg.execute).toHaveBeenCalledWith("web_search", { q: "y" });
    expect(JSON.parse(text)).toEqual({ ok: true, name: "web_search" });
    expect(ctx.getGatedCalls()).toEqual([]);
    expect(emitTraceMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ name: "tool.gated" }),
    );
  });

  it("3r: the turn-ended refusal comes before the external-request guard", async () => {
    const ctx = new TaskExecutionContext(
      "t-3r-ext",
      true,
      { routerRoot: true, canAskOperator: true, chatOrigin: true },
      ["web_search"],
    );
    ctx.setPendingConfirmation("wp_delete", { id: 7 });
    const text = await inRun(OPERATOR, ctx, () =>
      call("memory_search", { query: "x" }),
    );
    expect(JSON.parse(text).error).toContain("Tu turno terminó");
    expect(reg.execute).not.toHaveBeenCalled();
  });

  it("3r: a refuse after a pending keeps its own text and the undeclared accounting", async () => {
    const ctx = dispatcherCtx("t-3r-refuse", false, {
      inheritedDeclaredTools: ["web_search"],
    });
    ctx.setPendingConfirmation("wp_delete", { id: 7 });
    const text = await inRun(BACKGROUND, ctx, () =>
      call("gmail_send", { to: "user27@example.com" }),
    );
    expect(JSON.parse(text)).toEqual({ error: undeclaredToolError("gmail_send") });
    expect(ctx.undeclaredRefusalSink).toEqual(["gmail_send"]);
    expect(reg.execute).not.toHaveBeenCalled();
  });

  it("background populations (ritual, scheduled, cron, retry of either) execute high-risk tools exactly as before", async () => {
    // The dispatcher context for every non-interactive shape, on any runner.
    for (const facts of [
      {},
      { chatOrigin: true },
      { routerRoot: true, chatOrigin: true },
    ]) {
      const ctx = dispatcherCtx("t-cron", false, facts);
      const text = await inRun(BACKGROUND, ctx, () =>
        call("gmail_send", { to: "user27@example.com" }),
      );
      expect(JSON.parse(text).ok).toBe(true);
      // ...and the fast runner's own context inherits interactive=false.
      const fast = await inRun(BACKGROUND, ctx, () =>
        runWithExecutionContext(runnerExecutionContext("t-cron", true), () =>
          call("wp_delete", { id: 9 }),
        ),
      );
      expect(JSON.parse(fast).ok).toBe(true);
    }
    expect(reg.execute).toHaveBeenCalledTimes(6);
    expect(emitTraceMock).not.toHaveBeenCalled();
  });

  it("ruling 2026-10-03: a background batch child's undeclared gmail_send is refused on the SDK path and recorded for the dispatcher (shared sink)", async () => {
    const ctx = dispatcherCtx("t-child", false, { inheritedDeclaredTools: ["web_search"] });
    const text = await inRun(BACKGROUND, ctx, () =>
      runWithExecutionContext(runnerExecutionContext("t-child", true), () =>
        call("gmail_send", { to: "user27@example.com" }),
      ),
    );
    expect(JSON.parse(text)).toEqual({ error: undeclaredToolError("gmail_send") });
    expect(reg.execute).not.toHaveBeenCalled();
    expect(ctx.undeclaredRefusalSink).toEqual(["gmail_send"]);
    expect(emitTraceMock).toHaveBeenCalledWith({
      taskId: "t-child",
      name: "tool.gated",
      tool: "gmail_send",
      attrs: { decision: "refused_undeclared", origin: "background" },
    });
    // Declared: the schedule is the authorization, as before.
    const ok = await inRun(
      BACKGROUND,
      dispatcherCtx("t-child-2", false, { inheritedDeclaredTools: ["gmail_send"] }),
      () => call("gmail_send", { to: "user27@example.com" }),
    );
    expect(JSON.parse(ok).ok).toBe(true);
  });

  it("R6: an interactive API task (no chat) is refused with the API hint, not executed", async () => {
    const ctx = runnerExecutionContext("t-api", true); // outside a dispatched chat
    const text = await inRun(BACKGROUND, ctx, () =>
      call("wp_delete", { id: 7 }),
    );
    expect(reg.execute).not.toHaveBeenCalled();
    expect(JSON.parse(text)).toEqual({ error: NO_CONFIRM_CHANNEL_ERROR });
    expect(ctx.getPendingConfirmation()).toBeNull();
  });

  it("C2: a heavy/swarm/Prometheus run (dispatcher context only) refuses — even an operator chat root — and never stores a pending", async () => {
    for (const [facts, error] of [
      [{ routerRoot: true, chatOrigin: true }, NO_CONFIRM_IN_CHAT_ERROR],
      [{}, NO_CONFIRM_CHANNEL_ERROR],
    ] as const) {
      const ctx = dispatcherCtx("t-heavy", true, facts);
      const text = await inRun(OPERATOR, ctx, () =>
        call("gmail_send", { to: "user27@example.com" }),
      );
      expect(JSON.parse(text)).toEqual({ error });
      expect(ctx.getPendingConfirmation()).toBeNull();
    }
    expect(reg.execute).not.toHaveBeenCalled();
    expect(emitTraceMock).toHaveBeenCalledWith(
      expect.objectContaining({
        taskId: "t-heavy",
        name: "tool.gated",
        attrs: { decision: "refused_cannot_ask", origin: "operator" },
      }),
    );
  });

  it("W3: the fast runner asks only on a router root; a sub-task or retry of a chat task refuses (generic text) instead of asking into a dropped output", async () => {
    const child = dispatcherCtx("t-child", true, { chatOrigin: true });
    const refused = await inRun(OPERATOR, child, () =>
      runWithExecutionContext(runnerExecutionContext("t-child", true), () =>
        call("wp_delete", { id: 7 }),
      ),
    );
    expect(JSON.parse(refused)).toEqual({ error: NO_CONFIRM_IN_CHAT_ERROR });
    expect(refused).not.toContain("interactive");

    const root = dispatcherCtx("t-root", true, {
      routerRoot: true,
      chatOrigin: true,
    });
    const fast = runnerExecutionContext("t-root", true);
    const asked = await inRun(OPERATOR, root, () =>
      runWithExecutionContext(runnerExecutionContext("t-root", true), () =>
        call("wp_delete", { id: 7 }),
      ),
    );
    expect(JSON.parse(asked).error).toBe("CONFIRMATION_REQUIRED");
    expect(fast.canAskOperator).toBe(false); // built outside the run
    expect(reg.execute).not.toHaveBeenCalled();
  });

  it("round 3: an A2A task's fast runner refuses with the A2A text (the fact reaches the runner's own context)", async () => {
    const a2a = dispatcherCtx("t-a2a", true, { a2aOrigin: true });
    const text = await inRun(BACKGROUND, a2a, () =>
      runWithExecutionContext(runnerExecutionContext("t-a2a", true), () =>
        call("gmail_send", { to: "user27@example.com" }),
      ),
    );
    expect(JSON.parse(text)).toEqual({ error: NO_CONFIRM_A2A_ERROR });
    expect(reg.execute).not.toHaveBeenCalled();
  });

  it("fail closed: a dispatched run with no execution context does not execute a high-risk tool (either origin)", async () => {
    for (const origin of [OPERATOR, BACKGROUND]) {
      const text = await inRun(origin, null, () =>
        call("wp_delete", { id: 7 }),
      );
      expect(JSON.parse(text)).toEqual({ error: NO_CONFIRM_IN_CHAT_ERROR });
    }
    expect(reg.execute).not.toHaveBeenCalled();
    expect(emitTraceMock).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "tool.gated",
        attrs: { decision: "refused_no_context", origin: "operator" },
      }),
    );
  });

  it("outside any dispatched run (no run, no context) proceeds as before", async () => {
    await call("gmail_send", { to: "user27@example.com" });
    expect(reg.execute).toHaveBeenCalledTimes(1);
  });

  it("no execution context still runs a low-risk tool", async () => {
    await inRun(OPERATOR, null, () => call("web_search", { q: "x" }));
    expect(reg.execute).toHaveBeenCalledTimes(1);
  });

  it("N1: outsideRunToolContext exits the execution context too", async () => {
    const ctx = fastChatRoot("t-n1");
    const inside = await inRun(OPERATOR, ctx, async () =>
      outsideRunToolContext(() => currentExecutionContext()),
    );
    expect(inside).toBeUndefined();
  });

  it("R2 + C1: google_workspace_cli plain read runs; write, unknown and flag-smuggled calls ask", async () => {
    const ctx = fastChatRoot("t-gws");
    await inRun(OPERATOR, ctx, () =>
      call("google_workspace_cli", {
        service: "people",
        resource: "people.connections",
        method: "list",
      }),
    );
    expect(reg.execute).toHaveBeenCalledTimes(1);

    for (const args of [
      { service: "chat", resource: "spaces.messages", method: "create" },
      { service: "tasks", resource: "tasks", method: "move" },
      {
        service: "chat",
        resource: "+send.--space.spaces/AAAA.--text",
        method: "list",
      },
    ]) {
      const fresh = fastChatRoot("t-gws-ask");
      const text = await inRun(OPERATOR, fresh, () =>
        call("google_workspace_cli", args),
      );
      expect(JSON.parse(text).error).toBe("CONFIRMATION_REQUIRED");
    }
    expect(reg.execute).toHaveBeenCalledTimes(1);
  });

  it("ruling 2026-10-01: schedule_task asks only when its runs would carry a tool that needs approval; scheduled runs stay unattended", async () => {
    const sched = (over: Record<string, unknown>) => ({
      name: "R",
      description: "d",
      cron: "0 8 * * *",
      tools: ["web_search"],
      delivery: "telegram",
      ...over,
    });
    // Low-risk schedule in a chat: created as before.
    await inRun(OPERATOR, fastChatRoot("t-s1"), () =>
      call("schedule_task", sched({})),
    );
    expect(reg.execute).toHaveBeenCalledTimes(1);

    // gmail_send declared, or implied by email delivery: parked, not created.
    for (const over of [
      { tools: ["web_search", "gmail_send"] },
      { delivery: "email", email_to: "user5@example.org" },
    ]) {
      const ctx = fastChatRoot("t-s2");
      const text = await inRun(OPERATOR, ctx, () =>
        call("schedule_task", sched(over)),
      );
      expect(JSON.parse(text).error).toBe("CONFIRMATION_REQUIRED");
      expect(ctx.getPendingConfirmation()?.toolName).toBe("schedule_task");
    }
    expect(reg.execute).toHaveBeenCalledTimes(1);

    // A heavy run in a chat cannot ask → refused with the existing text.
    const heavy = dispatcherCtx("t-s3", true, { routerRoot: true, chatOrigin: true });
    const refused = await inRun(OPERATOR, heavy, () =>
      call("schedule_task", sched({ tools: ["gmail_send"] })),
    );
    expect(JSON.parse(refused)).toEqual({ error: NO_CONFIRM_IN_CHAT_ERROR });

    // The scheduled run of a schedule carrying gmail_send (interactive:false)
    // sends unattended exactly as before.
    const cron = dispatcherCtx("t-cron-mail", false, {});
    const sent = await inRun(BACKGROUND, cron, () =>
      runWithExecutionContext(runnerExecutionContext("t-cron-mail", true), () =>
        call("gmail_send", { to: "user5@example.org", body: "reporte diario completo" }),
      ),
    );
    expect(JSON.parse(sent).ok).toBe(true);
    expect(reg.execute).toHaveBeenCalledTimes(2);
  });

  it("fold 1 chain repro: A carrying schedule_task is parked at creation; a background run creating B with gmail_send is refused, unexecuted", async () => {
    const sched = (name: string, tools: string[]) => ({
      name,
      description: "d",
      cron: "0 8 * * *",
      tools,
      delivery: "telegram",
    });
    // A declares schedule_task (low tier, but its runs pick their own tools).
    const ctxA = fastChatRoot("t-chain-a");
    const parked = await inRun(OPERATOR, ctxA, () =>
      call("schedule_task", sched("A", ["web_search", "schedule_task"])),
    );
    expect(JSON.parse(parked).error).toBe("CONFIRMATION_REQUIRED");
    expect(ctxA.getPendingConfirmation()?.toolName).toBe("schedule_task");

    // A's cron run (interactive:false) tries to create B with gmail_send.
    const cron = dispatcherCtx("t-chain-cron", false, {});
    const refused = await inRun(BACKGROUND, cron, () =>
      runWithExecutionContext(runnerExecutionContext("t-chain-cron", true), () =>
        call("schedule_task", sched("B", ["gmail_send"])),
      ),
    );
    expect(JSON.parse(refused)).toEqual({
      error: noConfirmBackgroundScheduleError(["gmail_send"]),
    });
    expect(reg.execute).not.toHaveBeenCalled();
  });

  it("schedule_task carrying the command tool is parked in a chat that can ask and refused from a scheduled run; that run's own command call executes", async () => {
    reg.tiers.shell_exec = "low"; // registered, low tier, not read-only
    const sched = {
      name: "R",
      description: "d",
      cron: "0 8 * * *",
      tools: ["web_search", "shell_exec"],
      delivery: "telegram",
    };
    const ctx = fastChatRoot("t-sx-chat");
    const parked = await inRun(OPERATOR, ctx, () => call("schedule_task", sched));
    expect(JSON.parse(parked).error).toBe("CONFIRMATION_REQUIRED");
    expect(ctx.getPendingConfirmation()?.toolName).toBe("schedule_task");

    const cron = dispatcherCtx("t-sx-cron", false, {});
    const refused = await inRun(BACKGROUND, cron, () =>
      runWithExecutionContext(runnerExecutionContext("t-sx-cron", true), () =>
        call("schedule_task", sched),
      ),
    );
    expect(JSON.parse(refused)).toEqual({
      error: noConfirmBackgroundScheduleError(["shell_exec"]),
    });
    expect(reg.execute).not.toHaveBeenCalled();

    const ran = await inRun(BACKGROUND, cron, () =>
      runWithExecutionContext(runnerExecutionContext("t-sx-cron", true), () =>
        call("shell_exec", { command: "date" }),
      ),
    );
    expect(JSON.parse(ran)).toEqual({ ok: true, name: "shell_exec" });
    expect(reg.execute).toHaveBeenCalledTimes(1);
  });
});

// A write-class call's placeholder refusal before the card is recorded as a
// failed write of the run on this path too, as the executor records it.
describe("wrapTool early placeholder refusal: failed-write record", () => {
  const KB = "kb_ingest_pdf_structured";
  const PH =
    "[oculto · úsalo por nombre: $SECRET_DEMO_X en shell_exec, {{SECRET_DEMO_X}} en http_fetch/navegador]";
  const KB_PH_ARGS = { namespace: "demo-notes", pdf_path: `/tmp/${PH}.pdf` };
  /** `fn` in run `runId` with `ctx` entered; the run id differs from the context id on purpose. */
  const inRunAs = <T>(
    runId: string,
    ctx: TaskExecutionContext,
    fn: () => Promise<T>,
  ): Promise<T> =>
    enterRunToolContext(runId, () => runWithExecutionContext(ctx, fn), OPERATOR);
  /** What the store keeps: the refusal's decoded `error`, cut at 300 chars. */
  const recordedError = (refusal: string): string =>
    (JSON.parse(refusal).error as string).slice(0, 300);

  it("site 2 (no card yet): a write-class call refused for a rendered placeholder is recorded as a failed write of the run with its target keys, the returned text unchanged", async () => {
    // No stored values exist in this file's process (no database is opened),
    // so the recorder's clean leaves the decoded refusal text as it is.
    const refusal = placeholderRefusalBeforeGate(KB, KB_PH_ARGS)!;
    const ctx = fastChatRoot("ctx-sp2");
    const text = await inRunAs("run-sp2", ctx, () => call(KB, KB_PH_ARGS));
    const outcome = takeWriteOutcome("run-sp2");
    const byCtx = takeWriteOutcome("ctx-sp2");
    // A later successful write on a shared target key repairs it.
    await inRunAs("run-sp2b", fastChatRoot("ctx-sp2b"), () =>
      call(KB, KB_PH_ARGS),
    );
    recordWriteOutcome("run-sp2b", "file_write", true, undefined, ["demo-notes"]);
    expect({
      text,
      executed: reg.execute.mock.calls.length,
      pending: ctx.getPendingConfirmation(),
      gated: ctx.getGatedCalls(),
      outcome,
      byCtx,
      hidden: takeHiddenWriteFailures("run-sp2b"),
      repaired: takeWriteOutcome("run-sp2b"),
    }).toEqual({
      text: refusal,
      executed: 0,
      pending: null,
      gated: [KB],
      outcome: { tool: KB, ok: false, error: recordedError(refusal) },
      byCtx: undefined,
      hidden: undefined,
      repaired: { tool: "file_write", ok: true },
    });
  });

  it("site 1 (card held): a write-class call refused for a rendered placeholder is recorded as a failed write of the run with its target keys; the card and the returned text unchanged", async () => {
    const refusal = placeholderRefusalBeforeGate(KB, KB_PH_ARGS)!;
    const ctx = fastChatRoot("ctx-sp1");
    await inRunAs("run-sp1", ctx, () => call("wp_delete", { id: 7 }));
    const text = await inRunAs("run-sp1", ctx, () => call(KB, KB_PH_ARGS));
    const outcome = takeWriteOutcome("run-sp1");
    const byCtx = takeWriteOutcome("ctx-sp1");
    const ctxB = fastChatRoot("ctx-sp1b");
    await inRunAs("run-sp1b", ctxB, () => call("wp_delete", { id: 7 }));
    await inRunAs("run-sp1b", ctxB, () => call(KB, KB_PH_ARGS));
    recordWriteOutcome("run-sp1b", "file_write", true, undefined, ["demo-notes"]);
    expect({
      text,
      executed: reg.execute.mock.calls.length,
      pending: ctx.getPendingConfirmation(),
      gated: ctx.getGatedCalls(),
      outcome,
      byCtx,
      hidden: takeHiddenWriteFailures("run-sp1b"),
      repaired: takeWriteOutcome("run-sp1b"),
    }).toEqual({
      text: refusal,
      executed: 0,
      pending: WP_DELETE_CARD,
      gated: ["wp_delete", KB],
      outcome: { tool: KB, ok: false, error: recordedError(refusal) },
      byCtx: undefined,
      hidden: undefined,
      repaired: { tool: "file_write", ok: true },
    });
  });

  it("a placeholder refusal of a tool that is not write-class (gmail_send) leaves no write outcome at either site", async () => {
    const args = { to: "user27@example.com", body: `clave: ${PH}` };
    const refusal = placeholderRefusalBeforeGate("gmail_send", args)!;
    const site2 = await inRunAs("run-sp3a", fastChatRoot("ctx-sp3a"), () =>
      call("gmail_send", args),
    );
    const ctx = fastChatRoot("ctx-sp3b");
    await inRunAs("run-sp3b", ctx, () => call("wp_delete", { id: 7 }));
    const site1 = await inRunAs("run-sp3b", ctx, () => call("gmail_send", args));
    expect({
      site2,
      site1,
      outcome2: takeWriteOutcome("run-sp3a"),
      outcome1: takeWriteOutcome("run-sp3b"),
    }).toEqual({
      site2: refusal,
      site1: refusal,
      outcome2: undefined,
      outcome1: undefined,
    });
  });

  it("a write-class call that opens the card, and one queued onto it, leave no write outcome", async () => {
    const ctx = fastChatRoot("ctx-sp4");
    const first = await inRunAs("run-sp4", ctx, () =>
      call(KB, { namespace: "demo-notes", pdf_path: "/tmp/demo.pdf" }),
    );
    const second = await inRunAs("run-sp4", ctx, () =>
      call(KB, { namespace: "demo-notes", pdf_path: "/tmp/demo-2.pdf" }),
    );
    expect({
      first: JSON.parse(first).error,
      second: JSON.parse(second).error,
      items: ctx.getPendingConfirmation()?.items.length,
      outcome: takeWriteOutcome("run-sp4"),
    }).toEqual({
      first: "CONFIRMATION_REQUIRED",
      second: "CONFIRMATION_REQUIRED",
      items: 2,
      outcome: undefined,
    });
  });

  it("site 1, card held by the same write-class tool: the refused placeholder call is recorded under its own name; the card keeps the one clean call", async () => {
    const refusal = placeholderRefusalBeforeGate(KB, KB_PH_ARGS)!;
    const ctx = fastChatRoot("ctx-sp5");
    const clean = { namespace: "demo-notes", pdf_path: "/tmp/demo.pdf" };
    await inRunAs("run-sp5", ctx, () => call(KB, clean));
    const text = await inRunAs("run-sp5", ctx, () => call(KB, KB_PH_ARGS));
    expect({
      text,
      items: ctx.getPendingConfirmation()?.items,
      outcome: takeWriteOutcome("run-sp5"),
    }).toEqual({
      text: refusal,
      items: [{ toolName: KB, args: clean }],
      outcome: { tool: KB, ok: false, error: recordedError(refusal) },
    });
  });

  it("site 2: a second placeholder refusal of the same call after a successful write in the same run is the run's last write outcome again", async () => {
    const refusal = placeholderRefusalBeforeGate(KB, KB_PH_ARGS)!;
    const ctx = fastChatRoot("ctx-sp6");
    await inRunAs("run-sp6", ctx, () => call(KB, KB_PH_ARGS));
    recordWriteOutcome("run-sp6", "file_write", true, undefined, ["/tmp/other-notes.md"]);
    const text = await inRunAs("run-sp6", ctx, () => call(KB, KB_PH_ARGS));
    expect({ text, outcome: takeWriteOutcome("run-sp6") }).toEqual({
      text: refusal,
      outcome: { tool: KB, ok: false, error: recordedError(refusal) },
    });
  });

  it("site 1, card held by another write-class tool: the record names the refused tool, not the card's", async () => {
    reg.tiers.file_write = "high"; // the top-level beforeEach replaces reg.tiers
    const refusal = placeholderRefusalBeforeGate(KB, KB_PH_ARGS)!;
    const ctx = fastChatRoot("ctx-sp7");
    const first = await inRunAs("run-sp7", ctx, () =>
      call("file_write", { path: "/tmp/demo-notes.md", content: "x" }),
    );
    await inRunAs("run-sp7", ctx, () => call(KB, KB_PH_ARGS));
    expect({
      first: JSON.parse(first).error,
      card: ctx.getPendingConfirmation()?.toolName,
      executed: reg.execute.mock.calls.length,
      outcome: takeWriteOutcome("run-sp7"),
    }).toEqual({
      first: "CONFIRMATION_REQUIRED",
      card: "file_write",
      executed: 0,
      outcome: { tool: KB, ok: false, error: recordedError(refusal) },
    });
  });
});

// Combined audit 2026-10-03 (SF2 nit): a thrown tool error whose scrub fails
// is withheld either way; only an unavailable secret index is traced.
describe("wrapTool tool-error scrub failure", () => {
  const WITHHELD = "Error: tool failed (detail withheld: secret index unavailable)";
  const boom = () => {
    reg.execute.mockImplementationOnce(async () => {
      throw new Error("tool blew up with detail");
    });
  };

  it("an unavailable secret index withholds the detail and emits inference.scrub_unavailable (claude_sdk_tool_error)", async () => {
    boom();
    scrub.throws = new SecretScrubUnavailableError(new Error("db gone"));
    const ctx = fastChatRoot("t-scrub");
    const text = await inRun(OPERATOR, ctx, () => call("web_search", { q: "x" }));
    expect(text).toBe(WITHHELD);
    expect(emitTraceMock).toHaveBeenCalledWith({
      taskId: "t-scrub",
      name: "inference.scrub_unavailable",
      attrs: { where: "claude_sdk_tool_error" },
    });
  });

  it("any other scrub failure still withholds the detail but is not traced as scrub_unavailable", async () => {
    boom();
    scrub.throws = new TypeError("unexpected");
    const ctx = fastChatRoot("t-scrub2");
    const text = await inRun(OPERATOR, ctx, () => call("web_search", { q: "x" }));
    expect(text).toBe(WITHHELD);
    expect(text).not.toContain("blew up");
    expect(emitTraceMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ name: "inference.scrub_unavailable" }),
    );
  });
});

describe("wrapTool external guard (jarvis-pull on the claude-sdk path)", () => {
  const external = (taskId: string) =>
    new TaskExecutionContext(taskId, true, {}, [
      "jarvis_file_read",
      "jarvis_file_list",
      "web_search",
    ]);

  it("refuses a tool outside the run's list without executing it", async () => {
    const text = await inRun(BACKGROUND, external("t-ext1"), () =>
      call("memory_search", { query: "x" }),
    );
    expect(JSON.parse(text)).toEqual({ error: "tool not available on this path" });
    expect(reg.execute).not.toHaveBeenCalled();
  });

  it("refuses a malformed jarvis_file_read path without executing it", async () => {
    const text = await inRun(BACKGROUND, external("t-ext2"), () =>
      call("jarvis_file_read", { path: "projects/expansion-crm/../../INDEX.md" }),
    );
    expect(JSON.parse(text)).toEqual({ error: "path not available on this path" });
    expect(reg.execute).not.toHaveBeenCalled();
  });

  it("refuses an untagged private row returned by jarvis_file_read", async () => {
    reg.execute.mockImplementationOnce(async () =>
      JSON.stringify({ path: "knowledge/health/x.md", content: "PRIVATE", tags: [] }),
    );
    const text = await inRun(BACKGROUND, external("t-ext2b"), () =>
      call("jarvis_file_read", { path: "knowledge/health/x.md" }),
    );
    expect(JSON.parse(text)).toEqual({ error: "path not available on this path" });
    expect(text).not.toContain("PRIVATE");
  });

  it("filters private paths out of a jarvis_file_list result (runs at max limit)", async () => {
    reg.execute.mockImplementationOnce(async () =>
      [
        "📂 **2 files**",
        "  knowledge/people/someone.md (1K, always-read)",
        "  knowledge/domain/tv-tarifas.md (3K, reference)",
      ].join("\n"),
    );
    const text = await inRun(BACKGROUND, external("t-ext3"), () =>
      call("jarvis_file_list", { prefix: "knowledge/", limit: 1 }),
    );
    expect(reg.execute).toHaveBeenCalledWith("jarvis_file_list", {
      prefix: "knowledge/domain/",
      limit: 500,
    });
    expect(text).toContain("knowledge/domain/tv-tarifas.md");
    expect(text).not.toContain("knowledge/people/");
    expect(text.split("\n")[0]).toBe("📂 **1 files**");
  });

  it("a run without externalTools is unaffected", async () => {
    const text = await inRun(BACKGROUND, new TaskExecutionContext("t-int", true), () =>
      call("memory_search", { query: "x" }),
    );
    expect(JSON.parse(text)).toEqual({ ok: true, name: "memory_search" });
  });
});

// The tool loop's per-task memory_store limit on the SDK path: the one shared
// helper (memoryStoreLimitRefusal), on the run's execution context.
describe("wrapTool memory_store limit (claude-sdk path)", () => {
  const SAVE = "memory_store";
  beforeEach(() => {
    reg.tiers.memory_store = "low";
  });
  /** `fn` in run `runId` with `ctx` entered; the run id differs from the context id on purpose. */
  const inRunAs = <T>(
    runId: string,
    ctx: TaskExecutionContext,
    fn: () => Promise<T>,
  ): Promise<T> =>
    enterRunToolContext(runId, () => runWithExecutionContext(ctx, fn), OPERATOR);
  const save = (i: number) => call(SAVE, { content: `fact ${i}` });
  const ranOk = (text: string): boolean =>
    text === JSON.stringify({ ok: true, name: SAVE });
  const executedFor = (name: string): number =>
    reg.execute.mock.calls.filter((c) => c[0] === name).length;
  const gateRows = (): number =>
    emitTraceMock.mock.calls.filter(
      (c) => (c[0] as { name?: string }).name === "tool.gated",
    ).length;
  /** The tool loop's refusal for a context at its limit (real executor, stub registry). */
  const toolLoopRefusal = async (): Promise<string> => {
    const ctx = new TaskExecutionContext("loop-ref");
    for (let i = 0; i < ctx.getMemoryStoreLimit(); i++) ctx.tryMemoryStore();
    const stub = {
      execute: vi.fn(async () => "{}"),
      getEffectiveRiskTier: () => "low",
      has: () => true,
      annotationsOf: () => undefined,
    } as unknown as Parameters<typeof createTaskExecutor>[0];
    return createTaskExecutor(stub, ctx)(SAVE, { content: "x" });
  };

  it("saves one to five run; a sixth and a seventh are refused unexecuted", async () => {
    const refusal = await toolLoopRefusal();
    const ctx = fastChatRoot("ctx-ms1");
    const texts: string[] = [];
    type Raw = {
      handler: (
        a: Record<string, unknown>,
      ) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
    };
    const raw = await inRunAs("run-ms1", ctx, async () => {
      for (let i = 0; i < 5; i++) texts.push(await save(i));
      const sixth = await (
        wrapToolCached(makeTool(SAVE)) as unknown as Raw
      ).handler({ content: "fact 5" });
      texts.push(sixth.content[0].text);
      texts.push(await save(6));
      return sixth;
    });
    takeWriteOutcome("run-ms1");
    expect({
      fiveRan: texts.slice(0, 5).every(ranOk),
      sixthRefused: texts[5] === refusal,
      seventhRefused: texts[6] === refusal,
      sixthFlagged: raw.isError === true,
      executed: executedFor(SAVE),
      counted: ctx.getMemoryStoreCount(),
    }).toEqual({
      fiveRan: true,
      sixthRefused: true,
      seventhRefused: true,
      sixthFlagged: false,
      executed: 5,
      counted: 5,
    });
  });

  it("the refusal is the tool loop's own, built by the one shared helper", async () => {
    const refusal = await toolLoopRefusal();
    const ctx = fastChatRoot("ctx-ms2");
    let sixth = "";
    await inRun(OPERATOR, ctx, async () => {
      for (let i = 0; i < 6; i++) sixth = await save(i);
    });
    takeWriteOutcome("ctx-ms2");
    const atLimit = new TaskExecutionContext("ctx-ms2b");
    for (let i = 0; i < 5; i++) atLimit.tryMemoryStore();
    const direct = memoryStoreLimitRefusal(atLimit, SAVE, {});
    expect({
      sameAsToolLoop: sixth === refusal,
      sameAsHelper: sixth === direct,
      onlyErrorKey:
        Object.keys(JSON.parse(sixth) as object).join(",") === "error",
    }).toEqual({ sameAsToolLoop: true, sameAsHelper: true, onlyErrorKey: true });
  });

  it("two refusals in a run leave one failed write and no hidden failure", async () => {
    await inRunAs("run-ms3", fastChatRoot("ctx-ms3"), async () => {
      for (let i = 0; i < 7; i++) await save(i);
    });
    const hidden = takeHiddenWriteFailures("run-ms3");
    const outcome = takeWriteOutcome("run-ms3");
    expect({
      hiddenNone: hidden === undefined,
      recorded: outcome !== undefined,
      failed: outcome?.ok === false,
      byTool: outcome?.tool === SAVE,
    }).toEqual({ hiddenNone: true, recorded: true, failed: true, byTool: true });
  });

  it("a second context starts at zero", async () => {
    const first = fastChatRoot("ctx-ms4a");
    await inRun(OPERATOR, first, async () => {
      for (let i = 0; i < 6; i++) await save(i);
    });
    takeWriteOutcome("ctx-ms4a");
    const second = fastChatRoot("ctx-ms4b");
    const text = await inRun(OPERATOR, second, () => save(0));
    expect({
      secondRan: ranOk(text),
      executed: executedFor(SAVE),
      firstCount: first.getMemoryStoreCount(),
      secondCount: second.getMemoryStoreCount(),
    }).toEqual({ secondRan: true, executed: 6, firstCount: 5, secondCount: 1 });
  });

  it("no execution context: no limit, inside a run or outside one", async () => {
    const inside: string[] = [];
    await inRun(OPERATOR, null, async () => {
      for (let i = 0; i < 7; i++) inside.push(await save(i));
    });
    const outside: string[] = [];
    for (let i = 0; i < 7; i++) outside.push(await save(i));
    expect({
      insideRan: inside.every(ranOk),
      outsideRan: outside.every(ranOk),
      executed: executedFor(SAVE),
    }).toEqual({ insideRan: true, outsideRan: true, executed: 14 });
  });

  it("a save after a pending card is refused by the gate and not counted", async () => {
    const ctx = fastChatRoot("ctx-ms6");
    let text = "";
    await inRun(OPERATOR, ctx, async () => {
      await call("wp_delete", { id: 7 });
      text = await save(0);
    });
    expect({
      ran: ranOk(text),
      executed: executedFor(SAVE),
      counted: ctx.getMemoryStoreCount(),
    }).toEqual({ ran: false, executed: 0, counted: 0 });
  });

  it("a save refused by the external guard is not counted", async () => {
    const ctx = new TaskExecutionContext("ctx-ms7", true, {}, ["web_search"]);
    const text = await inRun(BACKGROUND, ctx, () => save(0));
    expect({
      ran: ranOk(text),
      executed: executedFor(SAVE),
      counted: ctx.getMemoryStoreCount(),
    }).toEqual({ ran: false, executed: 0, counted: 0 });
  });

  it("a limit refusal writes no tool.gated row and no gated-call record", async () => {
    const ctx = fastChatRoot("ctx-ms8");
    await inRun(OPERATOR, ctx, async () => {
      for (let i = 0; i < 7; i++) await save(i);
    });
    takeWriteOutcome("ctx-ms8");
    expect({
      gateRows: gateRows(),
      gatedCalls: ctx.getGatedCalls().length,
      executed: executedFor(SAVE),
    }).toEqual({ gateRows: 0, gatedCalls: 0, executed: 5 });
  });

  it("calls to another tool never touch the count", async () => {
    const ctx = fastChatRoot("ctx-ms9");
    const texts: string[] = [];
    await inRun(OPERATOR, ctx, async () => {
      for (let i = 0; i < 5; i++)
        texts.push(await call("web_search", { q: `q${i}` }));
      for (let i = 0; i < 5; i++) texts.push(await save(i));
    });
    expect({
      othersRan: texts
        .slice(0, 5)
        .every((t) => t === JSON.stringify({ ok: true, name: "web_search" })),
      savesRan: texts.slice(5).every(ranOk),
      executed: reg.execute.mock.calls.length,
      counted: ctx.getMemoryStoreCount(),
    }).toEqual({ othersRan: true, savesRan: true, executed: 10, counted: 5 });
  });

  it("the refusal is recorded through the real failed-write recorder and read back by the completion consumer's reader", async () => {
    const refusal = await toolLoopRefusal();
    await inRunAs("run-ms10", fastChatRoot("ctx-ms10"), async () => {
      for (let i = 0; i < 6; i++) await save(i);
    });
    const outcome = takeWriteOutcome("run-ms10");
    const byCtx = takeWriteOutcome("ctx-ms10");
    expect({
      toolEqual: outcome?.tool === SAVE,
      failed: outcome?.ok === false,
      textEqual:
        outcome?.error === (JSON.parse(refusal) as { error: string }).error,
      notUnderContextId: byCtx === undefined,
    }).toEqual({
      toolEqual: true,
      failed: true,
      textEqual: true,
      notUnderContextId: true,
    });
  });

  it("a throwing count check returns what a throwing registry call returns", async () => {
    type Raw = {
      handler: (
        a: Record<string, unknown>,
      ) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
    };
    const raw = (name: string) =>
      (wrapToolCached(makeTool(name)) as unknown as Raw).handler({});
    const ctx = fastChatRoot("ctx-ms11");
    vi.spyOn(ctx, "tryMemoryStore").mockImplementation(() => {
      throw new Error("count unavailable");
    });
    const limitThrow = await inRun(OPERATOR, ctx, () => raw(SAVE));
    reg.execute.mockImplementationOnce(async () => {
      throw new Error("count unavailable");
    });
    const registryThrow = await inRun(OPERATOR, fastChatRoot("ctx-ms11b"), () =>
      raw("web_search"),
    );
    expect({
      sameText: limitThrow.content[0].text === registryThrow.content[0].text,
      sameFlag: limitThrow.isError === registryThrow.isError,
      flagged: limitThrow.isError === true,
      executed: reg.execute.mock.calls.length,
    }).toEqual({ sameText: true, sameFlag: true, flagged: true, executed: 1 });
  });
});

// Queue 3r (audit R1 W1): the first call after a pending confirmation also
// ends the SDK loop — the real queryClaudeSdk over a scripted query() whose
// tool calls go through the real wrapTool handlers.
describe("3r: a call after a pending confirmation ends the SDK loop", () => {
  const sdkQuery = vi.mocked(query);
  const assistantText = (text: string) => ({
    type: "assistant",
    message: { id: "m1", content: [{ type: "text", text }] },
  });
  type Seen = {
    controller?: AbortController;
    abortedAfterFirst?: boolean;
    refusal?: string;
    reason?: unknown;
  };
  /** A model turn: optional text, the gated call, then `next`. */
  function scripted(
    seen: Seen,
    text: string | null,
    next: (ac: AbortController) => AsyncGenerator<Record<string, unknown>>,
  ) {
    sdkQuery.mockImplementationOnce(((args: {
      options: { abortController: AbortController };
    }) => {
      const ac = args.options.abortController;
      seen.controller = ac;
      return (async function* () {
        if (text !== null) yield assistantText(text);
        await call("wp_delete", { id: 7 });
        seen.abortedAfterFirst = ac.signal.aborted;
        yield* next(ac);
      })();
    }) as never);
  }
  const run = (ctx: TaskExecutionContext) =>
    inRun(OPERATOR, ctx, () =>
      queryClaudeSdk({
        prompt: "Borra el post 7",
        systemPrompt: "sys",
        toolNames: [],
        costLedger: false,
      }),
    );
  /** The model fires one more call; the SDK throws once aborted. */
  const oneMoreCall = (seen: Seen) =>
    async function* (ac: AbortController) {
      seen.refusal = await call("web_search", { q: "x" });
      seen.reason = ac.signal.reason;
      if (ac.signal.aborted) {
        throw Object.assign(new Error("Claude Code process aborted by user"), {
          name: "AbortError",
        });
      }
      yield {
        type: "result",
        subtype: "success",
        result: "SIGUIÓ EL LOOP",
        num_turns: 3,
        usage: { input_tokens: 10, output_tokens: 5 },
        total_cost_usd: 0.001,
        duration_ms: 10,
      };
    };

  beforeEach(() => {
    sdkQuery.mockReset();
  });

  it("the second call returns the refusal AND aborts the query with our reason; the run ends clean without the pre-card text", async () => {
    const metrics = vi.spyOn(providerMetrics, "record");
    const seen: Seen = {};
    scripted(seen, "Voy a borrar el post 7. ¿Procedo?", oneMoreCall(seen));
    const ctx = fastChatRoot("t-3r-loop");
    const result = await run(ctx);

    expect(seen.abortedAfterFirst).toBe(false);
    expect(JSON.parse(seen.refusal!).error).toContain("Tu turno terminó");
    expect(seen.reason).toBe(PENDING_TURN_ENDED_ABORT_REASON);
    expect(PENDING_TURN_ENDED_ABORT_REASON).toBe(
      "pending_confirmation_turn_ended",
    );
    // A clean end: no abort/timeout marker, no failure. The text streamed
    // before the gated call is cut (3r residual): no closing turn → empty,
    // the fast runner shows the card.
    expect(result.text).toBe("");
    expect(metrics).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ success: true }),
      expect.any(String),
    );
    expect(ctx.getPendingConfirmation()).toEqual(WP_DELETE_CARD);
    expect(reg.execute).not.toHaveBeenCalled();
    metrics.mockRestore();
  });

  it("with no text before the abort the result is empty (the fast runner shows the card), never an abort error", async () => {
    const seen: Seen = {};
    scripted(seen, null, oneMoreCall(seen));
    const result = await run(fastChatRoot("t-3r-empty"));
    expect(seen.reason).toBe(PENDING_TURN_ENDED_ABORT_REASON);
    expect(result.text).toBe("");
  });

  it("the first pending alone does not abort: the model closes its turn, and the finished query is released", async () => {
    const seen: Seen = {};
    scripted(seen, null, async function* () {
      yield assistantText("Voy a borrar el post 7. ¿Procedo?");
      yield {
        type: "result",
        subtype: "success",
        result: "Voy a borrar el post 7. ¿Procedo?",
        num_turns: 2,
        usage: { input_tokens: 10, output_tokens: 5 },
        total_cost_usd: 0.001,
        duration_ms: 10,
      };
    });
    const ctx = fastChatRoot("t-3r-close");
    const result = await run(ctx);
    expect(seen.abortedAfterFirst).toBe(false);
    expect(seen.controller!.signal.aborted).toBe(false);
    expect(result.text).toBe("Voy a borrar el post 7. ¿Procedo?");
    // A later call in the same context is refused but cannot reach the
    // query that already ended.
    const later = await inRun(OPERATOR, ctx, () => call("web_search", { q: "x" }));
    expect(JSON.parse(later).error).toContain("Tu turno terminó");
    expect(seen.controller!.signal.aborted).toBe(false);
  });

  /** The model fires `calls` more calls; the SDK throws once aborted. */
  const moreCalls = (
    seen: Seen & { texts?: string[]; abortedAt?: number[] },
    calls: Array<[string, Record<string, unknown>]>,
  ) =>
    async function* (ac: AbortController) {
      seen.texts = [];
      seen.abortedAt = [];
      for (const [name, args] of calls) {
        seen.texts.push(await call(name, args));
        seen.abortedAt.push(ac.signal.aborted ? 1 : 0);
        if (ac.signal.aborted) {
          seen.reason = ac.signal.reason;
          throw Object.assign(new Error("Claude Code process aborted by user"), {
            name: "AbortError",
          });
        }
      }
      yield {
        type: "result",
        subtype: "success",
        result: "Voy a borrar los posts. ¿Procedo?",
        num_turns: 2,
        usage: { input_tokens: 10, output_tokens: 5 },
        total_cost_usd: 0.001,
        duration_ms: 10,
      };
    };

  it("4l: a second gated call in the same response joins the card and does NOT abort the query", async () => {
    const seen: Seen & { texts?: string[]; abortedAt?: number[] } = {};
    scripted(seen, null, moreCalls(seen, [["gmail_send", { to: "user27@example.com" }]]));
    const ctx = fastChatRoot("t-4l-loop");
    const result = await run(ctx);
    expect(seen.abortedAt).toEqual([0]);
    expect(seen.controller!.signal.aborted).toBe(false);
    expect(JSON.parse(seen.texts![0]).error).toBe("CONFIRMATION_REQUIRED");
    expect(result.text).toBe("Voy a borrar los posts. ¿Procedo?");
    expect(ctx.getPendingConfirmation()!.items.map((c) => c.toolName)).toEqual([
      "wp_delete",
      "gmail_send",
    ]);
    expect(reg.execute).not.toHaveBeenCalled();
  });

  it("4l: the 9th gated call (past the cap) is refused and aborts the query with our reason", async () => {
    const seen: Seen & { texts?: string[]; abortedAt?: number[] } = {};
    const extra: Array<[string, Record<string, unknown>]> = Array.from(
      { length: CONFIRMATION_LIST_MAX },
      (_, i) => ["gmail_send", { to: `u${i}@b.com` }],
    );
    scripted(seen, "Voy a borrar el post 7. ¿Procedo?", moreCalls(seen, extra));
    const ctx = fastChatRoot("t-4l-cap-loop");
    const result = await run(ctx);
    // Calls 2..8 queued without an abort; call 9 refused + aborted.
    expect(seen.abortedAt).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);
    expect(JSON.parse(seen.texts!.at(-1)!).error).toContain("Tu turno terminó");
    expect(seen.reason).toBe(PENDING_TURN_ENDED_ABORT_REASON);
    // Pre-card text is cut (3r residual); no closing turn → empty.
    expect(result.text).toBe("");
    expect(ctx.getPendingConfirmation()!.items).toHaveLength(CONFIRMATION_LIST_MAX);
    expect(reg.execute).not.toHaveBeenCalled();
  });

  it("4l: an UNGATED call after a queued card still ends the turn (3r unchanged)", async () => {
    const seen: Seen & { texts?: string[]; abortedAt?: number[] } = {};
    scripted(
      seen,
      null,
      moreCalls(seen, [
        ["gmail_send", { to: "user27@example.com" }],
        ["web_search", { q: "x" }],
      ]),
    );
    await run(fastChatRoot("t-4l-ungated-loop"));
    expect(seen.abortedAt).toEqual([0, 1]);
    expect(JSON.parse(seen.texts![1]).error).toContain("Tu turno terminó");
    expect(seen.reason).toBe(PENDING_TURN_ENDED_ABORT_REASON);
    expect(reg.execute).not.toHaveBeenCalled();
  });

  /**
   * 3r residual: a two-turn script. Turn 1 streams `turn1` and makes the
   * gated call (the card opens); turn 2 streams `turn2` (null = none), makes
   * the optional `joinCard` gated call, then an UNGATED call that ends the
   * turn. `onAbort` runs between the abort and the SDK's throw.
   */
  function twoTurns(
    seen: Seen,
    turn1: string,
    turn2: string | null,
    opts: { joinCard?: boolean; onAbort?: () => void } = {},
  ) {
    sdkQuery.mockImplementationOnce(((args: {
      options: { abortController: AbortController };
    }) => {
      const ac = args.options.abortController;
      seen.controller = ac;
      return (async function* () {
        if (turn1) yield assistantText(turn1);
        await call("wp_delete", { id: 7 });
        if (turn2 !== null) yield assistantText(turn2);
        if (opts.joinCard) await call("gmail_send", { to: "user27@example.com" });
        seen.refusal = await call("web_search", { q: "x" });
        seen.reason = ac.signal.reason;
        if (ac.signal.aborted) {
          opts.onAbort?.();
          throw Object.assign(new Error("Claude Code process aborted by user"), {
            name: "AbortError",
          });
        }
        yield {
          type: "result",
          subtype: "success",
          result: "SIGUIÓ EL LOOP",
          num_turns: 3,
          usage: { input_tokens: 10, output_tokens: 5 },
          total_cost_usd: 0.001,
          duration_ms: 10,
        };
      })();
    }) as never);
  }
  const gatedDecisions = () =>
    emitTraceMock.mock.calls
      .map(([e]) => e as { name: string; attrs?: { decision?: string } })
      .filter((e) => e.name === "tool.gated")
      .map((e) => e.attrs?.decision);

  it("3r residual: the turn end delivers only the closing turn, never the narration before the gated call", async () => {
    const metrics = vi.spyOn(providerMetrics, "record");
    const seen: Seen = {};
    twoTurns(
      seen,
      "Voy a publicar el tweet ahora.",
      "Necesito tu confirmación para publicar. ¿Procedo?",
    );
    const result = await run(fastChatRoot("t-3r-cut"));
    expect(seen.reason).toBe(PENDING_TURN_ENDED_ABORT_REASON);
    expect(result.text).toBe(
      "Necesito tu confirmación para publicar. ¿Procedo?",
    );
    expect(metrics).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({ success: true }),
      expect.any(String),
    );
    expect(gatedDecisions()).toEqual([
      "confirmation_required",
      "refused_turn_ended",
    ]);
    expect(reg.execute).not.toHaveBeenCalled();
    metrics.mockRestore();
  });

  it("3r residual: an empty closing turn stays empty (the fast runner fills the card), even with narration before the card", async () => {
    const seen: Seen = {};
    twoTurns(seen, "Voy a publicar el tweet ahora.", null);
    const result = await run(fastChatRoot("t-3r-cut-empty"));
    expect(seen.reason).toBe(PENDING_TURN_ENDED_ABORT_REASON);
    expect(result.text).toBe("");
  });

  it("3r residual: a gated call that JOINS the card does not move the cut — the closing turn is delivered whole", async () => {
    const seen: Seen = {};
    const ctx = fastChatRoot("t-3r-cut-join");
    twoTurns(
      seen,
      "Voy a publicar el tweet ahora.",
      "Necesito tu confirmación para publicar. ¿Procedo?",
      { joinCard: true },
    );
    const result = await run(ctx);
    expect(seen.reason).toBe(PENDING_TURN_ENDED_ABORT_REASON);
    expect(result.text).toBe(
      "Necesito tu confirmación para publicar. ¿Procedo?",
    );
    expect(gatedDecisions()).toEqual([
      "confirmation_required",
      "queued_with_pending",
      "refused_turn_ended",
    ]);
    expect(ctx.getPendingConfirmation()!.items.map((c) => c.toolName)).toEqual([
      "wp_delete",
      "gmail_send",
    ]);
  });

  it("3r residual: the 15-min timer firing between the gate's abort and the unwind does not flip the turn end to a failure", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const metrics = vi.spyOn(providerMetrics, "record");
    try {
      const seen: Seen = {};
      twoTurns(seen, "", null, {
        onAbort: () => vi.advanceTimersByTime(15 * 60_000),
      });
      const result = await run(fastChatRoot("t-3r-cut-timer"));
      expect(seen.reason).toBe(PENDING_TURN_ENDED_ABORT_REASON);
      expect(result.text).toBe("");
      expect(metrics).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.objectContaining({ success: true }),
        expect.any(String),
      );
    } finally {
      metrics.mockRestore();
      vi.useRealTimers();
    }
  });

  it("3r residual: a late timer after the gate's abort leaves a non-empty closing turn verbatim — no timeout banner, success", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const metrics = vi.spyOn(providerMetrics, "record");
    try {
      const seen: Seen = {};
      twoTurns(
        seen,
        "Voy a publicar el tweet ahora.",
        "Necesito tu confirmación para publicar. ¿Procedo?",
        { onAbort: () => vi.advanceTimersByTime(15 * 60_000) },
      );
      const result = await run(fastChatRoot("t-3r-cut-timer-closer"));
      expect(seen.reason).toBe(PENDING_TURN_ENDED_ABORT_REASON);
      expect(result.text).toBe(
        "Necesito tu confirmación para publicar. ¿Procedo?",
      );
      expect(result.text).not.toContain("[timeout");
      expect(metrics).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.objectContaining({ success: true }),
        expect.any(String),
      );
    } finally {
      metrics.mockRestore();
      vi.useRealTimers();
    }
  });

  it("3r residual: a finished query releases its pending-set listener — the run holds only the live query's", async () => {
    const ctx = fastChatRoot("t-3r-release");
    const during: number[] = [];
    const closeTurn = (n: number) => ({
      type: "result",
      subtype: "success",
      result: `turno ${n}`,
      num_turns: 1,
      usage: { input_tokens: 10, output_tokens: 5 },
      total_cost_usd: 0.001,
      duration_ms: 10,
    });
    // Query 1 opens the card and closes its turn.
    sdkQuery.mockImplementationOnce((() =>
      (async function* () {
        during.push(pendingSetListenerCount(ctx));
        await call("wp_delete", { id: 7 });
        yield closeTurn(1);
      })()) as never);
    // Query 2 of the same run.
    sdkQuery.mockImplementationOnce((() =>
      (async function* () {
        during.push(pendingSetListenerCount(ctx));
        yield closeTurn(2);
      })()) as never);
    await run(ctx);
    expect(pendingSetListenerCount(ctx)).toBe(0);
    await run(ctx);
    expect(during).toEqual([1, 1]);
    expect(pendingSetListenerCount(ctx)).toBe(0);
    expect(ctx.getPendingConfirmation()).toEqual(WP_DELETE_CARD);
  });

  it("a turn the gate ended is not a zero-content failure, even when the SDK closes it with an error result", async () => {
    const metric = promClient.register.getSingleMetric(
      "mc_inference_zero_content_failures_total",
    );
    metric?.reset();
    const seen: Seen = {};
    scripted(seen, null, async function* (ac) {
      await call("web_search", { q: "x" });
      seen.reason = ac.signal.reason;
      yield {
        type: "result",
        subtype: "error_during_execution",
        errors: ["aborted"],
      };
    });
    await inRun(OPERATOR, fastChatRoot("t-3r-zero-content"), () =>
      queryClaudeSdk({
        prompt: "x",
        systemPrompt: "sys",
        toolNames: [],
        costLedger: false,
        trace: { taskId: "t-3r-zero-content", runId: "run-zc" },
      }),
    );
    expect(seen.reason).toBe(PENDING_TURN_ENDED_ABORT_REASON);
    const rows = emitTraceMock.mock.calls
      .map(([e]) => e as { name: string; attrs: Record<string, unknown> })
      .filter((e) => e.name === "inference.completed");
    expect(rows).toHaveLength(1);
    expect(rows[0].attrs).not.toHaveProperty("zero_content");
    expect(metric).toBeDefined();
    const values = (await metric?.get())?.values ?? [];
    expect(values.filter((v) => v.value > 0)).toEqual([]);
  });

  // "Gate ended the turn" and "own timer fired" cannot both hold: the gate check reads the abort's first reason.
  it("the call's own timer coming due after the gate has ended the turn is not counted as a zero-content failure", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const metric = promClient.register.getSingleMetric(
        "mc_inference_zero_content_failures_total",
      );
      metric?.reset();
      const seen: Seen = {};
      twoTurns(seen, "", null, {
        onAbort: () => vi.advanceTimersByTime(15 * 60_000),
      });
      await inRun(OPERATOR, fastChatRoot("t-3r-zero-content-timer"), () =>
        queryClaudeSdk({
          prompt: "x",
          systemPrompt: "sys",
          toolNames: [],
          costLedger: false,
          trace: { taskId: "t-3r-zero-content-timer", runId: "run-zc-timer" },
        }),
      );
      expect(seen.reason).toBe(PENDING_TURN_ENDED_ABORT_REASON);
      const rows = emitTraceMock.mock.calls
        .map(([e]) => e as { name: string; attrs: Record<string, unknown> })
        .filter((e) => e.name === "inference.completed");
      expect(rows).toHaveLength(1);
      expect(rows[0].attrs).not.toHaveProperty("zero_content");
      expect(metric).toBeDefined();
      const values = (await metric?.get())?.values ?? [];
      expect(values.filter((v) => v.value > 0)).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("an abort that is not ours keeps the abort classification (regression lock)", async () => {
    const caller = new AbortController();
    sdkQuery.mockImplementationOnce((() =>
      (async function* () {
        caller.abort();
        throw Object.assign(new Error("Claude Code process aborted by user"), {
          name: "AbortError",
        });
      })()) as never);
    const result = await inRun(OPERATOR, fastChatRoot("t-3r-other"), () =>
      queryClaudeSdk({
        prompt: "x",
        systemPrompt: "sys",
        toolNames: [],
        costLedger: false,
        abortSignal: caller.signal,
      }),
    );
    expect(result.text).toContain("query aborted");
  });
});
