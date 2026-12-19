import { describe, expect, it } from "vitest";
import { sanitizeDeliverable } from "./deliverable-filter.js";

const BODY =
  "Tres hallazgos: el volumen subió, el costo bajó y la cola de pendientes quedó vacía al cierre del día.";

describe("sanitizeDeliverable — pass order and pass inputs (lift pins)", () => {
  it("the preamble pass runs before the narration peel: a preamble kept as content is not dropped after the peel", () => {
    const r = sanitizeDeliverable(
      `Voy a revisar el reporte.\n\nStep 1 listo.\n## Informe\n\n${BODY}`,
    );
    expect(r).toEqual({
      text: `Step 1 listo.\n## Informe\n\n${BODY}`,
      stripped: ["narration:1"],
      failureKind: undefined,
      englishLeading: false,
      failureLine: undefined,
    });
  });

  it("the preamble pass works on the text left by the marker cuts and labels only itself", () => {
    const r = sanitizeDeliverable(
      `Let me load the schemas first. Step 1 done. Procediendo con Step 2.\n## Informe\nGoal completed ✅\n${BODY}`,
    );
    expect(r).toEqual({
      text: `## Informe\n\n${BODY}`,
      stripped: ["goal_banner", "preamble"],
      failureKind: undefined,
      englishLeading: false,
      failureLine: undefined,
    });
  });

  it("the narration peel works on the text left by the marker cuts and counts every peeled sentence", () => {
    const r = sanitizeDeliverable(
      `STATUS: DONE\nVoy a revisar el reporte. Ahora escribo el resumen.\n\n${BODY}`,
    );
    expect(r).toEqual({
      text: BODY,
      stripped: ["status_line", "narration:2"],
      failureKind: undefined,
      englishLeading: false,
      failureLine: undefined,
    });
  });
});
