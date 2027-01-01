/**
 * Spanish alert text, fed with what the real alert router writes: every metric
 * has a Spanish form, every number and direction survives, and anything
 * unmapped gives null (the caller then sends the stored text).
 */

import { describe, expect, it } from "vitest";
import { alertTextEs } from "./alert-text-es.js";
import { evaluateDeltas } from "./alert-router.js";
import { METRICS } from "./delta-engine.js";
import type { Delta } from "./types.js";

const delta = (d: Partial<Delta>): Delta => ({
  source: "usgs",
  key: "quakes_5plus",
  previous: 1,
  current: 10,
  changeRatio: 4.5,
  severity: "critical",
  ...d,
});

const spanish = (deltas: Delta[]) => {
  const [a] = evaluateDeltas(deltas);
  return { stored: a, es: alertTextEs(a.title, a.body) };
};

/** The numbers with their sign, unit and arrow, in order, without the metric's name. */
const figures = (change: string) => change.match(/[↑↓→]|[+-]?\d+(?:\.\d+)?(?:e[+-]\d+)?[%x]?/gu);
const afterLabel = (line: string) => line.slice(line.indexOf(": ") + 2);
const afterKey = (body: string) => body.slice(body.indexOf(" "));

const ENGLISH = /changed|from|observation|ratio|signals|critical|moderate|\bhigh\b|N\/A|_/;

describe("alertTextEs", () => {
  it.each(METRICS.map((m) => [`${m.source}/${m.key}`, m] as const))(
    "%s has a Spanish form, alone and in a batch, with the same figures",
    (name, m) => {
      const cases = [
        { previous: 12.5, current: 17.25, changeRatio: 3.8 },
        { previous: 17.25, current: 12.5, changeRatio: 2.76 },
        { previous: -0.3, current: -1.46, changeRatio: 1.16 },
        { previous: 5, current: 5, changeRatio: 0 },
        { previous: null, current: 1e-7, changeRatio: 0 },
      ];
      for (const c of cases) {
        const { stored, es } = spanish([delta({ source: m.source, key: m.key, ...c })]);
        expect(es, `${name}: add its Spanish form to METRIC_ES`).not.toBeNull();
        expect(figures(afterLabel(es!.title))).toEqual(figures(afterLabel(stored.title)));
        expect(figures(es!.body)).toEqual(figures(afterKey(stored.body)));
        expect(`${es!.title}\n${es!.body}`).not.toMatch(ENGLISH);
      }

      const d = delta({ source: m.source, key: m.key, previous: 5, current: 15, severity: "moderate" });
      const { stored, es } = spanish([d, { ...d, previous: 15, current: 5 }, { ...d, previous: null }]);
      expect(stored.tier).toBe("PRIORITY");
      expect(es, `${name}: its domain needs a Spanish form in DOMAIN_ES`).not.toBeNull();
      expect(figures(es!.title)).toEqual(figures(stored.title));
      expect(es!.body.split("\n").map((l) => figures(afterLabel(l)))).toEqual(
        stored.body.split("\n").map((l) => figures(afterLabel(l))),
      );
      expect(`${es!.title}\n${es!.body}`).not.toMatch(ENGLISH);
    },
  );

  it("the exact text of each shape", () => {
    expect(spanish([delta({})]).es).toEqual({
      title: "🔴 Sismos fuertes, de magnitud cinco o más: 1 ↑ 10 (cambio +9)",
      body: "Pasó de 1 a 10 (gravedad crítica, 4.5x el umbral de aviso)",
    });
    expect(
      spanish([delta({ source: "frankfurter", key: "MXN", previous: 18, current: 17, changeRatio: 2.78, severity: "high" })]).es,
    ).toEqual({
      title: "🟠 Pesos mexicanos por dólar: 18 ↓ 17 (-5.6%)",
      body: "Pasó de 18 a 17 (gravedad alta, 2.78x el umbral de aviso)",
    });
    expect(spanish([delta({ previous: null })]).es).toEqual({
      title: "🔴 Sismos fuertes, de magnitud cinco o más: 10 (primera observación)",
      body: "Pasó de sin dato previo a 10 (gravedad crítica, 4.5x el umbral de aviso)",
    });
  });

  it("anything not mapped with certainty gives null, never half a translation", () => {
    const good = spanish([delta({})]).stored;
    const moderate = delta({ severity: "moderate" });
    const batch = spanish([moderate, moderate, moderate]).stored;
    expect(alertTextEs(good.title, good.body)).not.toBeNull();
    expect(alertTextEs(batch.title, batch.body)).not.toBeNull();
    for (const [title, body] of [
      ["test", "test"],
      [good.title.replace("quakes_5plus", "new_metric"), good.body.replace("quakes_5plus", "new_metric")],
      [good.title, "Magnitude 7.2 earthquake"],
      [good.title, good.body.replace("critical", "severe")],
      [good.title, good.body.replace("quakes_5plus", "VIX")],
      [good.title, `${good.body} more`],
      [good.title.replace("+9", "nine"), good.body],
      [good.title.replace("10", "NaN"), good.body],
      [batch.title.replace("weather", "sports"), batch.body],
      [batch.title, `${batch.body}\n  usgs/new_metric: 1 ↑ 2 (Δ +1)`],
      [batch.title, batch.body.split("\n").slice(1).join("\n")],
      [batch.title, batch.body.replace("usgs/quakes_5plus", "usgs/new_metric")],
    ]) {
      expect(alertTextEs(title, body), `${title} | ${body}`).toBeNull();
    }
  });
});
