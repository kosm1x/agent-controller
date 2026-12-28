import { describe, it, expect, vi, afterEach } from "vitest";
import {
  createTaskExecutor,
  argsFingerprint,
  confirmationGate,
  scheduledToolsNeedingApproval,
  SCHEDULE_APPROVAL_EXEMPT,
  MARKED_TOOLS_NOT_ASKED_IN_CHAT,
  UNMARKED_TOOLS_ASKED_IN_CHAT,
  noConfirmBackgroundScheduleError,
  noConfirmApiScheduleError,
  undeclaredToolError,
  NO_CONFIRM_CHANNEL_ERROR,
  NO_CONFIRM_IN_CHAT_ERROR,
  NO_CONFIRM_A2A_ERROR,
  NEVER_UNATTENDED_TOOLS,
  NO_FORGET_IN_BACKGROUND_ERROR,
  placeholderRefusalBeforeGate,
} from "./task-executor.js";
import {
  TaskExecutionContext,
  CONFIRMATION_LIST_MAX,
  runWithExecutionContext,
  runnerExecutionContext,
} from "../inference/execution-context.js";
import { ToolRegistry } from "./registry.js";
import type { Tool, ToolAnnotations } from "./types.js";
import {
  enterRunToolContext,
  recordRunTool,
  OUTWARD_TOOLS,
  RULE_OF_TWO_CLASSIFICATION,
} from "./rule-of-two.js";
import {
  takeWriteOutcome,
  recordWriteOutcome,
  takeHiddenWriteFailures,
} from "../lib/v8-4/numbers.js";
import { wpPublishTool } from "./builtin/wordpress.js";
import { memoryForgetTool } from "./builtin/memory.js";

// Ruling 2026-10-03: the undeclared-tool refusal is a trace event.
const traceMock = vi.hoisted(() => ({ emitTraceEvent: vi.fn() }));
vi.mock("../observability/task-trace.js", () => traceMock);

// Queue 4t: the executor hands every finished call to the shared mutation
// helper (which owns the isError convention); only that export is mocked.
const recordMutationMock = vi.hoisted(() => vi.fn());
vi.mock("../db/task-mutations.js", async (importActual) => ({
  ...(await importActual<typeof import("../db/task-mutations.js")>()),
  recordMutationFromResult: recordMutationMock,
}));

// The executor's own journal lines; every other module keeps the real logger.
const logMock = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn() }));
vi.mock("../lib/logger.js", async (importActual) => {
  const actual = await importActual<typeof import("../lib/logger.js")>();
  return {
    ...actual,
    createLogger: (module: string) =>
      module === "task-executor" ? logMock : actual.createLogger(module),
  };
});

/** The messages of the executor's info lines since the last clear. */
const infoLines = () => logMock.info.mock.calls.map((c) => String(c[1]));

/** The fast runner's context on a router-tracked operator chat root. */
const askable = (taskId: string) =>
  new TaskExecutionContext(taskId, true, {
    routerRoot: true,
    canAskOperator: true,
    chatOrigin: true,
  });

afterEach(() => {
  vi.restoreAllMocks();
});

function mockRegistry() {
  return {
    execute: vi.fn().mockResolvedValue('{"ok": true}'),
    getEffectiveRiskTier: vi.fn().mockReturnValue("low"),
    isDestructiveMcp: vi.fn().mockReturnValue(false),
  } as unknown as import("./registry.js").ToolRegistry;
}

describe("createTaskExecutor", () => {
  it("delegates normal tool calls to registry", async () => {
    const registry = mockRegistry();
    const ctx = new TaskExecutionContext("task-1");
    const executor = createTaskExecutor(registry, ctx);

    const result = await executor("web_search", { q: "test" });
    expect(result).toBe('{"ok": true}');
    expect(registry.execute).toHaveBeenCalledWith("web_search", { q: "test" });
  });

  it("passes through tools not in DESTRUCTIVE_MCP_TOOLS", async () => {
    const registry = mockRegistry();
    const ctx = new TaskExecutionContext("task-1");
    const executor = createTaskExecutor(registry, ctx);

    const result = await executor("file_delete", { path: "/tmp/x" });
    expect(result).toBe('{"ok": true}');
    expect(registry.execute).toHaveBeenCalled();
  });

  it("enforces memory store rate limit via context", async () => {
    const registry = mockRegistry();
    const ctx = new TaskExecutionContext("task-1");
    const executor = createTaskExecutor(registry, ctx);

    // First 5 stores succeed
    for (let i = 0; i < 5; i++) {
      const result = await executor("memory_store", { content: `fact ${i}` });
      expect(result).toBe('{"ok": true}');
    }

    // 6th and 7th are refused (not delegated to registry)
    for (const content of ["too many", "still too many"]) {
      const result = await executor("memory_store", { content });
      expect(result.startsWith('{"error":"')).toBe(true);
      const parsed = JSON.parse(result) as Record<string, unknown>;
      expect(Object.keys(parsed)).toEqual(["error"]);
      expect(parsed.error).toBe(
        "Memory store limit reached (5/task): nothing was stored. Further memory_store calls in this task are refused too.",
      );
    }
    expect(registry.execute).toHaveBeenCalledTimes(5); // not 6
  });

  it("isolates memory rate limits between tasks", async () => {
    const registry = mockRegistry();
    const ctxA = new TaskExecutionContext("task-a");
    const ctxB = new TaskExecutionContext("task-b");

    const execA = createTaskExecutor(registry, ctxA);
    const execB = createTaskExecutor(registry, ctxB);

    // Exhaust A's limit
    for (let i = 0; i < 5; i++)
      await execA("memory_store", { content: `a${i}` });
    expect(JSON.parse(await execA("memory_store", { content: "blocked" }))).toEqual({
      error:
        "Memory store limit reached (5/task): nothing was stored. Further memory_store calls in this task are refused too.",
    });

    // B is unaffected
    expect(await execB("memory_store", { content: "b0" })).toBe('{"ok": true}');
  });

  const MEMORY_LIMIT_SENTENCE =
    "Memory store limit reached (5/task): nothing was stored. Further memory_store calls in this task are refused too.";
  const MEMORY_LIMIT_TEXT =
    '{"error":"Memory store limit reached (5/task): nothing was stored. Further memory_store calls in this task are refused too."}';

  it("inside a run, a refused memory_store is recorded as a failed write of the run with the refusal sentence; the returned text is unchanged", async () => {
    const registry = mockRegistry();
    // The run id differs from the context id on purpose: the record follows the run.
    const exec = createTaskExecutor(registry, new TaskExecutionContext("ctx-mem"));
    await enterRunToolContext("run-mem", async () => {
      for (let i = 0; i < 5; i++)
        await exec("memory_store", { content: `fact ${i}` });
      expect(takeWriteOutcome("run-mem")).toBeUndefined(); // the allowed calls record nothing here
      for (const content of ["too many", "still too many"])
        expect(await exec("memory_store", { content })).toBe(MEMORY_LIMIT_TEXT);
    });
    expect(takeWriteOutcome("run-mem")).toEqual({
      tool: "memory_store",
      ok: false,
      error: MEMORY_LIMIT_SENTENCE,
    });
    expect(takeWriteOutcome("ctx-mem")).toBeUndefined();
    expect(registry.execute).toHaveBeenCalledTimes(5);
  });

  it("outside a run, a refused memory_store records nothing", async () => {
    const registry = mockRegistry();
    const exec = createTaskExecutor(registry, new TaskExecutionContext("out-mem"));
    for (let i = 0; i < 5; i++)
      await exec("memory_store", { content: `fact ${i}` });
    expect(await exec("memory_store", { content: "too many" })).toBe(MEMORY_LIMIT_TEXT);
    expect(takeWriteOutcome("out-mem")).toBeUndefined();
  });

  it("two memory_store refusals in a run leave one failed record and no hidden failure", async () => {
    const registry = mockRegistry();
    const exec = createTaskExecutor(registry, new TaskExecutionContext("ctx-mem2"));
    await enterRunToolContext("run-mem2", async () => {
      for (let i = 0; i < 7; i++)
        await exec("memory_store", { content: `fact ${i}` });
    });
    expect(takeHiddenWriteFailures("run-mem2")).toBeUndefined();
    expect(takeWriteOutcome("run-mem2")).toEqual({
      tool: "memory_store",
      ok: false,
      error: MEMORY_LIMIT_SENTENCE,
    });
  });
});

// ---------------------------------------------------------------------------
// Pre-flight verification (v6.4 H2)
// ---------------------------------------------------------------------------

describe("checkPreflight via createTaskExecutor", () => {
  it("rejects gmail_send with invalid email", async () => {
    const reg = mockRegistry();
    const ctx = new TaskExecutionContext("t1");
    const exec = createTaskExecutor(reg, ctx);

    const result = await exec("gmail_send", {
      to: "not-an-email",
      subject: "Test",
      body: "This is a valid body for the email.",
    });
    expect(result).toContain("invalid email");
    expect(reg.execute).not.toHaveBeenCalled();
  });

  it("rejects gmail_send with short body", async () => {
    const reg = mockRegistry();
    const ctx = new TaskExecutionContext("t2");
    const exec = createTaskExecutor(reg, ctx);

    const result = await exec("gmail_send", {
      to: "test@example.com",
      subject: "Test",
      body: "Hi",
    });
    expect(result).toContain("too short");
    expect(reg.execute).not.toHaveBeenCalled();
  });

  it("allows gmail_send with valid email and body", async () => {
    const reg = mockRegistry();
    const ctx = new TaskExecutionContext("t3");
    const exec = createTaskExecutor(reg, ctx);

    const result = await exec("gmail_send", {
      to: "test@example.com",
      subject: "Test",
      body: "This is a complete email body with enough content.",
    });
    expect(result).toBe('{"ok": true}');
    expect(reg.execute).toHaveBeenCalledOnce();
  });

  it("rejects git_push with non-existent cwd", async () => {
    const reg = mockRegistry();
    const ctx = new TaskExecutionContext("t4");
    const exec = createTaskExecutor(reg, ctx);

    const result = await exec("git_push", {
      cwd: "/nonexistent/path/abc123",
    });
    expect(result).toContain("does not exist");
    expect(reg.execute).not.toHaveBeenCalled();
  });

  it("passes through tools without preflight checks", async () => {
    const reg = mockRegistry();
    const ctx = new TaskExecutionContext("t5");
    const exec = createTaskExecutor(reg, ctx);

    const result = await exec("web_search", { query: "test" });
    expect(result).toBe('{"ok": true}');
    expect(reg.execute).toHaveBeenCalledOnce();
  });
});

// ---------------------------------------------------------------------------
// Confirmation gate: interactive vs non-interactive
// ---------------------------------------------------------------------------

describe("confirmation gate bypass for non-interactive tasks", () => {
  it("blocks high-risk tools in interactive context", async () => {
    const reg = mockRegistry();
    (reg.getEffectiveRiskTier as ReturnType<typeof vi.fn>).mockReturnValue(
      "high",
    );
    // A router-tracked operator chat root on the fast runner.
    const ctx = askable("task-interactive");
    const exec = createTaskExecutor(reg, ctx);

    const result = await exec("gmail_send", {
      to: "test@example.com",
      subject: "Test",
      body: "A complete email body with enough content to pass preflight.",
    });
    expect(result).toContain("CONFIRMATION_REQUIRED");
    expect(reg.execute).not.toHaveBeenCalled();
    expect(ctx.getPendingConfirmation()).not.toBeNull();
    expect(ctx.getPendingConfirmation()!.toolName).toBe("gmail_send");
  });

  // Combined audit 2026-10-03 (should-fix 3): no card for a call the
  // registry would refuse after the approval.
  it("a high-risk call carrying a rendered placeholder is refused before the card", async () => {
    const reg = mockRegistry();
    (reg.getEffectiveRiskTier as ReturnType<typeof vi.fn>).mockReturnValue(
      "high",
    );
    const ctx = askable("task-ph");
    const exec = createTaskExecutor(reg, ctx);
    const ph =
      "[oculto · úsalo por nombre: $SECRET_DEMO_X en shell_exec, {{SECRET_DEMO_X}} en http_fetch/navegador]";
    const result = await exec("gmail_send", {
      to: "test@example.com",
      subject: "Test",
      body: `A complete email body with the key ${ph} inside it.`,
    });
    expect(JSON.parse(result).error).toMatch(
      /^No ejecuté gmail_send: los argumentos contienen un dato oculto/,
    );
    expect(result).not.toContain("CONFIRMATION_REQUIRED");
    expect(reg.execute).not.toHaveBeenCalled();
    expect(ctx.getPendingConfirmation()).toBeNull();
    expect(traceMock.emitTraceEvent).toHaveBeenCalledWith({
      taskId: "task-ph",
      name: "tool.secret_ref_refused",
      tool: "gmail_send",
      attrs: { tool: "gmail_send", reason: "rendered_placeholder", stage: "pre_gate" },
    });
  });

  it("a write-class call refused for a rendered placeholder before the card is recorded as a failed write of the run, the returned text unchanged; outside a run nothing is recorded", async () => {
    const reg = mockRegistry();
    (reg.getEffectiveRiskTier as ReturnType<typeof vi.fn>).mockReturnValue(
      "high",
    );
    const ph =
      "[oculto · úsalo por nombre: $SECRET_DEMO_X en shell_exec, {{SECRET_DEMO_X}} en http_fetch/navegador]";
    const args = { namespace: "demo-notes", pdf_path: `/tmp/${ph}.pdf` };
    const refusal = placeholderRefusalBeforeGate("kb_ingest_pdf_structured", args);
    expect(refusal).not.toBeNull();
    // The run id differs from the context id on purpose: the record follows the run.
    const inRun = await enterRunToolContext("run-ph", () =>
      createTaskExecutor(reg, askable("ctx-ph"))("kb_ingest_pdf_structured", args),
    );
    expect(inRun).toBe(refusal);
    expect(takeWriteOutcome("run-ph")).toEqual({
      tool: "kb_ingest_pdf_structured",
      ok: false,
      error: (JSON.parse(refusal!).error as string).slice(0, 300), // the store keeps 300 chars
    });
    expect(takeWriteOutcome("ctx-ph")).toBeUndefined();
    const outside = await createTaskExecutor(reg, askable("ctx-ph-out"))(
      "kb_ingest_pdf_structured",
      args,
    );
    expect(outside).toBe(refusal);
    expect(takeWriteOutcome("ctx-ph-out")).toBeUndefined();
    expect(reg.execute).not.toHaveBeenCalled();
  });

  it("inside a run, a write-class call that gets the confirmation card leaves no write outcome", async () => {
    const reg = mockRegistry();
    (reg.getEffectiveRiskTier as ReturnType<typeof vi.fn>).mockReturnValue(
      "high",
    );
    const out = await enterRunToolContext("run-card", () =>
      createTaskExecutor(reg, askable("ctx-card"))("kb_ingest_pdf_structured", {
        namespace: "demo-notes",
        pdf_path: "/tmp/demo.pdf",
      }),
    );
    expect(JSON.parse(out).error).toBe("CONFIRMATION_REQUIRED");
    expect(takeWriteOutcome("run-card")).toBeUndefined();
  });

  it("a gated call past the card's limit is refused as not added and not run; the card keeps exactly the limit", async () => {
    const reg = mockRegistry();
    (reg.getEffectiveRiskTier as ReturnType<typeof vi.fn>).mockReturnValue(
      "high",
    );
    const ctx = askable("task-card-full");
    const exec = createTaskExecutor(reg, ctx);
    for (let i = 1; i <= CONFIRMATION_LIST_MAX; i++) {
      const asked = JSON.parse(await exec("wp_delete", { id: i }));
      expect(asked.error).toBe("CONFIRMATION_REQUIRED");
    }
    const out = await exec("wp_delete", { id: 99 });
    const parsed = JSON.parse(out) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual(["error"]);
    const text = String(parsed.error);
    expect(text).not.toBe("CONFIRMATION_REQUIRED");
    expect(text).toMatch(/NO se añadió y NO se ejecutó/);
    expect(text).toMatch(/de nuevo después/);
    expect(out).not.toMatch(/ejecutará automáticamente/);
    const items = ctx.getPendingConfirmation()?.items ?? [];
    expect(items).toHaveLength(CONFIRMATION_LIST_MAX);
    expect(items.some((i) => i.args.id === 99)).toBe(false);
    expect(reg.execute).not.toHaveBeenCalled();
  });

  it("a repeat of a call already on the card keeps the confirmation answer, before and at the card's limit, and is not added", async () => {
    const reg = mockRegistry();
    (reg.getEffectiveRiskTier as ReturnType<typeof vi.fn>).mockReturnValue(
      "high",
    );
    const ctx = askable("task-card-dup");
    const exec = createTaskExecutor(reg, ctx);
    await exec("wp_delete", { id: 1 });
    const first = JSON.parse(await exec("wp_delete", { id: 1 }));
    expect(first.error).toBe("CONFIRMATION_REQUIRED");
    expect(first.tool).toBe("wp_delete");
    expect(ctx.getPendingConfirmation()?.items).toHaveLength(1);
    for (let i = 2; i <= CONFIRMATION_LIST_MAX; i++) {
      await exec("wp_delete", { id: i });
    }
    const atLimit = JSON.parse(await exec("wp_delete", { id: 3 }));
    expect(atLimit.error).toBe("CONFIRMATION_REQUIRED");
    expect(ctx.getPendingConfirmation()?.items).toHaveLength(
      CONFIRMATION_LIST_MAX,
    );
    expect(reg.execute).not.toHaveBeenCalled();
  });

  it("the early placeholder refusal is recorded with the call's target keys: a later successful write on the same namespace repairs it", async () => {
    const reg = mockRegistry();
    (reg.getEffectiveRiskTier as ReturnType<typeof vi.fn>).mockReturnValue(
      "high",
    );
    const ph =
      "[oculto · úsalo por nombre: $SECRET_DEMO_X en shell_exec, {{SECRET_DEMO_X}} en http_fetch/navegador]";
    const args = { namespace: "demo-notes", pdf_path: `/tmp/${ph}.pdf` };
    await enterRunToolContext("run-keys", () =>
      createTaskExecutor(reg, askable("ctx-keys"))("kb_ingest_pdf_structured", args),
    );
    recordWriteOutcome("run-keys", "file_write", true, undefined, ["demo-notes"]);
    expect(takeHiddenWriteFailures("run-keys")).toBeUndefined();
    expect(takeWriteOutcome("run-keys")).toEqual({ tool: "file_write", ok: true });
  });

  it("allows high-risk tools in non-interactive context (scheduled tasks)", async () => {
    const reg = mockRegistry();
    (reg.getEffectiveRiskTier as ReturnType<typeof vi.fn>).mockReturnValue(
      "high",
    );
    const ctx = new TaskExecutionContext("task-scheduled", false);
    const exec = createTaskExecutor(reg, ctx);

    const result = await exec("gmail_send", {
      to: "test@example.com",
      subject: "Test",
      body: "A complete email body with enough content to pass preflight.",
    });
    expect(result).toBe('{"ok": true}');
    expect(reg.execute).toHaveBeenCalledOnce();
    expect(ctx.getPendingConfirmation()).toBeNull();
  });

  it("defaults to interactive=true when not specified", () => {
    const ctx = new TaskExecutionContext("task-default");
    expect(ctx.interactive).toBe(true);
  });

  it("R6: refuses a high-risk tool in an interactive run with no chat thread (API task)", async () => {
    const reg = mockRegistry();
    (reg.getEffectiveRiskTier as ReturnType<typeof vi.fn>).mockReturnValue(
      "high",
    );
    const ctx = new TaskExecutionContext("task-api", true);
    const exec = createTaskExecutor(reg, ctx);

    logMock.info.mockClear();
    const result = await exec("wp_delete", { id: 7 });
    expect(JSON.parse(result)).toEqual({ error: NO_CONFIRM_CHANNEL_ERROR });
    expect(reg.execute).not.toHaveBeenCalled();
    expect(ctx.getPendingConfirmation()).toBeNull();
    // The journal line names the missing conversation, not an undeclared tool.
    const lines = infoLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/no conversation/);
    expect(lines[0]).not.toMatch(/not declared/);
  });
});

// ---------------------------------------------------------------------------
// confirmationGate — the one gate (task-executor + claude-sdk wrapTool)
// ---------------------------------------------------------------------------

describe("confirmationGate", () => {
  const reg = (tier: "low" | "medium" | "high") => ({
    getEffectiveRiskTier: vi.fn().mockReturnValue(tier),
    // Every name these cases use is a registered tool.
    has: vi.fn().mockReturnValue(true),
    annotationsOf: vi.fn(),
  });
  const interactive = askable("g");
  const background = new TaskExecutionContext("g", false);
  const gws = (args: Record<string, unknown>) =>
    confirmationGate(reg("high"), interactive, "google_workspace_cli", args);

  it("a low tool and a medium tool without the mark proceed", () => {
    for (const tier of ["low", "medium"] as const) {
      expect(
        confirmationGate(reg(tier), interactive, "web_search", {}),
      ).toEqual({ action: "proceed" });
    }
  });

  it("lets the registered site publish tool run without asking: its resolved tier is medium", () => {
    const registry = new ToolRegistry();
    registry.register(wpPublishTool);
    expect(registry.getEffectiveRiskTier("wp_publish")).toBe("medium");
    expect(confirmationGate(registry, interactive, "wp_publish", {})).toEqual({
      action: "proceed",
    });
  });

  it("asks for a high-risk tool when the context can ask (router-tracked operator root)", () => {
    expect(confirmationGate(reg("high"), interactive, "wp_delete", {})).toEqual(
      { action: "confirm" },
    );
  });

  it("proceeds for a non-interactive run (scheduled/ritual), whatever else it is", () => {
    expect(confirmationGate(reg("high"), background, "gmail_send", {})).toEqual(
      { action: "proceed" },
    );
    const bgChat = new TaskExecutionContext("g", false, {
      routerRoot: true,
      chatOrigin: true,
    });
    expect(confirmationGate(reg("high"), bgChat, "gmail_send", {})).toEqual({
      action: "proceed",
    });
  });

  it("R6: refuses an interactive run that cannot ask — API hint only without a chat origin (S3)", () => {
    const api = new TaskExecutionContext("g", true);
    expect(confirmationGate(reg("high"), api, "wp_delete", {})).toEqual({
      action: "refuse",
      error: NO_CONFIRM_CHANNEL_ERROR,
    });
    // A chat run that cannot ask (non-owner sender, sub-task, retry, a
    // runner that does not surface the ask): generic, no `interactive` hint.
    for (const facts of [
      { chatOrigin: true },
      { chatOrigin: true, routerRoot: true },
    ]) {
      const decision = confirmationGate(
        reg("high"),
        new TaskExecutionContext("g", true, facts),
        "wp_delete",
        {},
      );
      expect(decision).toEqual({
        action: "refuse",
        error: NO_CONFIRM_IN_CHAT_ERROR,
      });
      expect(JSON.stringify(decision)).not.toContain("interactive");
    }
  });

  it("round 3: an A2A task is refused with its own text — no interactive:false hint a peer cannot act on", () => {
    const decision = confirmationGate(
      reg("high"),
      new TaskExecutionContext("g", true, { a2aOrigin: true }),
      "gmail_send",
      { to: "user27@example.org" },
    );
    expect(decision).toEqual({ action: "refuse", error: NO_CONFIRM_A2A_ERROR });
    expect(NO_CONFIRM_A2A_ERROR).toBe(
      "Esta acción requiere la confirmación del operador y una tarea A2A no tiene dónde pedirla. No se ejecutó.",
    );
    expect(JSON.stringify(decision)).not.toContain("interactive");
  });

  it("R2: google_workspace_cli plain read calls run without asking", () => {
    for (const method of [
      "list",
      "get",
      "search",
      "batchGet",
      "--help",
      "listDirectoryPeople",
      "searchContacts",
      "getBatchGet",
      "getByDataFilter",
    ]) {
      expect(gws({ service: "people", resource: "people", method })).toEqual({
        action: "proceed",
      });
    }
    expect(
      gws({ service: "chat", resource: "spaces.messages", method: "list" }),
    ).toEqual({ action: "proceed" });
    // Service-level introspection: an empty resource adds no argv word.
    expect(gws({ service: "chat", resource: "", method: "--help" })).toEqual({
      action: "proceed",
    });
    // params travel as ONE --params JSON word — still a read.
    expect(
      gws({
        service: "tasks",
        resource: "tasklists",
        method: "list",
        params: { maxResults: 5 },
      }),
    ).toEqual({ action: "proceed" });
  });

  it("R2: google_workspace_cli write, unrecognised and malformed methods ask", () => {
    for (const method of [
      "create",
      "insert",
      "patch",
      "delete",
      "send",
      "listing",
      "getandset",
      "GET",
      " list",
      "list;delete",
      "list --page-all",
      "frobnicate",
    ]) {
      expect(gws({ service: "tasks", resource: "tasks", method })).toEqual({
        action: "confirm",
      });
    }
    // Missing / non-string method → ask.
    expect(gws({ service: "tasks", resource: "tasks" })).toEqual({
      action: "confirm",
    });
    expect(
      gws({ service: "tasks", resource: "tasks", method: ["list"] }),
    ).toEqual({ action: "confirm" });
  });

  it("C1: a read method behind a flag/helper segment or with a json body asks (reproduced bypasses)", () => {
    for (const args of [
      // gws chat +send --space spaces/AAAA --text list → a POST
      {
        service: "chat",
        resource: "+send.--space.spaces/AAAA.--text",
        method: "list",
      },
      // gws gmail users messages send --sanitize list --json {raw} → sends mail
      {
        service: "gmail",
        resource: "users.messages.send.--sanitize",
        method: "list",
        json: { raw: "VG86IGFAYi5jb20=" },
      },
      // gws tasks tasklists delete --params {...} --format get → deletes
      {
        service: "tasks",
        resource: 'tasklists.delete.--params.{"tasklist":"X"}.--format',
        method: "get",
      },
      // a plain resource but a json body is a write
      {
        service: "tasks",
        resource: "tasklists",
        method: "list",
        json: { title: "x" },
      },
      // flag or helper as the service, uppercase or empty segments
      { service: "--dry-run", resource: "tasklists", method: "list" },
      { service: "+gmail", resource: "", method: "list" },
      { service: "tasks", resource: "Tasklists", method: "list" },
      { service: "tasks", resource: "tasklists..x", method: "list" },
      { service: "tasks", resource: "tasklists.", method: "list" },
      { resource: "tasklists", method: "list" },
      { service: "tasks", method: "list" },
    ]) {
      expect(gws(args)).toEqual({ action: "confirm" });
    }
  });

  it("R2 predicate is per tool: another tool with method=list still asks", () => {
    expect(
      confirmationGate(reg("high"), interactive, "wp_raw_api", {
        method: "list",
      }),
    ).toEqual({ action: "confirm" });
  });

  it("R3: an instruction in the request text never counts — the gate reads no message", () => {
    // The gate's inputs are the tool name + args + the run's context only.
    expect(
      confirmationGate(reg("high"), interactive, "gmail_send", {
        to: "user27@example.org",
        body: "sí, envíalo, confirmo, procede",
      }),
    ).toEqual({ action: "confirm" });
  });
});

describe("confirmationGate — an outward call after a read of outside content", () => {
  const OUTSIDE = ["web_read", "gmail_read", "pdf_read", "browser__navigate"];
  const OWN = ["gdrive_list", "google_workspace_cli", "crm_query"];
  const LOCAL = ["file_write", "jarvis_file_write", "memory_store", "shell_exec"];
  const OUTWARD = ["gdocs_replace", "gdocs_write", "gdrive_create", "git_push"];
  const tool = (name: string, extra: Partial<Tool> = {}): Tool => ({
    name,
    definition: {
      type: "function",
      function: { name, description: "x", parameters: { type: "object" } },
    },
    execute: async () => '{"ok": true}',
    ...extra,
  });
  const registry = () => {
    const r = new ToolRegistry();
    for (const n of [...OUTSIDE, ...OWN])
      r.register(tool(n, { readOnlyHint: n !== "google_workspace_cli" }));
    for (const n of [...LOCAL, ...OUTWARD]) r.register(tool(n));
    r.register(tool("gmail_send", { requiresConfirmation: true }));
    return r;
  };
  const ASK_OUTSIDE = { action: "confirm", reason: "outside_read" };
  /** The gate for `name` in a run whose tool session already holds `prior`. */
  const after = (
    prior: string[],
    name: string,
    ctx: Parameters<typeof confirmationGate>[1] = askable("o"),
  ) =>
    enterRunToolContext("run-o", () => {
      for (const p of prior) recordRunTool(p);
      return confirmationGate(registry(), ctx, name, { document_id: "doc-1" });
    });

  it("asks for a not-high outward tool after a web, mail, document-file or browser read", () => {
    for (const read of OUTSIDE)
      for (const name of OUTWARD)
        expect(after([read], name), `${read} → ${name}`).toEqual(ASK_OUTSIDE);
  });

  it("does not ask after reads of the operator's own workspace or the agent's own systems", () => {
    for (const name of OUTWARD) {
      expect(after(OWN, name)).toEqual({ action: "proceed" });
    }
  });

  it("does not ask with no earlier read, or outside any run", () => {
    expect(after([], "gdocs_replace")).toEqual({ action: "proceed" });
    expect(after(["gdocs_write", "file_write"], "gdocs_replace")).toEqual({
      action: "proceed",
    });
    expect(
      confirmationGate(registry(), askable("o"), "gdocs_replace", {}),
    ).toEqual({ action: "proceed" });
  });

  it("a context that cannot ask proceeds after an outside read for an outward tool that does not publish or push", () => {
    for (const ctx of [
      new TaskExecutionContext("o", true, { chatOrigin: true }),
      new TaskExecutionContext("o", true, { chatOrigin: true, routerRoot: true }),
      new TaskExecutionContext("o", true, { a2aOrigin: true }),
      new TaskExecutionContext("o", true),
      new TaskExecutionContext("o", false),
    ]) {
      expect(after(["web_read"], "gdocs_replace", ctx)).toEqual({
        action: "proceed",
      });
    }
  });

  it("a high-risk outward tool after an outside read asks with no outside-read reason", () => {
    const decision = after(["web_read"], "gmail_send");
    expect(decision).toEqual({ action: "confirm" });
    expect("reason" in decision).toBe(false);
  });

  it("local writes run without asking after an outside read", () => {
    for (const name of LOCAL) {
      expect(after(["web_read"], name), name).toEqual({ action: "proceed" });
    }
  });

  it("a sub-run's read counts for its root run; a new root run starts empty", () => {
    const nested = enterRunToolContext("root-o", () => {
      enterRunToolContext("child-o", () => recordRunTool("web_read"));
      return confirmationGate(registry(), askable("o"), "gdocs_replace", {});
    });
    expect(nested).toEqual(ASK_OUTSIDE);
    expect(after([], "gdocs_replace")).toEqual({ action: "proceed" });
  });

  it("a recorded name the registry does not know does not count", () => {
    expect(after(["not_a_registered_reader"], "gdocs_replace")).toEqual({
      action: "proceed",
    });
  });

  it("a read-only tool without the untrusted-input flag does not count as an outside read", () => {
    const r = registry();
    r.register(
      tool("plain_reader", { readOnlyHint: true, untrustedInputHint: false }),
    );
    const decision = enterRunToolContext("run-o", () => {
      recordRunTool("plain_reader");
      return confirmationGate(r, askable("o"), "gdocs_replace", {});
    });
    expect(decision).toEqual({ action: "proceed" });
  });

  it("a non-interactive context with the can-ask fact proceeds after an outside read", () => {
    const ctx = new TaskExecutionContext("o", false, { canAskOperator: true });
    expect(after(["web_read"], "gdocs_replace", ctx)).toEqual({
      action: "proceed",
    });
  });

  it("the fast runner's context asks on a router root and proceeds in a background agent's run", () => {
    const shaped = (
      facts: ConstructorParameters<typeof TaskExecutionContext>[2],
    ) =>
      runWithExecutionContext(new TaskExecutionContext("r-bg", true, facts), () =>
        runnerExecutionContext("r-bg", true),
      );
    expect(
      after(
        ["web_read"],
        "gdocs_replace",
        shaped({ routerRoot: true, chatOrigin: true }),
      ),
    ).toEqual(ASK_OUTSIDE);
    expect(
      after(
        ["web_read"],
        "gdocs_replace",
        shaped({ routerRoot: true, chatOrigin: true, unattended: true }),
      ),
    ).toEqual({ action: "proceed" });
  });

  it("in a background agent's run a high-risk tool still asks and a not-high outward tool proceeds", () => {
    const ctx = new TaskExecutionContext("o", true, {
      routerRoot: true,
      canAskOperator: true,
      chatOrigin: true,
      unattended: true,
    });
    expect(after(["web_read"], "gmail_send", ctx)).toEqual({
      action: "confirm",
    });
    expect(after(["web_read"], "gdocs_replace", ctx)).toEqual({
      action: "proceed",
    });
  });

  it("the tool loop stores the pending call and does not execute it", async () => {
    const r = registry();
    const execute = vi.spyOn(r, "execute");
    const ctx = askable("o-loop");
    const exec = createTaskExecutor(r, ctx);
    const text = await enterRunToolContext("run-o-loop", () => {
      recordRunTool("web_read");
      return exec("gdocs_replace", { document_id: "doc-1", text: "plain words" });
    });
    expect(JSON.parse(text).error).toBe("CONFIRMATION_REQUIRED");
    expect(ctx.getPendingConfirmation()?.toolName).toBe("gdocs_replace");
    expect(execute).not.toHaveBeenCalled();
  });

  it("the tool loop keeps two asked calls on one pending card, in call order, and executes neither", async () => {
    const r = registry();
    const execute = vi.spyOn(r, "execute");
    const ctx = askable("o-loop2");
    const exec = createTaskExecutor(r, ctx);
    await enterRunToolContext("run-o-loop2", async () => {
      recordRunTool("web_read");
      await exec("gdocs_replace", { document_id: "doc-1", text: "plain words" });
      await exec("git_push", { branch: "topic" });
    });
    const items = ctx.getPendingConfirmation()?.items ?? [];
    expect({
      pendingTools: items.map((i) => i.toolName),
      executed: execute.mock.calls.length,
    }).toEqual({ pendingTools: ["gdocs_replace", "git_push"], executed: 0 });
  });

  it("each reader of the operator's documents, sheets, slides and calendar makes an outward call ask", () => {
    for (const read of [
      "gdocs_read",
      "gdocs_read_full",
      "gsheets_read",
      "gslides_read",
      "calendar_list",
    ]) {
      const r = registry();
      r.register(tool(read, { readOnlyHint: true }));
      const decision = enterRunToolContext("run-o", () => {
        recordRunTool(read);
        return confirmationGate(r, askable("o"), "gdocs_replace", {});
      });
      expect(decision, read).toEqual(ASK_OUTSIDE);
    }
  });

  it("asks when only the thread's previous turn read outside content, and not on the turn after that", () => {
    const turn = (taskId: string, reads: string[]) =>
      enterRunToolContext(
        taskId,
        () => {
          for (const p of reads) recordRunTool(p);
          return confirmationGate(registry(), askable("o"), "gdocs_replace", {});
        },
        { source: "operator", threadId: "gate-o" },
      );
    expect(turn("gate-o-1", ["web_read"])).toEqual(ASK_OUTSIDE);
    expect(turn("gate-o-2", OWN)).toEqual(ASK_OUTSIDE);
    // Turn 2 called only exempt readers, so turn 3 has nothing to ask about.
    expect(turn("gate-o-3", [])).toEqual({ action: "proceed" });
  });
});

describe("confirmationGate — publishing or pushing after an outside read in a chat run that cannot ask", () => {
  const PUBLISH_OR_PUSH = [
    "wp_publish",
    "wp_media_upload",
    "wp_settings",
    "wp_plugins",
    "git_push",
    "gh_create_pr",
    "gh_repo_create",
  ];
  const OTHER_NOT_HIGH = [
    "gdrive_create",
    "gdrive_move",
    "gdrive_upload",
    "calendar_create",
    "calendar_update",
    "gdocs_write",
    "gdocs_replace",
    "gsheets_write",
    "gslides_create",
    "gtasks_create",
    "gemini_upload",
    "gemini_audio_overview",
  ];
  const PROCEED = { action: "proceed" };
  const REFUSED = {
    action: "refuse",
    error: NO_CONFIRM_IN_CHAT_ERROR,
    reason: "outside_read",
  };
  /** Every name is registered and low tier; only web_read takes outside content. */
  const registry = {
    getEffectiveRiskTier: () => "low" as const,
    has: () => true,
    annotationsOf: (n: string) =>
      ({ untrustedInputHint: n === "web_read" }) as ToolAnnotations,
  };
  type Facts = ConstructorParameters<typeof TaskExecutionContext>[2];
  const run = (facts: Facts, interactive = true) =>
    new TaskExecutionContext("p", interactive, facts);
  const after = (prior: string[], name: string, ctx: TaskExecutionContext) =>
    enterRunToolContext("run-p", () => {
      for (const p of prior) recordRunTool(p);
      return confirmationGate(registry, ctx, name, {});
    });
  /** Chat runs that cannot ask: a sub-task or retry, and a longer job on a chat root. */
  const cannotAsk = () => [
    run({ chatOrigin: true }),
    run({ chatOrigin: true, routerRoot: true }),
  ];

  it("each of the seven is refused with the in-chat text and the outside-read reason", () => {
    for (const ctx of cannotAsk())
      for (const name of PUBLISH_OR_PUSH)
        expect(after(["web_read"], name, ctx), name).toEqual(REFUSED);
  });

  it("the refused tools are exactly those seven, and every one of them is an outward tool", () => {
    const refused = [
      ...new Set([...Object.keys(RULE_OF_TWO_CLASSIFICATION), ...OUTWARD_TOOLS]),
    ].filter(
      (n) => after(["web_read"], n, run({ chatOrigin: true })).action === "refuse",
    );
    expect(refused.sort()).toEqual([...PUBLISH_OR_PUSH].sort());
    expect(refused.filter((n) => !OUTWARD_TOOLS.has(n))).toEqual([]);
  });

  it("the twelve other not-high outward tools proceed", () => {
    for (const ctx of cannotAsk())
      for (const name of OTHER_NOT_HIGH) {
        expect(OUTWARD_TOOLS.has(name), name).toBe(true);
        expect(after(["web_read"], name, ctx), name).toEqual(PROCEED);
      }
  });

  it("with no outside read in the session the seven proceed", () => {
    for (const ctx of cannotAsk())
      for (const name of PUBLISH_OR_PUSH) {
        expect(after([], name, ctx), name).toEqual(PROCEED);
        expect(after(["file_write"], name, ctx), name).toEqual(PROCEED);
      }
  });

  it("a chat run that can ask is asked for every outward tool, not refused", () => {
    for (const name of OUTWARD_TOOLS)
      expect(after(["web_read"], name, askable("p")), name).toEqual({
        action: "confirm",
        reason: "outside_read",
      });
  });

  it("runs with no chat origin, non-interactive runs and an unattended run with the can-ask fact proceed for the seven", () => {
    for (const ctx of [
      run({}),
      run({ a2aOrigin: true }),
      run({ chatOrigin: true }, false),
      run({ chatOrigin: true, canAskOperator: true, unattended: true }),
    ])
      for (const name of PUBLISH_OR_PUSH)
        expect(after(["web_read"], name, ctx), name).toEqual(PROCEED);
  });

  it("an already unlocked call of one of the seven proceeds", () => {
    for (const name of PUBLISH_OR_PUSH) {
      const ctx = run({ chatOrigin: true });
      ctx.isDestructiveUnlocked = (n) => n === name;
      expect(after(["web_read"], name, ctx), name).toEqual(PROCEED);
    }
  });

  it("after an outside read in the thread's previous turn the seven are refused and a workspace write proceeds", () => {
    const origin = { source: "operator" as const, threadId: "gate-p" };
    enterRunToolContext("gate-p-1", () => recordRunTool("web_read"), origin);
    enterRunToolContext(
      "gate-p-2",
      () => {
        for (const ctx of cannotAsk()) {
          for (const name of PUBLISH_OR_PUSH)
            expect(confirmationGate(registry, ctx, name, {}), name).toEqual(REFUSED);
          expect(confirmationGate(registry, ctx, "gdocs_replace", {})).toEqual(
            PROCEED,
          );
        }
      },
      origin,
    );
  });

  it("a high-risk tool is refused there with no reason, as before", () => {
    const decision = enterRunToolContext("run-p", () => {
      recordRunTool("web_read");
      return confirmationGate(
        { ...registry, getEffectiveRiskTier: () => "high" as const },
        run({ chatOrigin: true }),
        "gmail_send",
        {},
      );
    });
    expect(decision).toEqual({ action: "refuse", error: NO_CONFIRM_IN_CHAT_ERROR });
    expect("reason" in decision).toBe(false);
  });
});

describe("confirmationGate — the confirmation mark under a tier below high", () => {
  /** Marked, medium: these ask in a chat run that can ask. */
  const MARKED_ASK = [
    "wp_media_upload",
    "wp_plugins",
    "video_create",
    "video_compose_manifest",
    "video_html_compose",
    "hf_generate",
    "gemini_audio_overview",
  ];
  /** Marked, medium: these stay as they are. */
  const MARKED_STAY = ["gemini_image", "calendar_create", "calendar_update"];
  /** Unmarked, no tier: this one asks. */
  const UNMARKED_ASK = ["gemini_upload"];
  const ASK = [...MARKED_ASK, ...UNMARKED_ASK];
  const tool = (name: string, extra: Partial<Tool> = {}): Tool => ({
    name,
    readOnlyHint: false,
    definition: {
      type: "function",
      function: { name, description: "x", parameters: { type: "object" } },
    },
    execute: async () => '{"ok": true}',
    ...extra,
  });
  /** The registrations' fields, on stand-in tools with the real names. */
  const registry = () => {
    const r = new ToolRegistry();
    for (const n of [...MARKED_ASK, ...MARKED_STAY])
      r.register(tool(n, { requiresConfirmation: true, riskTier: "medium" }));
    r.register(tool("gemini_upload"));
    r.register(tool("wp_publish", { riskTier: "medium" }));
    r.register(tool("web_search", { readOnlyHint: true }));
    r.register(tool("web_read", { readOnlyHint: true }));
    return r;
  };
  const gate = (
    name: string,
    ctx: Parameters<typeof confirmationGate>[1] = askable("m"),
  ) => confirmationGate(registry(), ctx, name, {});

  it("the set of marked tools that do not ask and the set of unmarked tools that ask hold these names", () => {
    expect([...MARKED_TOOLS_NOT_ASKED_IN_CHAT].sort()).toEqual(
      [...MARKED_STAY].sort(),
    );
    expect([...UNMARKED_TOOLS_ASKED_IN_CHAT]).toEqual(UNMARKED_ASK);
  });

  it("each of the eight asks with no reason in a chat run that can ask", () => {
    for (const name of ASK) {
      const decision = gate(name);
      expect(decision, name).toEqual({ action: "confirm" });
      expect("reason" in decision, name).toBe(false);
    }
  });

  it("the marked tools in the set that does not ask proceed in a chat run that can ask", () => {
    expect(Object.fromEntries(MARKED_STAY.map((n) => [n, gate(n)]))).toEqual({
      gemini_image: { action: "proceed" },
      calendar_create: { action: "proceed" },
      calendar_update: { action: "proceed" },
    });
  });

  it("a medium tool without the mark and a low tool proceed in a chat run that can ask", () => {
    const r = registry();
    expect(r.getEffectiveRiskTier("wp_publish")).toBe("medium");
    expect(gate("wp_publish")).toEqual({ action: "proceed" });
    expect(gate("web_search")).toEqual({ action: "proceed" });
  });

  it("an interactive context that cannot ask proceeds for the ten marked medium tools and the upload tool", () => {
    for (const ctx of [
      new TaskExecutionContext("m", true, { chatOrigin: true }),
      new TaskExecutionContext("m", true, { chatOrigin: true, routerRoot: true }),
      new TaskExecutionContext("m", true, { a2aOrigin: true }),
      new TaskExecutionContext("m", true),
    ]) {
      for (const name of [...ASK, ...MARKED_STAY]) {
        expect(gate(name, ctx), name).toEqual({ action: "proceed" });
      }
    }
  });

  it("an unattended context with the can-ask fact proceeds for the ten marked medium tools and the upload tool", () => {
    const ctx = new TaskExecutionContext("m", true, {
      routerRoot: true,
      canAskOperator: true,
      chatOrigin: true,
      unattended: true,
    });
    for (const name of [...ASK, ...MARKED_STAY]) {
      expect(gate(name, ctx), name).toEqual({ action: "proceed" });
    }
  });

  it("a non-interactive context proceeds for the ten marked medium tools and the upload tool, with or without declared tools", () => {
    for (const ctx of [
      new TaskExecutionContext("m", false),
      new TaskExecutionContext("m", false, { inheritedDeclaredTools: [] }),
      new TaskExecutionContext("m", false, { canAskOperator: true }),
    ]) {
      for (const name of [...ASK, ...MARKED_STAY]) {
        expect(gate(name, ctx), name).toEqual({ action: "proceed" });
      }
    }
  });

  it("after an outside read an outward tool of the eight and an outward tool of the set that does not ask each ask with the outside-read reason", () => {
    const after = (name: string) =>
      enterRunToolContext("run-m", () => {
        recordRunTool("web_read");
        return gate(name);
      });
    const asked = { action: "confirm", reason: "outside_read" };
    expect(after("wp_media_upload"), "wp_media_upload").toEqual(asked);
    expect(after("calendar_create"), "calendar_create").toEqual(asked);
    expect(after("calendar_update"), "calendar_update").toEqual(asked);
  });

  it("after an outside read a tool of the eight that is not outward asks with no reason", () => {
    const decision = enterRunToolContext("run-m", () => {
      recordRunTool("web_read");
      return gate("video_create");
    });
    expect(decision).toEqual({ action: "confirm" });
    expect("reason" in decision).toBe(false);
  });

  it("the tool loop puts one call of a tool of the eight after an outside read on the card once and does not execute it", async () => {
    const r = registry();
    const execute = vi.spyOn(r, "execute");
    const ctx = askable("m-loop");
    const exec = createTaskExecutor(r, ctx);
    const text = await enterRunToolContext("run-m-loop", () => {
      recordRunTool("web_read");
      return exec("wp_media_upload", { image_url: "https://site.example/a.png" });
    });
    expect(JSON.parse(text).error).toBe("CONFIRMATION_REQUIRED");
    expect({
      pendingTools: ctx.getPendingConfirmation()?.items.map((i) => i.toolName),
      executed: execute.mock.calls.length,
    }).toEqual({ pendingTools: ["wp_media_upload"], executed: 0 });
  });

  it("the schedule card's tool list holds the eight and the three marked tools that do not ask", () => {
    expect(
      scheduledToolsNeedingApproval(registry(), {
        tools: [...ASK, ...MARKED_STAY],
      }),
    ).toEqual([...ASK, ...MARKED_STAY]);
  });
});

// ---------------------------------------------------------------------------
// Operator ruling 2026-10-01: a schedule carrying a high-risk tool asks once
// ---------------------------------------------------------------------------

describe("schedule_task escalation (ruling 2026-10-01)", () => {
  /** Low-tier tools that are not read-only and not exempt. */
  const WRITES = ["shell_exec", "git_push", "gh_create_pr", "http_fetch", "file_edit"];
  /** The exempt names, spelled out here so a change to the set shows. */
  const EXEMPT = [
    "jarvis_file_write",
    "jarvis_file_update",
    "jarvis_file_move",
    "jarvis_files_batch_write",
    "memory_store",
  ];
  const UNREGISTERED = ["xpoz__post", "notion__create_page", "unknown_tool_xyz"];
  /**
   * Registry whose tier is per tool name: schedule_task itself stays low;
   * `alsoHigh` names are rated high too.
   */
  const tiered = (alsoHigh: string[] = []) => ({
    getEffectiveRiskTier: vi.fn(
      (n: string): "low" | "medium" | "high" =>
        n === "gmail_send" || n === "tweet_post" || alsoHigh.includes(n)
          ? "high"
          : "low",
    ),
    // Registered: everything named in these tests except the `__` names
    // below that are not loaded (xpoz__post, notion__create_page) and a
    // plain unknown name (unknown_tool_xyz).
    has: vi.fn((n: string) => !UNREGISTERED.includes(n)),
    // Not read-only: WRITES and EXEMPT; every other registered name is
    // read-only. Destructive: the command, push and pull-request tools only.
    annotationsOf: vi.fn((n: string): ToolAnnotations | undefined =>
      UNREGISTERED.includes(n)
        ? undefined
        : {
            readOnlyHint: !WRITES.includes(n) && !EXEMPT.includes(n),
            destructiveHint: ["shell_exec", "git_push", "gh_create_pr"].includes(n),
            idempotentHint: false,
            openWorldHint: true,
            untrustedInputHint: false,
            sensitiveAccessHint: false,
            ruleOfTwoTrifecta: false,
            requiresConfirmation: false,
            riskTier: "low",
          },
    ),
  });
  const sched = (over: Record<string, unknown> = {}) => ({
    name: "Reporte",
    description: "Busca noticias",
    cron: "0 8 * * *",
    tools: ["web_search", "web_read"],
    delivery: "telegram",
    ...over,
  });

  it("a schedule whose tools are all read-only runs without asking", () => {
    expect(
      confirmationGate(tiered(), askable("s"), "schedule_task", sched()),
    ).toEqual({ action: "proceed" });
  });

  it("a declared high-risk tool asks in a chat that can ask", () => {
    for (const tools of [["web_search", "gmail_send"], ["tweet_post"]]) {
      expect(
        confirmationGate(tiered(), askable("s"), "schedule_task", sched({ tools })),
      ).toEqual({ action: "confirm" });
    }
  });

  it("email/both delivery carries gmail_send (dynamic.ts adds it to every run) → asks; telegram does not", () => {
    for (const delivery of ["email", "both"]) {
      expect(
        confirmationGate(tiered(), askable("s"), "schedule_task", sched({ delivery, email_to: "user5@example.com" })),
      ).toEqual({ action: "confirm" });
    }
    expect(
      confirmationGate(tiered(), askable("s"), "schedule_task", sched({ delivery: "telegram" })),
    ).toEqual({ action: "proceed" });
  });

  it("decided from the tools list only — prompt prose naming a high-risk tool does not ask", () => {
    expect(
      confirmationGate(tiered(), askable("s"), "schedule_task", sched({
        description: "usa gmail_send y tweet_post para avisar",
      })),
    ).toEqual({ action: "proceed" });
  });

  it("fold 1 W1: a background run (scheduled, ritual, batch child, API interactive:false) cannot create a schedule carrying a risky tool", () => {
    for (const bg of [
      new TaskExecutionContext("s", false),
      new TaskExecutionContext("s", false, { routerRoot: true, chatOrigin: true }),
      new TaskExecutionContext("s", false, { a2aOrigin: true }),
    ]) {
      expect(
        confirmationGate(tiered(), bg, "schedule_task", sched({ tools: ["web_search", "gmail_send", "tweet_post"] })),
      ).toEqual({
        action: "refuse",
        error: noConfirmBackgroundScheduleError(["gmail_send", "tweet_post"]),
      });
      expect(
        confirmationGate(tiered(), bg, "schedule_task", sched({ delivery: "email", email_to: "user5@example.com" })),
      ).toEqual({ action: "refuse", error: noConfirmBackgroundScheduleError(["gmail_send"]) });
      // A low-risk schedule, and every other tool, stays `proceed` in the background.
      expect(confirmationGate(tiered(), bg, "schedule_task", sched())).toEqual({ action: "proceed" });
      for (const name of ["gmail_send", "tweet_post", "list_schedules", "batch_decompose"]) {
        expect(
          confirmationGate(tiered(), bg, name, sched({ tools: ["gmail_send"] })),
        ).toEqual({ action: "proceed" });
      }
    }
    // Unlocked does not matter: nobody said "sí" for a background schedule.
    const unlocked = new TaskExecutionContext("s", false);
    unlocked.isDestructiveUnlocked = () => true;
    expect(
      confirmationGate(tiered(), unlocked, "schedule_task", sched({ tools: ["gmail_send"] })).action,
    ).toBe("refuse");
    expect(noConfirmBackgroundScheduleError(["gmail_send", "tweet_post"])).toBe(
      "Un schedule que usa herramientas que requieren la aprobación del operador (gmail_send, tweet_post) solo puede crearse desde la conversación del operador, donde se confirma. Esta tarea en segundo plano no puede crearlo. No se ejecutó.",
    );
    expect(NO_CONFIRM_CHANNEL_ERROR).not.toBe(noConfirmBackgroundScheduleError(["gmail_send"]));
  });

  it("fold 1 W2: a declared tool-set carrier (schedule_task, batch_decompose) or an unloaded MCP name is risky whatever its tier", () => {
    for (const tools of [
      ["web_search", "schedule_task"],
      ["batch_decompose"],
      ["xpoz__post"],
    ]) {
      expect(
        confirmationGate(tiered(), askable("s"), "schedule_task", sched({ tools })),
      ).toEqual({ action: "confirm" });
    }
    const reg = tiered();
    expect(
      scheduledToolsNeedingApproval(reg, {
        tools: ["web_search", "schedule_task", "batch_decompose", "notion__create_page", "xpoz__search", "gmail_send"],
      }),
    ).toEqual(["schedule_task", "batch_decompose", "notion__create_page", "gmail_send"]);
    // The other way: a registered low MCP name and names that merely
    // contain a carrier's name do not ask.
    for (const tools of [
      ["xpoz__search"],
      ["list_schedules", "schedule_task_v2", "batch"],
    ]) {
      expect(scheduledToolsNeedingApproval(reg, { tools })).toEqual([]);
      expect(
        confirmationGate(tiered(), askable("s"), "schedule_task", sched({ tools })),
      ).toEqual({ action: "proceed" });
    }
  });

  it("fold 1 chain repro: A carrying schedule_task asks at creation; A's background run cannot then create B carrying gmail_send", () => {
    // Creating A (its runs could create schedules) asks the operator once.
    expect(
      confirmationGate(tiered(), askable("chain"), "schedule_task", sched({ name: "A", tools: ["web_search", "schedule_task"] })),
    ).toEqual({ action: "confirm" });
    // A's cron run is interactive:false: creating B with gmail_send is refused.
    const aRun = new TaskExecutionContext("chain-run", false);
    expect(
      confirmationGate(tiered(), aRun, "schedule_task", sched({ name: "B", tools: ["gmail_send"] })),
    ).toEqual({ action: "refuse", error: noConfirmBackgroundScheduleError(["gmail_send"]) });
    // Nor can it hand B the carrier itself.
    expect(
      confirmationGate(tiered(), aRun, "schedule_task", sched({ name: "B", tools: ["schedule_task"] })).action,
    ).toBe("refuse");
  });

  it("re-audit 2026-10-03: ANY unregistered name is risky at creation, not only MCP-shaped `__` names", () => {
    const reg = tiered();
    expect(scheduledToolsNeedingApproval(reg, { tools: ["web_search", "unknown_tool_xyz"] })).toEqual([
      "unknown_tool_xyz",
    ]);
    expect(
      confirmationGate(tiered(), askable("s"), "schedule_task", sched({ tools: ["unknown_tool_xyz"] })),
    ).toEqual({ action: "confirm" });
    expect(
      confirmationGate(tiered(), new TaskExecutionContext("s", false), "schedule_task", sched({ tools: ["unknown_tool_xyz"] })),
    ).toEqual({ action: "refuse", error: noConfirmBackgroundScheduleError(["unknown_tool_xyz"]) });
  });

  it("re-audit 2026-10-03: an API task (no chat, not A2A) creating a risky schedule is NOT told to resubmit with interactive:false", () => {
    const args = sched({ tools: ["gmail_send"] });
    const gate = confirmationGate(tiered(), new TaskExecutionContext("s", true), "schedule_task", args);
    expect(gate).toEqual({ action: "refuse", error: noConfirmApiScheduleError(["gmail_send"]) });
    const error = (gate as { error: string }).error;
    expect(error).not.toContain("interactive: false");
    expect(error).not.toContain("segundo plano");
    expect(error).toBe(
      "Un schedule que usa herramientas que requieren la aprobación del operador (gmail_send) solo puede crearse desde la conversación del operador, donde se confirma. Esta tarea no tiene esa conversación, así que no puede crearlo (tampoco como tarea no interactiva). No se ejecutó.",
    );
    // A high-risk tool itself (no escalation) keeps the API hint: there,
    // interactive:false is the documented way to run it.
    expect(
      confirmationGate(tiered(), new TaskExecutionContext("s", true), "gmail_send", { to: "user5@example.com" }),
    ).toEqual({ action: "refuse", error: NO_CONFIRM_CHANNEL_ERROR });
  });

  it("an interactive chat / A2A run that cannot ask is refused with the existing texts", () => {
    const args = sched({ tools: ["gmail_send"] });
    expect(
      confirmationGate(tiered(), new TaskExecutionContext("s", true, { chatOrigin: true }), "schedule_task", args),
    ).toEqual({ action: "refuse", error: NO_CONFIRM_IN_CHAT_ERROR });
    expect(
      confirmationGate(tiered(), new TaskExecutionContext("s", true, { a2aOrigin: true }), "schedule_task", args),
    ).toEqual({ action: "refuse", error: NO_CONFIRM_A2A_ERROR });
  });

  it("an A2A run that cannot ask is refused with the A2A text creating a schedule whose only tool is the command tool", () => {
    expect(
      confirmationGate(
        tiered(),
        new TaskExecutionContext("s", true, { a2aOrigin: true }),
        "schedule_task",
        sched({ tools: ["shell_exec"] }),
      ),
    ).toEqual({ action: "refuse", error: NO_CONFIRM_A2A_ERROR });
  });

  it("the escalation is per tool: other tools with the same args are untouched", () => {
    const args = sched({ tools: ["gmail_send"], delivery: "email" });
    for (const name of ["list_schedules", "web_search", "constructor", "toString"]) {
      expect(confirmationGate(tiered(), askable("s"), name, args)).toEqual({
        action: "proceed",
      });
    }
  });

  it("scheduledToolsNeedingApproval: registry tier per name, deduped, non-strings ignored", () => {
    const reg = tiered();
    expect(
      scheduledToolsNeedingApproval(reg, {
        tools: ["gmail_send", 7, null, "tweet_post", "gmail_send", "web_search"],
        delivery: "both",
      }),
    ).toEqual(["gmail_send", "tweet_post"]);
    expect(scheduledToolsNeedingApproval(reg, { tools: "gmail_send" })).toEqual([]);
    expect(scheduledToolsNeedingApproval(reg, { delivery: "email" })).toEqual(["gmail_send"]);
  });

  it("the command tool, low tier, asks at creation in a chat that can ask", () => {
    expect(
      confirmationGate(tiered(), askable("s"), "schedule_task", sched({ tools: ["web_search", "shell_exec"] })),
    ).toEqual({ action: "confirm" });
  });

  it("a declared push, pull-request, fetch or file-edit tool, low tier and not read-only, asks at creation", () => {
    for (const t of ["git_push", "gh_create_pr", "http_fetch", "file_edit"]) {
      expect(
        confirmationGate(tiered(), askable("s"), "schedule_task", sched({ tools: ["web_search", t] })),
      ).toEqual({ action: "confirm" });
    }
  });

  it("read-only tools plus the five exempt names run without asking, in a chat and in the background", () => {
    const args = sched({ tools: ["web_search", "web_read", ...EXEMPT] });
    expect(scheduledToolsNeedingApproval(tiered(), args)).toEqual([]);
    expect(confirmationGate(tiered(), askable("s"), "schedule_task", args)).toEqual({ action: "proceed" });
    expect(
      confirmationGate(tiered(), new TaskExecutionContext("s", false), "schedule_task", args),
    ).toEqual({ action: "proceed" });
  });

  it("an exempt name the registry rates high still asks", () => {
    const args = sched({ tools: ["web_search", "memory_store"] });
    expect(scheduledToolsNeedingApproval(tiered(["memory_store"]), args)).toEqual(["memory_store"]);
    expect(
      confirmationGate(tiered(["memory_store"]), askable("s"), "schedule_task", args),
    ).toEqual({ action: "confirm" });
  });

  it("a run that cannot ask is refused creating a schedule carrying the command tool, with the existing texts", () => {
    const args = sched({ tools: ["web_search", "shell_exec", "memory_store"] });
    expect(
      confirmationGate(tiered(), new TaskExecutionContext("s", false), "schedule_task", args),
    ).toEqual({ action: "refuse", error: noConfirmBackgroundScheduleError(["shell_exec"]) });
    expect(
      confirmationGate(tiered(), new TaskExecutionContext("s", true), "schedule_task", args),
    ).toEqual({ action: "refuse", error: noConfirmApiScheduleError(["shell_exec"]) });
    expect(
      confirmationGate(tiered(), new TaskExecutionContext("s", true, { chatOrigin: true }), "schedule_task", args),
    ).toEqual({ action: "refuse", error: NO_CONFIRM_IN_CHAT_ERROR });
  });

  it("the two schedule refusals name no tier for the tools they list and keep their fixed parts", () => {
    for (const text of [
      noConfirmBackgroundScheduleError(["shell_exec"]),
      noConfirmApiScheduleError(["shell_exec"]),
    ]) {
      expect(text).not.toContain("alto riesgo");
      expect(text).toContain("(shell_exec)");
      expect(text.startsWith("Un schedule que usa herramientas ")).toBe(true);
      expect(text).toContain("solo puede crearse desde la conversación del operador, donde se confirma.");
      expect(text.endsWith("No se ejecutó.")).toBe(true);
    }
  });

  it("a background run's own call of the command, push or file-edit tool proceeds, whatever its args hold", () => {
    const bg = new TaskExecutionContext("s", false);
    for (const name of ["shell_exec", "git_push", "file_edit"]) {
      expect(
        confirmationGate(tiered(), bg, name, sched({ tools: ["shell_exec"] })),
      ).toEqual({ action: "proceed" });
    }
  });

  it("scheduledToolsNeedingApproval keeps declared order and drops duplicates across the rule's three parts", () => {
    expect(
      scheduledToolsNeedingApproval(tiered(), {
        tools: ["web_search", "shell_exec", "memory_store", "gmail_send", "shell_exec", "file_edit", "unknown_tool_xyz"],
        delivery: "email",
      }),
    ).toEqual(["shell_exec", "gmail_send", "file_edit", "unknown_tool_xyz"]);
  });

  it("the exempt set is exactly the five listed names, each with a Rule-of-Two row", () => {
    expect([...SCHEDULE_APPROVAL_EXEMPT].sort()).toEqual([...EXEMPT].sort());
    for (const name of SCHEDULE_APPROVAL_EXEMPT) {
      expect(Object.keys(RULE_OF_TWO_CLASSIFICATION)).toContain(name);
    }
  });

  it("a parked schedule_task never reaches the registry (no write, so no read-back gate to fail)", async () => {
    const reg = { ...mockRegistry(), ...tiered() } as unknown as import("./registry.js").ToolRegistry;
    const ctx = askable("s-park");
    const out = JSON.parse(
      await createTaskExecutor(reg, ctx)("schedule_task", sched({ tools: ["gmail_send"] })),
    );
    expect(out.error).toBe("CONFIRMATION_REQUIRED");
    expect(reg.execute).not.toHaveBeenCalled();
    expect(ctx.getPendingConfirmation()?.toolName).toBe("schedule_task");
  });
});

// CCP9: argsFingerprint tests
describe("argsFingerprint", () => {
  it("produces deterministic output for same args", () => {
    const fp1 = argsFingerprint({ to: "user27@example.org", subject: "Hello" });
    const fp2 = argsFingerprint({ to: "user27@example.org", subject: "Hello" });
    expect(fp1).toBe(fp2);
  });

  it("sorts keys for order independence", () => {
    const fp1 = argsFingerprint({ z: "1", a: "2" });
    const fp2 = argsFingerprint({ a: "2", z: "1" });
    expect(fp1).toBe(fp2);
  });

  it("truncates to 64 chars", () => {
    const fp = argsFingerprint({
      a: "x".repeat(100),
      b: "y".repeat(100),
    });
    expect(fp.length).toBeLessThanOrEqual(64);
  });

  it("handles empty args", () => {
    expect(argsFingerprint({})).toBe("");
  });
});

// ---------------------------------------------------------------------------
// Operator ruling 2026-10-03 (batch_decompose): a background sub-task may not
// reach a high-risk tool or carrier that its run did not declare.
// ---------------------------------------------------------------------------

describe("undeclared high-risk tools in background sub-tasks (ruling 2026-10-03)", () => {
  const reg = () => ({
    getEffectiveRiskTier: vi.fn(
      (n: string): "low" | "medium" | "high" =>
        ["gmail_send", "google_workspace_cli"].includes(n) ? "high" : "low",
    ),
    has: vi.fn((n: string) => n !== "xpoz__post"),
    annotationsOf: vi.fn(),
  });
  /** A batch child of a scheduled run that declared `declared`. */
  const child = (declared: string[], interactive = false) =>
    new TaskExecutionContext("child", interactive, {
      inheritedDeclaredTools: declared,
    });

  it("an undeclared gmail_send is refused, naming the tool and the schedule", () => {
    expect(confirmationGate(reg(), child(["web_search"]), "gmail_send", { to: "user5@example.com" })).toEqual({
      action: "refuse",
      error: undeclaredToolError("gmail_send"),
      reason: "undeclared_tool",
    });
    expect(undeclaredToolError("gmail_send")).toBe(
      "La herramienta gmail_send requiere la aprobación del operador y el schedule de esta tarea en segundo plano no la declaró, así que esta sub-tarea no puede usarla. No se ejecutó.",
    );
  });

  it("a declared gmail_send proceeds (the schedule is the authorization, as before)", () => {
    expect(
      confirmationGate(reg(), child(["web_search", "gmail_send"]), "gmail_send", { to: "user5@example.com" }),
    ).toEqual({ action: "proceed" });
  });

  it("nested carriers (batch_decompose, schedule_task) and unregistered names are refused when undeclared", () => {
    for (const name of ["batch_decompose", "schedule_task", "xpoz__post"]) {
      expect(confirmationGate(reg(), child(["web_search"]), name, {})).toMatchObject({
        action: "refuse",
        reason: "undeclared_tool",
        error: undeclaredToolError(name),
      });
    }
    // Declared: a carrier passes this check (schedule_task keeps its own).
    expect(
      confirmationGate(reg(), child(["batch_decompose"]), "batch_decompose", {}),
    ).toEqual({ action: "proceed" });
  });

  it("low-risk undeclared tools, and a read call of a mixed tool, are untouched", () => {
    expect(confirmationGate(reg(), child(["web_search"]), "web_read", {})).toEqual({
      action: "proceed",
    });
    expect(
      confirmationGate(reg(), child(["web_search"]), "google_workspace_cli", {
        service: "gmail",
        resource: "users.messages",
        method: "list",
      }),
    ).toEqual({ action: "proceed" });
    expect(
      confirmationGate(reg(), child(["web_search"]), "google_workspace_cli", {
        service: "gmail",
        resource: "users.messages",
        method: "send",
      }).action,
    ).toBe("refuse");
  });

  it("no inherited list (root run, interactive parent) → background behavior unchanged", () => {
    expect(
      confirmationGate(reg(), new TaskExecutionContext("root", false), "gmail_send", {}),
    ).toEqual({ action: "proceed" });
  });

  it("chat / interactive runs are unchanged even if a list is present", () => {
    const chat = new TaskExecutionContext("c", true, {
      routerRoot: true,
      canAskOperator: true,
      chatOrigin: true,
      inheritedDeclaredTools: ["web_search"],
    });
    expect(confirmationGate(reg(), chat, "gmail_send", {})).toEqual({ action: "confirm" });
    expect(confirmationGate(reg(), chat, "batch_decompose", {})).toEqual({ action: "proceed" });
  });

  it("the executor refuses without running the tool, records the refusal on the run, and traces it", async () => {
    const registry = {
      ...reg(),
      execute: vi.fn().mockResolvedValue('{"ok": true}'),
      isDestructiveMcp: vi.fn().mockReturnValue(false),
    } as unknown as import("./registry.js").ToolRegistry;
    const ctx = child(["web_search"]);
    logMock.info.mockClear();
    const out = await createTaskExecutor(registry, ctx)("gmail_send", { to: "user5@example.com" });
    expect(JSON.parse(out)).toEqual({ error: undeclaredToolError("gmail_send") });
    expect(registry.execute).not.toHaveBeenCalled();
    expect(ctx.undeclaredRefusalSink).toEqual(["gmail_send"]);
    expect(traceMock.emitTraceEvent).toHaveBeenCalledWith({
      taskId: "child",
      name: "tool.gated",
      tool: "gmail_send",
      attrs: { decision: "refused_undeclared" },
    });
    // The journal line names the undeclared tool, not a missing conversation.
    const lines = infoLines();
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/not declared/);
    expect(lines[0]).not.toMatch(/no conversation/);
  });
});

describe("memory_forget never runs unattended", () => {
  const registry = new ToolRegistry();
  registry.register(memoryForgetTool);
  const REASON = "motivo largo ".repeat(20);
  const TOPIC = "vivero esmeralda ".repeat(20);
  const byId = { exchange_id: 12, topic: "vivero", reason: "ya no aplica" };
  const bySubject = { subject: "vivero", reason: "ya no aplica" };
  const REFUSED = { action: "refuse", error: NO_FORGET_IN_BACKGROUND_ERROR };

  it("a batch child whose run did not declare it is refused as undeclared, with the reason", () => {
    const run = new TaskExecutionContext("f", false, { inheritedDeclaredTools: ["web_search"] });
    for (const args of [byId, bySubject, {}]) {
      expect(confirmationGate(registry, run, "memory_forget", args)).toEqual({
        action: "refuse",
        error: undeclaredToolError("memory_forget"),
        reason: "undeclared_tool",
      });
    }
  });

  it("a background run is refused whatever the arguments, also when its run declared the tool", () => {
    const runs = [
      new TaskExecutionContext("f", false),
      new TaskExecutionContext("f", false, { routerRoot: true, chatOrigin: true, canAskOperator: true }),
      new TaskExecutionContext("f", false, { inheritedDeclaredTools: ["memory_forget"] }),
    ];
    for (const run of runs) {
      run.isDestructiveUnlocked = () => true;
      for (const args of [byId, bySubject, {}]) {
        expect(confirmationGate(registry, run, "memory_forget", args)).toEqual(REFUSED);
      }
    }
    expect(NO_FORGET_IN_BACKGROUND_ERROR).toBe(
      "Olvidar algo de la memoria requiere que el operador esté presente en el chat y lo confirme ahí. Esta tarea en segundo plano no puede hacerlo. No se ejecutó.",
    );
  });

  it("the executor returns the refusal and does not run the tool", async () => {
    const execute = vi.spyOn(registry, "execute");
    const exec = createTaskExecutor(registry, new TaskExecutionContext("f", false));
    expect(JSON.parse(await exec("memory_forget", byId))).toEqual({ error: NO_FORGET_IN_BACKGROUND_ERROR });
    expect(execute).not.toHaveBeenCalled();
  });

  it("the set holds this tool only, and another high-tier tool still proceeds in a background run", () => {
    expect([...NEVER_UNATTENDED_TOOLS]).toEqual(["memory_forget"]);
    const high = { getEffectiveRiskTier: () => "high" as const, has: () => true, annotationsOf: () => undefined };
    expect(confirmationGate(high, new TaskExecutionContext("f", false), "wp_delete", { id: 7 })).toEqual({
      action: "proceed",
    });
  });

  it("an interactive run asks when it can and is refused as any high-tier tool when it cannot", () => {
    for (const args of [byId, bySubject]) {
      expect(confirmationGate(registry, askable("f"), "memory_forget", args)).toEqual({ action: "confirm" });
      expect(confirmationGate(registry, new TaskExecutionContext("f", true), "memory_forget", args)).toEqual({
        action: "refuse",
        error: NO_CONFIRM_CHANNEL_ERROR,
      });
      expect(
        confirmationGate(registry, new TaskExecutionContext("f", true, { chatOrigin: true }), "memory_forget", args),
      ).toEqual({ action: "refuse", error: NO_CONFIRM_IN_CHAT_ERROR });
    }
  });

  it("the fingerprints of two id calls that differ only in the id differ, for ids of 1 to 15 digits", () => {
    for (const key of ["fact_id", "exchange_id"]) {
      for (let digits = 1; digits <= 15; digits++) {
        const id = Number("1".repeat(digits));
        // The last digit differs: the first one a cut would lose.
        const [a, b] = [id, id + 1].map((n) => argsFingerprint({ reason: REASON, topic: TOPIC, [key]: n }));
        expect(a, `${key}, ${digits} digits`).not.toBe(b);
      }
    }
    expect(argsFingerprint({ fact_id: 7, topic: TOPIC, reason: REASON })).not.toBe(
      argsFingerprint({ exchange_id: 7, topic: TOPIC, reason: REASON }),
    );
  });

  it("a yes for one id does not let another id through", () => {
    const run = askable("f");
    const call = (id: number) => ({ exchange_id: id, topic: TOPIC, reason: REASON });
    const unlocked = argsFingerprint(call(123_456_789_012_345));
    run.isDestructiveUnlocked = (name, fingerprint) => name === "memory_forget" && fingerprint === unlocked;
    const gate = (id: number) => confirmationGate(registry, run, "memory_forget", call(id)).action;
    expect(gate(123_456_789_012_345)).toBe("proceed");
    expect(gate(123_456_789_012_346)).toBe("confirm");
  });
});

describe("mutation recording (queue 4t)", () => {
  it("hands a successful call's result to recordMutationFromResult", async () => {
    recordMutationMock.mockClear();
    const registry = mockRegistry();
    const ctx = new TaskExecutionContext("task-4t-exec");
    const exec = createTaskExecutor(registry, ctx);

    const result = await exec("file_write", { path: "/x" });
    expect(result).toBe('{"ok": true}');
    expect(recordMutationMock).toHaveBeenCalledTimes(1);
    expect(recordMutationMock).toHaveBeenCalledWith(
      "task-4t-exec",
      "file_write",
      { path: "/x" },
      '{"ok": true}',
    );
  });

  it("still hands an Error: result over — the helper decides isError", async () => {
    recordMutationMock.mockClear();
    const registry = mockRegistry();
    vi.mocked(registry.execute).mockResolvedValue("Error: boom");
    const ctx = new TaskExecutionContext("task-4t-exec-err");
    const exec = createTaskExecutor(registry, ctx);

    await exec("file_write", { path: "/x" });
    expect(recordMutationMock).toHaveBeenCalledTimes(1);
    expect(recordMutationMock).toHaveBeenCalledWith(
      "task-4t-exec-err",
      "file_write",
      { path: "/x" },
      "Error: boom",
    );
  });
});
