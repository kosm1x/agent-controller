/**
 * Enrichment service tests — mock memory service and outcomes.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../memory/index.js", () => ({
  getMemoryService: vi.fn().mockReturnValue({
    backend: "hindsight",
    recall: vi
      .fn()
      .mockResolvedValue([
        { content: "Fede prefiere respuestas concisas en español" },
        { content: "Proyecto CRM Azteca en progreso" },
      ]),
  }),
}));

vi.mock("../db/task-outcomes.js", () => ({
  queryOutcomes: vi.fn().mockReturnValue([]),
}));

// v7.7 Spine 3 Phase 3 B2 (R1-W2 fold): enrichment now routes through
// retrieveSkills (vector + keyword fallback) instead of the direct
// findSkillsByKeywords call. The old mock was dead code that masked
// the real test path. Mock the retrieval surface + getSkill lookup.
vi.mock("../db/skills.js", () => ({
  findSkillsByKeywords: vi.fn().mockReturnValue([]),
  getSkill: vi.fn().mockReturnValue(null),
}));

vi.mock("../skills/retrieval.js", () => ({
  retrieveSkills: vi.fn().mockResolvedValue([]),
}));

// pgvector leg: off by default (as in tests without COMMIT_DB_KEY); the
// speed-01 test below turns it on.
const pg = vi.hoisted(() => ({
  enabled: vi.fn(() => false),
  search: vi.fn(async (_embedding: number[], _text: string) => [
    {
      combined_score: 0.9,
      title: "Nota",
      content: "contenido",
      path: "a.md",
      stale: false,
    },
  ]),
}));
vi.mock("../db/pgvector.js", () => ({
  isPgvectorEnabled: pg.enabled,
  pgHybridSearch: pg.search,
  pgRecordAccess: vi.fn(async () => {}),
}));
vi.mock("../inference/embeddings.js", () => ({
  generateEmbedding: vi.fn(async () => [0.1, 0.2]),
}));
const mockInfer = vi.hoisted(() => vi.fn());
vi.mock("../inference/adapter.js", () => ({ infer: mockInfer }));

import { enrichContext } from "./enrichment.js";
import { queryOutcomes } from "../db/task-outcomes.js";

describe("enrichment", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("should return context block with recalled user context", async () => {
    const result = await enrichContext("muéstrame las tareas", "telegram");

    expect(result.contextBlock).toContain("Contexto relevante del usuario");
    expect(result.contextBlock).toContain("concisas en español");
    expect(result.contextBlock).toContain("CRM Azteca");
  });

  it("an empty recall on both banks (MEMORY_RECALL_FLOOR=on, nothing rare) renders no memory block", async () => {
    const { getMemoryService } = await import("../memory/index.js");
    const recall = vi.mocked(getMemoryService().recall);
    recall.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const result = await enrichContext("como va el proyecto esta semana", "telegram");

    expect(recall).toHaveBeenCalledTimes(2);
    expect(result.contextBlock).not.toContain("Contexto relevante del usuario");
    expect(result.contextBlock).not.toContain("Aprendizajes previos");
  });

  it("should return context block starting with newlines", async () => {
    const result = await enrichContext("test", "telegram");

    expect(result.contextBlock.startsWith("\n\n")).toBe(true);
  });

  it("should include tool hints when outcomes have data", async () => {
    vi.mocked(queryOutcomes).mockReturnValue(
      Array.from({ length: 10 }, (_, i) => ({
        id: i,
        task_id: `task-${i}`,
        classified_as: "fast",
        ran_on: "fast",
        tools_used: JSON.stringify(["jarvis_file_read", "jarvis_file_write"]),
        duration_ms: 2000,
        success: 1,
        feedback_signal: "none",
        tags: "[]",
        model_tier: null,
        concern_reason: null,
        concern_detail: null,
        created_at: "2026-03-16",
      })),
    );

    const result = await enrichContext("test", "telegram");

    expect(result.contextBlock).toContain("Herramientas más efectivas");
    expect(result.contextBlock).toContain("jarvis_file_read");
  });

  it("should return matchedSkillIds and confidence", async () => {
    const result = await enrichContext("test", "telegram");

    expect(result.matchedSkillIds).toEqual([]);
    expect(result.confidence).toBe("low");
  });

  it("propagates retrieveSkills hits to matchedSkillIds (R1-W2 fold)", async () => {
    const { retrieveSkills } = await import("../skills/retrieval.js");
    const { getSkill } = await import("../db/skills.js");

    vi.mocked(retrieveSkills).mockResolvedValueOnce([
      {
        skillId: "id-1",
        name: "test-skill",
        description: "desc",
        similarity: 0.9,
        source: "vector",
      },
    ]);
    vi.mocked(getSkill).mockReturnValueOnce({
      id: 1,
      skill_id: "id-1",
      name: "test-skill",
      description: "Send a follow-up",
      trigger_text: "follow-up",
      steps: '["do thing"]',
      tools: '["whatsapp_send"]',
      use_count: 5,
      success_count: 4,
      source: "manual",
      active: 1,
      created_at: "2026-05-19",
      updated_at: "2026-05-19",
    });

    const result = await enrichContext("send follow-up", "telegram");
    expect(result.matchedSkillIds).toEqual(["id-1"]);
    expect(result.contextBlock).toContain("test-skill");
  });

  it("speed-01: pgvector searches the raw message with no LLM query expansion", async () => {
    pg.enabled.mockReturnValue(true);
    try {
      const result = await enrichContext(
        "cuáles son los pendientes del proyecto de ventas",
        "telegram",
      );
      expect(mockInfer).not.toHaveBeenCalled();
      expect(pg.search).toHaveBeenCalledTimes(1);
      expect(pg.search.mock.calls[0]![1]).toBe(
        "cuáles son los pendientes del proyecto de ventas",
      );
      expect(result.contextBlock).toContain(
        "## Contexto semántico (pgvector)\n",
      );
    } finally {
      pg.enabled.mockReturnValue(false);
    }
  });

  it("never injects a NorthStar row from pgvector (retired 2026-11-03)", async () => {
    pg.enabled.mockReturnValue(true);
    pg.search.mockResolvedValueOnce([
      { combined_score: 0.95, title: "Meta Q4", content: "meta retirada", path: "NorthStar/goals/q4.md", stale: false },
      { combined_score: 0.9, title: "Tarea", content: "tarea retirada", path: "northstar/tasks/t.md", stale: false },
      { combined_score: 0.8, title: "Nota", content: "contenido vivo", path: "projects/x/README.md", stale: false },
    ]);
    try {
      const result = await enrichContext("qué metas tengo", "telegram");
      expect(result.contextBlock).toContain("contenido vivo");
      expect(result.contextBlock).not.toContain("retirada");
    } finally {
      pg.enabled.mockReturnValue(false);
    }
  });

  // The real search over a faked network: what the request did decides the state.
  it.each([
    ["a refused response", async () => ({ ok: false, status: 503 }), "error"],
    ["a thrown request", async () => { throw new Error("socket closed"); }, "error"],
    ["an empty match list", async () => ({ ok: true, json: async () => [] }), "empty"],
  ])("%s ends the notes search with its own state", async (_name, reply, outcome) => {
    const real = await vi.importActual<typeof import("../db/pgvector.js")>("../db/pgvector.js");
    const fetchStub = vi.fn(reply);
    vi.stubGlobal("fetch", fetchStub);
    vi.stubEnv("COMMIT_DB_KEY", "test-key");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    pg.enabled.mockReturnValue(true);
    pg.search.mockImplementationOnce(real.pgHybridSearch as unknown as typeof pg.search);
    try {
      const result = await enrichContext("qué notas hay del proyecto", "telegram");
      expect(fetchStub).toHaveBeenCalledTimes(1);
      expect(result.gathered!.notes.outcome).toBe(outcome);
      expect(result.contextBlock).not.toContain("Contexto semántico");
      expect(result.contextBlock).toContain("Contexto relevante del usuario");
    } finally {
      pg.enabled.mockReturnValue(false);
      warn.mockRestore();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });

  it("clears the 1500 ms pgvector timer once the leg finishes", async () => {
    pg.enabled.mockReturnValue(true);
    const setSpy = vi.spyOn(globalThis, "setTimeout");
    const clearSpy = vi.spyOn(globalThis, "clearTimeout");
    try {
      await enrichContext("cuáles son los pendientes del proyecto", "telegram");
      const timers = setSpy.mock.results
        .filter((_, i) => setSpy.mock.calls[i]![1] === 1500)
        .map((r) => r.value);
      expect(timers).toHaveLength(1);
      expect(clearSpy.mock.calls.map((c) => c[0])).toContain(timers[0]);
    } finally {
      setSpy.mockRestore();
      clearSpy.mockRestore();
      pg.enabled.mockReturnValue(false);
    }
  });

  describe("the limit of each recall", () => {
    const MAIN = "Contexto relevante del usuario";
    const LESSONS = "Aprendizajes previos";
    const SKILLS = "Procedimientos conocidos";
    const SKILL = {
      id: 1,
      skill_id: "zz-skill",
      name: "zz-skill",
      description: "zz",
      trigger_text: "zz",
      steps: "[]",
      tools: "[]",
      use_count: 5,
      success_count: 5,
      source: "manual",
      active: 1,
      created_at: "2026-05-19",
      updated_at: "2026-05-19",
    };
    const HIT = { skillId: "zz-skill", name: "zz-skill", description: "zz", similarity: 0.9, source: "vector" as const };
    type Leg = "main" | "lessons" | "skills";

    /** One turn whose `slow` leg answers only when `release` is called; the other two answer at once. */
    async function startTurn(slow: Leg | null, mainRows = [{ content: "zz-main" }]) {
      const { getMemoryService } = await import("../memory/index.js");
      const { retrieveSkills } = await import("../skills/retrieval.js");
      const { getSkill } = await import("../db/skills.js");
      let release = (): void => {};
      const answer = <T>(leg: Leg, value: T): Promise<T> =>
        leg === slow ? new Promise((resolve) => (release = () => resolve(value))) : Promise.resolve(value);
      vi.mocked(getMemoryService().recall)
        .mockReturnValueOnce(answer("main", mainRows))
        .mockReturnValueOnce(answer("lessons", [{ content: "zz-lesson" }]));
      vi.mocked(retrieveSkills).mockReturnValueOnce(answer("skills", [HIT]));
      vi.mocked(getSkill).mockReturnValue(SKILL);
      const turn = { result: undefined as Awaited<ReturnType<typeof enrichContext>> | undefined };
      const done = enrichContext("zz hola", "telegram").then((r) => {
        turn.result = r;
      });
      return { turn, done, release: () => release() };
    }
    const shown = (block: string) => [MAIN, LESSONS, SKILLS].map((heading) => block.includes(heading));

    beforeEach(() => {
      // Not setImmediate: the shadow lookup of precedents schedules one per turn.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    });
    afterEach(async () => {
      vi.useRealTimers();
      const { getSkill } = await import("../db/skills.js");
      vi.mocked(getSkill).mockReturnValue(null);
    });

    it.each<[Leg, boolean[]]>([
      ["main", [false, true, true]],
      ["lessons", [true, false, true]],
      ["skills", [true, true, false]],
    ])("%s: a leg that does not answer costs its own section at 3,000 ms, also when it answers later", async (leg, want) => {
      const { turn, done, release } = await startTurn(leg);
      await vi.advanceTimersByTimeAsync(2999);
      expect(turn.result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(turn.result).toBeDefined();
      await done;
      const result = turn.result!;
      const before = JSON.stringify(result);
      expect(shown(result.contextBlock)).toEqual(want);
      expect(result.gathered!.recallsFailed).toBe(1);
      expect(result.matchedSkillIds).toEqual(leg === "skills" ? [] : ["zz-skill"]);
      expect(result.confidence).toBe(leg === "skills" ? "low" : "high");
      release();
      await vi.advanceTimersByTimeAsync(10);
      expect(JSON.stringify(result) === before).toBe(true);
    });

    it("a leg that answers after its limit, while another is still awaited, is left out", async () => {
      // The notes search is the leg still awaited: its own timer is stopped here.
      const realSet = globalThis.setTimeout;
      const spy = vi
        .spyOn(globalThis, "setTimeout")
        .mockImplementation(((fn: () => void, ms?: number) => realSet(fn, ms === 1500 ? 9000 : ms)) as typeof setTimeout);
      let endSearch = (): void => {};
      pg.enabled.mockReturnValue(true);
      pg.search.mockReturnValueOnce(new Promise((resolve) => (endSearch = () => resolve([]))));
      try {
        const { turn, done, release } = await startTurn("main");
        await vi.advanceTimersByTimeAsync(3000);
        expect(turn.result).toBeUndefined();
        release();
        await vi.advanceTimersByTimeAsync(10);
        endSearch();
        await done;
        expect(shown(turn.result!.contextBlock)).toEqual([false, true, true]);
        expect(turn.result!.gathered!.recallsFailed).toBe(1);
      } finally {
        spy.mockRestore();
        pg.enabled.mockReturnValue(false);
      }
    });

    it("a leg that answers in time with no list costs its own section and counts as failed", async () => {
      const { turn, done } = await startTurn(null, null as never);
      await done;
      expect(shown(turn.result!.contextBlock)).toEqual([false, true, true]);
      expect(turn.result!.gathered!.recallsFailed).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("a turn whose legs all answer leaves no timer and counts no failure", async () => {
      const { turn, done } = await startTurn(null);
      await done;
      expect(shown(turn.result!.contextBlock)).toEqual([true, true, true]);
      expect(turn.result!.gathered!.recallsFailed).toBe(0);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  describe("tool-first guard", () => {
    it("should inject reminder for schedule queries", async () => {
      const result = await enrichContext(
        "Qué reportes tienes programados?",
        "telegram",
      );

      expect(result.contextBlock).toContain("OBLIGATORIO");
      expect(result.contextBlock).toContain("list_schedules");
    });

    it("should inject reminder for task queries", async () => {
      const result = await enrichContext(
        "Qué tareas pendientes hay?",
        "telegram",
      );

      expect(result.contextBlock).toContain("OBLIGATORIO");
      expect(result.contextBlock).toContain("jarvis_file_read");
    });

    it("should inject correction protocol when user says olvidaste", async () => {
      const result = await enrichContext(
        "Olvidaste incluir el reporte de SMCI",
        "telegram",
      );

      expect(result.contextBlock).toContain("Protocolo de corrección");
      expect(result.contextBlock).toContain("regenera desde CERO");
    });

    it("should not inject reminder for generic messages", async () => {
      const result = await enrichContext("Hola, cómo estás?", "telegram");

      expect(result.contextBlock).not.toContain("OBLIGATORIO");
      expect(result.contextBlock).not.toContain("Protocolo de corrección");
    });
  });
});
