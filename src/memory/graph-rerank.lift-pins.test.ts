/**
 * Pins for the greedy selection step of rerankByCoherence: the per-link bonus
 * and its cap act as two different numbers, the selection works on the
 * score-sorted list whatever the input order, and ties keep the earlier item.
 */

import { describe, it, expect, vi } from "vitest";

vi.mock("../db/projects.js", () => ({
  listProjects: () =>
    ["cuatro-flor", "pipesong", "vlmp", "pulso-aura-upfront"].map((slug) => ({
      slug,
      name: slug,
      config: {},
    })),
}));

import { rerankByCoherence, type RerankableItem } from "./graph-rerank.js";

interface TestItem extends RerankableItem {
  id: string;
}

function item(id: string, content: string, score: number): TestItem {
  return { id, content, _score: score };
}

// a, b, d share one project; c stands alone.
const A = item("a", "cuatro-flor día 1 completé el reporte", 0.9);
const B = item("b", "cuatro-flor día 2 terminé la investigación", 0.68);
const C = item("c", "pipesong bug en audio bloqueado", 0.7);
const D = item("d", "cuatro-flor día 3 deployed a producción", 0.6);

describe("rerankByCoherence greedy selection (lift pins)", () => {
  it("applies the per-link bonus up to its cap: two links lift d over c", () => {
    // Step 1: b = 0.68 * 1.1 = 0.748 beats c = 0.7. Step 2: d has two links,
    // min(2 * 0.1, 0.2) = 0.2, so 0.6 * 1.2 = 0.72 beats c. With the two
    // numbers exchanged d would get min(2 * 0.2, 0.1) and stay below c.
    const result = rerankByCoherence([A, B, C, D], {
      connectivityBonus: 0.1,
      maxBonus: 0.2,
    });
    expect(result.reranked).toEqual([
      { ...A },
      { ...B },
      { ...D },
      { ...C, _score: 0.6 * 0.99 },
    ]);
    expect(result.coherence).toBe(0.5);
  });

  it("selects over the score-sorted list whatever order the items arrive in", () => {
    const result = rerankByCoherence([D, C, B, A], {
      connectivityBonus: 0.1,
      maxBonus: 0.2,
    });
    expect(result.reranked).toEqual([
      { ...A },
      { ...B },
      { ...D },
      { ...C, _score: 0.6 * 0.99 },
    ]);
    expect(result.coherence).toBe(0.5);
  });

  it("keeps the earlier item on an exact tie of combined scores", () => {
    const x = item("x", "cuatro-flor día 1 completé el reporte", 0.5);
    const y = item("y", "pipesong bug en audio bloqueado", 0.5);
    const z = item("z", "vlmp listo para demo, terminé la UI", 0.5);
    const w = item("w", "Trabajando en pulso-aura-upfront, completé el día 1", 0.5);
    const result = rerankByCoherence([x, y, z, w]);
    expect(result.reranked.map((r) => r.id)).toEqual(["x", "y", "z", "w"]);
    expect(result.reranked.map((r) => r._score)).toEqual([0.5, 0.5, 0.5, 0.5]);
    expect(result.coherence).toBe(0);
  });

  it("counts links against every earlier pick, not only the first", () => {
    // v (vlmp) is picked first and links to nothing. b2 (cuatro-flor) is picked
    // second. x (cuatro-flor) links only to b2, the LATER pick: 0.6 * 1.05 =
    // 0.63 beats the unlinked y at 0.62. Counted against v alone, x stays 0.6.
    const v = item("v", "vlmp listo para demo, terminé la UI", 0.9);
    const b2 = item("b2", "cuatro-flor día 1 completé el reporte", 0.8);
    const x = item("x", "cuatro-flor día 3 deployed a producción", 0.6);
    const y = item("y", "pipesong bug en audio bloqueado", 0.62);
    const result = rerankByCoherence([v, b2, y, x]);
    expect(result.reranked).toEqual([
      { ...v },
      { ...b2 },
      { ...x },
      { ...y, _score: 0.6 * 0.99 },
    ]);
  });
});
