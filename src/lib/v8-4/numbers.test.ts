/**
 * V8.4 numbers-provenance audit (Phase 3 calibration): claim-class figures
 * are looked up in the run's tool-output corpus by digits OR by value in any
 * format; identifiers, years, times, list numbering and tiny bare counts are
 * not candidates; estimate/calculation lines and provenance-marked blocks are
 * not unverified; the collector is capped and freed per task.
 */
import { afterEach, describe, expect, it } from "vitest";
import {
  _resetToolEvidence,
  annotateUnverified,
  auditNumbers,
  blockAround,
  CHECKABLE_SOURCE_RE,
  EVIDENCE_TOOL_RE,
  extractFigures,
  formatUnverifiedFooter,
  numbersAnnotateEnabled,
  peekToolEvidence,
  recordInjectedEvidence,
  recordToolEvidence,
  recordWriteOutcome,
  takeHiddenWriteFailures,
  takeToolEvidence,
  takeWriteOutcome,
  writeFailureMode,
} from "./numbers.js";

afterEach(() => _resetToolEvidence());

describe("auditNumbers", () => {
  it("verifies numbers present in the corpus (comma-insensitive) and flags the rest", () => {
    const text =
      "Se cargaron 1,741 hallazgos (436 marcas, 98.2% de cobertura) por $12,500 MXN; 34 filas nuevas.";
    const corpus = [
      '{"findings":1741,"marcas":436}',
      "coverage: 98.2%",
      "amount 12500",
    ];
    const audit = auditNumbers(text, corpus);
    expect(audit.found).toEqual(["1,741", "436", "98.2%", "$12,500 MXN", "34"]);
    expect(audit.unverified).toEqual(["34"]);
    expect(audit.unverifiedFigures[0]).toMatchObject({
      raw: "34",
      kind: "count",
      value: 34,
    });
  });

  it("skips identifiers, versions, dates/times, bare years and small bare numbers", () => {
    const text =
      "V8.4 shipped 2026-08-16 at 12:01; task #157, commit ec8d9dd, 3 tareas, año 2025, v0.3.1.\n| 11 | Puebla | ✅ |\n| 12 | Necaxa | ✅ |\nClub 23, multiplica por 1.5, proficiency 2.5 / 10, BMI 40+.";
    const audit = auditNumbers(text, []);
    expect(audit.found).toEqual([]);
  });

  it("keeps small numbers when they carry a unit ($, %)", () => {
    const audit = auditNumbers("subió 5% y costó $7", ["5%"]);
    expect(audit.found).toEqual(["5%", "$7"]);
    expect(audit.unverified).toEqual(["$7"]);
  });

  it("dedupes repeated numbers and normalizes units in the lookup", () => {
    const audit = auditNumbers("88 filas; again 88 filas; 21.5% share.", [
      "gmail_send: 88",
      "share=21.5",
    ]);
    expect(audit.found).toEqual(["88", "21.5%"]);
    expect(audit.unverified).toEqual([]);
  });

  it("accepts the same value written in another format (shadow FP class 1)", () => {
    const corpus = [
      "GSK to acquire Nuvalent for $7.8B",
      "volume 45,512,300",
      "score: 94",
      "ratio 0.4",
      "MXN 16.9 per USD",
    ];
    const audit = auditNumbers(
      "Adquisición por $7,800M; volumen 45.5M acciones; 94.0 registros; 40% del total; tipo de cambio 16.90 pesos.",
      corpus,
    );
    expect(audit.unverified).toEqual([]);
  });

  it("flags figures from memory: currency, magnitude, count nouns, percent, ≥4-digit plain", () => {
    const text =
      "Tubi tiene 80M+ usuarios; 71% de supervivencia; 7,000+ sucursales; multa de $200,000 USD diarios; 12000 en total.";
    const audit = auditNumbers(text, ["nothing relevant 2026"]);
    expect(audit.unverified).toEqual([
      "80M",
      "71%",
      "7,000",
      "$200,000 USD",
      "12000",
    ]);
    expect(audit.unverifiedFigures.map((f) => f.kind)).toEqual([
      "magnitude",
      "percent",
      "count",
      "currency",
      "plain",
    ]);
  });

  it("treats a block with fuente:/calc:/supuesto:/URL as sourced", () => {
    const text = [
      "Ventas Q2: $1,200,000 MXN.",
      "fuente: https://example.com/reporte-q2",
      "",
      "Margen 35% (calc: utilidad / ventas).",
      "",
      "| Región | Sucursales |",
      "| Norte | 7,000 |",
      "Fuente: DENUE 2026 vía shell_exec",
      "",
      "Usuarios activos: 80M",
    ].join("\n");
    const audit = auditNumbers(text, []);
    expect(audit.unverified).toEqual(["80M"]);
  });

  it("exempts estimate / proposal / shown-calculation lines and code fences", () => {
    const text = [
      "Presupuesto sugerido: $50,000 (aprox.)",
      "%Δ = (762.60 - 769.06) / 769.06 = -0.84%",
      "Propongo 20 tickers por sector, ~$2M de cap mínima",
      "```",
      "total = 12345 registros",
      "```",
      "Dato duro: $9,999 USD",
      "commit `5131739` y `total=99999`",
    ].join("\n");
    const audit = auditNumbers(text, []);
    expect(audit.unverified).toEqual(["$9,999 USD"]);
  });

  it("does not exempt a line because it contains a hyphenated date", () => {
    const audit = auditNumbers("El 2026-08-16 cerró en $1,234 USD.", []);
    expect(audit.unverified).toEqual(["$1,234 USD"]);
  });

  it("a day or month repeated from a dated line is not a figure, in chat or in an artifact", () => {
    for (const text of [
      "[2026-03-14] cambió el proveedor",
      "Eso quedó guardado el 2026-03-14.",
      "Ese dato es de [2026-03] y puede haber cambiado.",
      "ventas: [2026-03-14] y [2026-11] clientes",
      "2026-03 ventas; 2026-11-25 registros",
      "Lo anotaste el 14 de marzo de 2026.",
    ]) {
      expect(auditNumbers(text, []).found, text).toEqual([]);
      expect(auditNumbers(text, [], { includeCode: true }).found, text).toEqual([]);
    }
    // The figure beside the day is still looked up.
    expect(auditNumbers("[2026-03-14] eran 34 filas", []).unverified).toEqual(["34"]);
  });

  it("a figure equal to the day, month or year of a bracketed date in the evidence is unverified", () => {
    const day = "- [2026-03-14] cambió el proveedor";
    const month = "- **proveedor**: Acme [2026-11]";
    for (const [text, raw, evidence] of [
      ["Hay 14 clientes.", "14", day],
      ["Subió 14% este mes.", "14%", day],
      ["Hay 2,026 clientes.", "2,026", day],
      ["Hay 11 clientes.", "11", month],
      ["Hay 2,026 clientes.", "2,026", month],
    ] as const) {
      expect(auditNumbers(text, []), text).toMatchObject({ found: [raw], unverified: [raw] });
      expect(auditNumbers(text, [evidence]), text).toMatchObject({ found: [raw], unverified: [raw] });
    }
    // A figure that is no part of the date is unverified.
    expect(auditNumbers("Hay 15 clientes.", [day]).unverified).toEqual(["15"]);
  });

  it("a figure that also stands outside the bracketed date on its evidence line is supported", () => {
    for (const [text, raw, evidence] of [
      ["Hay 14 clientes.", "14", "- [2026-03-14] eran 14 clientes"],
      ["Hay 11 clientes.", "11", "- **clientes**: 11 [2026-11]"],
      ["Hay 2,026 clientes.", "2,026", "1. [2026-03-14] eran 2,026 clientes"],
      ["Vale $7,800M.", "$7,800M", "- [2026-03-14] vale $7.8B"],
    ] as const) {
      expect(auditNumbers(text, [evidence]), text).toMatchObject({ found: [raw], unverified: [] });
    }
  });

  it("a bracketed date does not join the digits on its two sides", () => {
    expect(auditNumbers("Hay 56 clientes.", ["5[2026-03-14]6"])).toMatchObject({ found: ["56"], unverified: ["56"] });
  });

  it("an unbracketed date in the evidence is ordinary text", () => {
    for (const text of ["Hay 14 clientes.", "Hay 11 clientes.", "Hay 2,026 clientes."]) {
      expect(auditNumbers(text, ["corte del 2026-11-14"]).unverified, text).toEqual([]);
    }
  });

  it("a figure equal to a part of a bracketed day and time in the evidence is unverified; one beside it is supported", () => {
    const line = "[2026-03-14 21:07] Usuario: cambió el proveedor";
    for (const raw of ["14", "21", "2,026"]) {
      expect(auditNumbers(`Hay ${raw} clientes.`, [line]), raw).toMatchObject({ found: [raw], unverified: [raw] });
    }
    expect(auditNumbers("Hay 21 clientes.", [`${line}, eran 21 clientes`])).toMatchObject({ found: ["21"], unverified: [] });
    expect(auditNumbers("Hay 56 clientes.", ["5[2026-03-14 21:07]6"]).unverified).toEqual(["56"]);
  });

  it("a bracket that is not exactly a day, a day and time or a month keeps its numbers as evidence", () => {
    for (const [text, evidence] of [
      ["Hay 14 clientes.", "[nota 14] cambió el proveedor"],
      ["Hay 12,345 clientes.", "[12345] cambió el proveedor"],
      ["Hay 2,026 clientes.", "[2026] cambió el proveedor"],
      ["Hay 14 clientes.", "[2026-3-14] cambió el proveedor"],
      ["Hay 14 clientes.", "[2026-03-14 10:00:30] cambió el proveedor"],
      ["Hay 14 clientes.", "[2026-03-14 10] cambió el proveedor"],
    ] as const) {
      expect(auditNumbers(text, [evidence]).unverified, evidence).toEqual([]);
    }
  });

  it("a reply that repeats the bracketed day of its evidence has no figure to verify", () => {
    const evidence = ["- [2026-03-14] cambió el proveedor"];
    expect(auditNumbers("[2026-03-14] cambió el proveedor", evidence).found).toEqual([]);
    expect(auditNumbers("El proveedor cambió el 2026-03-14.", evidence).found).toEqual([]);
  });

  it("a one-digit figure equal to a zero-padded day or month of a dated evidence line is not supported by it", () => {
    const evidence = ["- [2026-03-04] cambió el proveedor", "- **proveedor**: Acme [2026-03]"];
    expect(auditNumbers("Subió 3% y costó $4.", evidence)).toMatchObject({
      found: ["3%", "$4"],
      unverified: ["3%", "$4"],
    });
  });

  it("a one-digit count is not a figure, with or without a dated evidence line", () => {
    expect(auditNumbers("Hay 3 clientes.", []).found).toEqual([]);
    expect(auditNumbers("Hay 3 clientes.", ["- [2026-03-14] cambió el proveedor"]).found).toEqual([]);
  });
});

describe("recordToolEvidence: a long text keeps its first and last 4,096 characters", () => {
  const HALF = 4096;
  const TAG = "[2026-03-14]";
  const FIGURES = "Hay 2,026 clientes, 14 clientes y subió 3%.";
  const kept = (text: string) => {
    _resetToolEvidence();
    recordToolEvidence("cut", text);
    return takeToolEvidence("cut");
  };
  /** A long text whose head cut falls after the first `at` characters of `piece`. */
  const headCut = (piece: string, at: number) => "x".repeat(HALF - at - 1) + " " + piece + " " + "y".repeat(3 * HALF);
  /** A long text whose tail starts `at` characters into `piece`. */
  const tailCut = (piece: string, at: number) => "x".repeat(3 * HALF) + " " + piece + " " + "y".repeat(HALF - (piece.length - at) - 1);

  it("a bracketed date split at either edge supports no figure", () => {
    for (const at of ["[2026".length, "[2026-03".length, "[2026-03-14".length]) {
      for (const [edge, text] of [["head", headCut(TAG, at)], ["tail", tailCut(TAG, at)]] as const) {
        const corpus = kept(text);
        expect(corpus, `${edge} ${at}`).toHaveLength(1);
        expect(/\d/.test(corpus[0]!), `${edge} ${at}`).toBe(false);
        expect(auditNumbers(FIGURES, corpus).unverified, `${edge} ${at}`).toEqual(["2,026", "14", "3%"]);
      }
    }
    // The tail starting right after the opening bracket.
    expect(/\d/.test(kept(tailCut(TAG, 1))[0]!)).toBe(false);
  });

  it("a cut outside a bracketed date keeps both halves as they are", () => {
    for (const text of [
      headCut(TAG, TAG.length),
      headCut(TAG, 0),
      tailCut(TAG, 0),
      headCut("[nota 14 de marzo]", "[nota 14".length),
      tailCut("eran 2,026 clientes", "eran ".length),
    ]) {
      expect(kept(text)).toEqual([`${text.slice(0, HALF)} … ${text.slice(-HALF)}`]);
    }
    expect(auditNumbers("Hay 14 clientes.", kept(headCut("[nota 14 de marzo]", "[nota 14".length))).unverified).toEqual([]);
  });
});

describe("R1 audit calibration (2026-08-23 corpus classes)", () => {
  it("does not flag plan counts, ports/PIDs, thresholds, idiomatic 100%, deltas, spec ids, tech units, ranges' first half, ledger lines", () => {
    const text = [
      "¿Arrancamos con el Paso A — las 4 páginas faltantes? Top 5 empresas a seguir.",
      "El demo está corriendo en PID 776741 en el puerto 3001; HIPAA, GDPR, SOC 2, ISO 27001.",
      "Underperforming Skills (active, <40% success on 5+ uses); h-24 → h-36 (144px, +50%).",
      "tipografía 100% garantizada; el archivo tiene 10619 chars y 3,400 tokens.",
      "cotiza en $0.00–$0.01 y el rango 10–20% se mantiene.",
      "✔ Verificado: KB logs/x.md (sha d6474a8e, 10619 chars, 2026-08-23 05:31:19)",
      "los 4 archivos tienen:",
      "1. Nav viejo",
      "ver [ventas 8,900 unidades](notas.md)",
    ].join("\n");
    const audit = auditNumbers(text, []);
    expect(audit.unverified).toEqual(["$0.01", "20%"]);
  });

  it("parses Spanish separators and signed figures to their real values", () => {
    const figs = extractFigures(
      "Cayó 1,5 millones; hace 3.800 millones de años; perdió -45,000 pesos y −12% de margen; 1.234,56 euros; 1,234.5 USD.",
    );
    expect(figs.map((f) => [f.raw, f.value])).toEqual([
      ["1,5 millones", 1.5e6],
      ["3.800 millones", 3.8e9],
      ["-45,000 pesos", -45000],
      ["−12%", -12],
      ["1.234,56 euros", 1234.56],
      ["1,234.5 USD", 1234.5],
    ]);
    // Signed figures verify against their unsigned evidence.
    expect(
      auditNumbers("perdió -45,000 pesos y −12% de margen", ["loss: 45000; margin -12"]).unverified,
    ).toEqual([]);
  });

  it("0.35 in the text matches 35% in the evidence; 94 never matches inside 10.0.94.0", () => {
    expect(auditNumbers("margen 0.35 de 1,200 ventas", ["35%", "1200"]).unverified).toEqual([]);
    expect(auditNumbers("quedan 94 filas", ["host 10.0.94.0 reachable"]).unverified).toEqual(["94"]);
  });

  it("counts below 10 are not claims; a figure in backticks is still a figure; a hash in backticks is not", () => {
    expect(auditNumbers("3 hospitales y 12 hospitales", []).unverified).toEqual(["12"]);
    expect(auditNumbers("Ingresos `$9,400,000` confirmados; commit `5131739`.", []).unverified).toEqual(["$9,400,000"]);
  });

  it("requires CHECKABLE provenance: fuente: memoria, a URL elsewhere in the paragraph, and 'por ejemplo' do not source a figure", () => {
    const text = [
      "Ingresos: $9,400,000.",
      "fuente: memoria",
      "",
      "El mercado vale $5.16B y crecerá 42%.",
      "Ver https://google.com para más.",
      "",
      "Por ejemplo, cerramos con $7,700,000 confirmados.",
      "",
      "Ventas Q2: $1,200,000 MXN. fuente: shell_exec wc -l ventas.csv",
      "",
      "| Métrica | Valor | Fuente |",
      "| Usuarios | 80M | INEGI 2024 |",
    ].join("\n");
    expect(auditNumbers(text, []).unverified).toEqual(["$9,400,000", "$5.16B", "42%", "$7,700,000"]);
  });

  it("a figure already marked (sin verificar) stays unverified (artifacts) but is not re-marked (chat)", () => {
    const text = "Ventas de 45,000 unidades (sin verificar) y 12,000 clientes.";
    const audit = auditNumbers(text, []);
    expect(audit.unverified).toEqual(["45,000", "12,000"]);
    const out = annotateUnverified(text, audit);
    expect(out.text).toBe("Ventas de 45,000 unidades (sin verificar) y 12,000 clientes (sin verificar).");
    expect(out.annotated).toBe(1);
  });
});

describe("R2 audit folds", () => {
  it("C-5: the incident shape '| Filas | 34 |' is a claim (pipe = 'noun before'); a bare cell without a count noun is not (R3 W-2: 12/13 FP on the corpus); '1250 filas' is a count, 'Ventas | 2025' a year", () => {
    const text = "| Métrica | Valor |\n|---|---|\n| Filas | 34 |\n| Columnas | 12 |\n| Año | 2025 |\n| Nulos | 850 |\n| 1 | Jalisco | 2867 | $9,400,000 |";
    expect(auditNumbers(text, []).unverified).toEqual(["34", "$9,400,000"]);
    expect(auditNumbers("Procesamos 1250 filas.", []).unverified).toEqual(["1250"]);
    expect(auditNumbers("Ventas | 2025 | Norte", []).unverified).toEqual([]);
  });

  it("W-2: '2.500 clientes' is 2,500; MDP/MDD are currency magnitudes", () => {
    const figs = extractFigures("Tenemos 2.500 clientes activos y 9,4 MDP de ingresos; 1.2 MDD en deuda.");
    expect(figs.map((f) => [f.raw, f.value, f.kind])).toEqual([
      ["2.500", 2500, "count"],
      ["9,4 MDP", 9.4e6, "currency"],
      ["1.2 MDD", 1.2e6, "currency"],
    ]);
  });

  it("W-1: code blocks are audited for artifacts (includeCode) but not for chat", () => {
    const text = "Resultado:\n\n```json\n{\"ingresos\": 9400000}\n```\n";
    expect(auditNumbers(text, []).found).toEqual([]);
    expect(auditNumbers(text, [], { includeCode: true }).unverified).toEqual(["9400000"]);
  });

  it("W-4/W-5: 'fuente: a/b' and 'https://memoria' are not checkable; $0.35 never matches a bare 35", () => {
    expect(auditNumbers("Ingresos: $9,400,000.\nfuente: el equipo/ventas", []).unverified).toEqual(["$9,400,000"]);
    expect(auditNumbers("Ingresos: $9,400,000.\nfuente: https://memoria", []).unverified).toEqual(["$9,400,000"]);
    expect(auditNumbers("Ingresos: $9,400,000.\nfuente: /root/claude/x/ventas.csv", []).unverified).toEqual([]);
    expect(auditNumbers("$0.35 por acción", ["nada 35 aqui"]).unverified).toEqual(["$0.35"]);
    expect(auditNumbers("ratio 0.35 del total", ["35% share"]).unverified).toEqual([]);
  });
});

describe("R3/R4 pins", () => {
  it("C-2: an all-digit git SHA in backticks is never a figure, even in an artifact", () => {
    expect(auditNumbers("commit `6486327` y `3320604`; hash `9705377abc`", [], { includeCode: true }).found).toEqual([]);
    expect(auditNumbers("total `1234567` registros", [], { includeCode: true }).found).toEqual([]);
    expect(auditNumbers("total `$1,234,567`", [], { includeCode: true }).found).toEqual(["$1,234,567"]);
  });

  it("W-1: 'clientes: 2.500' in a tool result verifies '2.500 clientes' in the text (both readings)", () => {
    expect(auditNumbers("Tenemos 2.500 clientes.", ["clientes: 2.500"]).unverified).toEqual([]);
    expect(auditNumbers("Tenemos 2.500 clientes.", ["clientes: 2.5"]).unverified).toEqual(["2.500"]);
  });
});

describe("2026-09-23 corpus pins (694 marks / 30d)", () => {
  it("a bare zero is not a claim in chat (no corpus lookup can verify it: 39 marks) but stays one in an artifact, where fuente: can source it", () => {
    const text = "| swarm | 1 | 0 | **0%** |\nPrecio $0 para compradores; extremos $0.00 o $1.00; 0.0% de error; 0,0 % de caída.";
    expect(auditNumbers(text, []).found).toEqual(["$1.00"]);
    expect(auditNumbers("$0 de deuda y 0% de morosidad", [], { includeCode: true }).unverified).toEqual(["$0", "0%"]);
    // Not zero: a leading 0 with a real fraction is still a figure.
    expect(auditNumbers("cotiza en $0.35 y cae 0.5%", []).unverified).toEqual(["$0.35", "0.5%"]);
  });

  it("'<integer> B' is a byte size only next to a file cue; otherwise B stays billions", () => {
    expect(auditNumbers("| `sanofi.svg` | SVG vectorial | 4,758 B |\nlogo.png pesa 20980 B", []).found).toEqual([]);
    expect(auditNumbers("mide 20980 B (logo.png)", []).found).toEqual([]); // cue after the number
    // With a file cue: a decimal, a trailing currency word, a count noun, or a cue on another line keep billions.
    expect(auditNumbers("archivo.pdf: mercado 2.5 B", []).unverified).toEqual(["2.5 B"]);
    for (const t of ["informe.pdf: 20 B dólares", "informe.pdf: 3 B de usuarios", "ingresos 20 B dólares\nver anexo.pdf"])
      expect(auditNumbers(t, []).found.length, t).toBe(1);
    expect(auditNumbers("Plan 2025: $29.9 B; ventas 23.9B KRW; mercado 2.5 B", []).unverified).toEqual(["$29.9 B", "23.9B", "2.5 B"]);
    // No file cue, or a prefix currency / no space: billions.
    expect(auditNumbers("capex.pdf: $5 B y 6B", []).unverified).toEqual(["$5 B", "6B"]);
    for (const t of ["ingresos de 5 B USD", "20 B de dólares", "US$5 B", "3 B de usuarios", "| Ingresos | 12 B |"])
      expect(auditNumbers(t, []).found.length, t).toBe(1);
  });
});

describe("extractFigures / blockAround", () => {
  it("reports positions usable for inline edits", () => {
    const text = "Cap de $10,600 M y 94 filas.";
    const figs = extractFigures(text);
    expect(
      figs.map((f) => [f.raw, text.slice(f.index, f.index + f.raw.length)]),
    ).toEqual([
      ["$10,600 M", "$10,600 M"],
      ["94", "94"],
    ]);
    expect(figs[0]!.value).toBe(10.6e9);
  });

  it("returns the table plus one adjacent line for a figure in a table", () => {
    const text = "Intro\n\n| a | 1,500 |\n| b | 2,500 |\nfuente: x\n\nOutro";
    expect(blockAround(text, text.indexOf("2,500"))).toBe(
      "| a | 1,500 |\n| b | 2,500 |\nfuente: x",
    );
    expect(blockAround(text, 0)).toBe("Intro");
  });
});

describe("annotateUnverified", () => {
  it("marks the first occurrence inline, is idempotent, caps at 8 and counts the rest", () => {
    const text = "Tubi tiene 80M usuarios y 71% de retención; repito 80M.";
    const once = annotateUnverified(text, auditNumbers(text, []));
    expect(once.text).toBe(
      "Tubi tiene 80M usuarios (sin verificar) y 71% (sin verificar) de retención; repito 80M.",
    );
    expect(once.annotated).toBe(2);
    const twice = annotateUnverified(once.text, auditNumbers(once.text, []));
    expect(twice.text).toBe(once.text);
    expect(twice.annotated).toBe(0);

    const many = Array.from(
      { length: 11 },
      (_, i) => `$${i + 1},${100 + i} USD`,
    ).join("; ");
    const out = annotateUnverified(many, auditNumbers(many, []));
    expect(out.annotated).toBe(8);
    expect(out.text).toMatch(/⚠️ Y 3 cifras más sin respaldo/);
    expect(out.text.startsWith("$1,100 USD (sin verificar)")).toBe(true);
  });
});

describe("expand_read (2026-10-15)", () => {
  it("counts as an evidence tool and as a checkable source, with or without a URL", () => {
    expect(EVIDENCE_TOOL_RE.test("expand_read")).toBe(true);
    expect(CHECKABLE_SOURCE_RE.test("expand_read https://example.com/x")).toBe(true);
    expect(CHECKABLE_SOURCE_RE.test("expand_read precio del plan")).toBe(true);
  });
});

describe("tool-evidence collector", () => {
  it("records per task, digests long items, caps the total, and frees on take", () => {
    recordToolEvidence("t1", "short");
    recordToolEvidence("t1", "x".repeat(20_000));
    recordToolEvidence("t2", "other");
    expect(peekToolEvidence("t1")).toHaveLength(2);
    const t1 = takeToolEvidence("t1");
    expect(t1).toHaveLength(2);
    expect(t1[1]!.length).toBeLessThan(20_000);
    expect(t1[1]).toContain(" … ");
    expect(takeToolEvidence("t1")).toEqual([]); // freed
    expect(peekToolEvidence("t1")).toEqual([]);
    expect(takeToolEvidence("t2")).toEqual(["other"]);
    // Cap: 256KB total per task — later items are dropped, earliest kept.
    for (let i = 0; i < 40; i++)
      recordToolEvidence("t3", `${i}:` + "y".repeat(8000));
    const t3 = takeToolEvidence("t3");
    expect(t3.length).toBeLessThan(40);
    expect(t3[0]!.startsWith("0:")).toBe(true);
    recordToolEvidence("", "ignored");
    recordToolEvidence("t4", "");
    expect(takeToolEvidence("t4")).toEqual([]);
  });
});

describe("injected-grounding evidence (W3 ruling A (ii), 2026-10-27)", () => {
  /** Lossless: the pieces, in order, cover every char of `input` (overlaps allowed). */
  const expectCovers = (chunks: string[], input: string) => {
    let covered = 0;
    for (const c of chunks) {
      const at = input.indexOf(c, Math.max(0, covered - 64));
      expect(at).toBeGreaterThanOrEqual(0);
      expect(at).toBeLessThanOrEqual(covered);
      covered = at + c.length;
    }
    expect(covered).toBe(input.length);
  };

  it("a figure re-quoted from an injected KB/memory note counts as verified", () => {
    recordInjectedEvidence(
      "t1",
      "### Cuentas clave\nCierre Q3: 1,742 clientes activos, ticket $9,400.",
    );
    const audit = auditNumbers(
      "Tienes 1,742 clientes activos con ticket de $9,400.",
      takeToolEvidence("t1"),
    );
    expect(audit.found).toEqual(["1,742", "$9,400"]);
    expect(audit.unverified).toEqual([]);
  });

  it("a long injected block is kept whole (cut at whitespace), not head+tail digested, and capped", () => {
    const pad = Array.from({ length: 300 }, (_, i) => `linea ${i} sin cifras relevantes`).join("\n");
    // The figure sits in the MIDDLE of a ~20 kB block: recordToolEvidence
    // alone would keep only the first and last 4 kB.
    const block = `${pad}\nMeta anual: 4,321 unidades\n${pad}`;
    recordInjectedEvidence("t1", block);
    const chunks = peekToolEvidence("t1");
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => c.length <= 8 * 1024)).toBe(true);
    expectCovers(chunks, block);
    expect(chunks.join("")).toContain("Meta anual: 4,321 unidades");
    expect(
      auditNumbers("La meta es 4,321 unidades.", takeToolEvidence("t1")).unverified,
    ).toEqual([]);
    // Cap: 64 kB of injected INPUT at most (the overlaps add ≤ 64 chars a
    // piece on top), so tool results still fit.
    recordInjectedEvidence("t2", "z\n".repeat(100_000));
    const t2 = takeToolEvidence("t2");
    const size = t2.reduce((n, c) => n + c.length, 0);
    expect(size).toBeGreaterThanOrEqual(64 * 1024);
    expect(size).toBeLessThanOrEqual(64 * 1024 + 64 * t2.length);
    recordInjectedEvidence("t3", "");
    expect(takeToolEvidence("t3")).toEqual([]);
  });

  it("an 8 kB line with no newline is cut at whitespace, never inside a figure (qa R1 W4)", () => {
    // "7,913" straddles the 8 kB mark (indices 8190-8194): a hard cut at
    // 8192 would leave "7," and "913" in separate chunks.
    recordInjectedEvidence("t1", `${"x".repeat(8189)} 7,913 piezas en bodega`);
    const chunks = peekToolEvidence("t1");
    expect(chunks).toHaveLength(2);
    // The cut is the whitespace at 8189, not a hard cut at 8192 (the overlap
    // would mask a hard cut in the audit below, so pin the piece itself).
    expect(chunks[0]).toBe("x".repeat(8189));
    expect(
      auditNumbers("Hay 7,913 piezas.", takeToolEvidence("t1")).unverified,
    ).toEqual([]);
    // No whitespace at all: the hard cut stays (nothing better exists).
    recordInjectedEvidence("t2", "y".repeat(9000));
    expect(takeToolEvidence("t2").map((c) => c.length)).toEqual([8192, 808]);
  });

  it("a figure and its unit straddling the cut stay together through the overlap (qa R2 W1)", () => {
    // Whitespace at 8186 and 8192: the cut lands at 8192, right after
    // "4,321", so without the overlap " millones de pesos" starts the next
    // piece alone and corpusValues never sees 4,321 millones.
    const input = `${"x".repeat(8186)} 4,321 millones de pesos`;
    recordInjectedEvidence("t1", input);
    const chunks = peekToolEvidence("t1");
    expect(chunks).toHaveLength(2);
    expect(chunks[0]!.endsWith("4,321")).toBe(true);
    expect(chunks[1]).toBe(" 4,321 millones de pesos");
    expectCovers(chunks, input);
    expect(
      auditNumbers("Son 4,321 millones de pesos.", takeToolEvidence("t1"))
        .unverified,
    ).toEqual([]);
  });

  it("whitespace exactly at index 8192 is a valid cut (the +1 in the search window, qa R2 R4)", () => {
    const input = `a ${"x".repeat(8190)} tail`; // whitespace at 1 and 8192
    recordInjectedEvidence("t1", input);
    expect(takeToolEvidence("t1")).toEqual([`a ${"x".repeat(8190)}`, " tail"]);
  });

  describe("a text over the 64 KB cap", () => {
    const CAP = 64 * 1024;
    /** Distinct words without a digit, longer than the cap, ending in a space. */
    const WORDS = Array.from({ length: 20_000 }, (_, i) => `${String(i).replace(/\d/g, (d) => "abcdefghij"[Number(d)]!)} `).join("");
    /** A text whose cap falls after the first `at` characters of `piece`. */
    const capCut = (piece: string, at: number) => `${WORDS.slice(-(CAP - at))}${piece} ${"y ".repeat(500)}`;
    const kept = (text: string) => {
      recordInjectedEvidence("cap", text);
      return takeToolEvidence("cap");
    };

    it("a bracketed date split by the cap supports no figure", () => {
      for (const at of ["[2026".length, "[2026-03".length, "[2026-03-14".length]) {
        const corpus = kept(capCut("[2026-03-14]", at));
        expect(corpus.length, String(at)).toBeGreaterThan(1);
        expect(corpus.some((c) => /\d/.test(c)), String(at)).toBe(false);
        expect(auditNumbers("Hay 2,026 clientes y 14 clientes.", corpus).unverified, String(at)).toEqual(["2,026", "14"]);
      }
    });

    it("a cap outside a bracketed date keeps the first 64 KB as they are", () => {
      for (const text of [
        capCut("[2026-03-14]", 0),
        capCut("[2026-03-14]", "[2026-03-14]".length),
        capCut("[nota 14 de marzo]", "[nota 14".length),
      ]) {
        const corpus = kept(text);
        // The pieces cover every kept character, and the last one ends at the cap.
        expectCovers(corpus, text.slice(0, CAP));
        expect(corpus).toEqual(kept(text.slice(0, CAP)));
      }
    });

    it("a text of exactly 64 KB is not cut, whatever its ending", () => {
      const text = capCut("[2026-03-14]", "[2026-03".length).slice(0, CAP);
      expect(text).toHaveLength(CAP);
      expect(kept(text).at(-1)!.endsWith(" [2026-03")).toBe(true);
    });
  });

  it("without the injected note the same figure stays unverified", () => {
    expect(
      auditNumbers("Tienes 1,742 clientes activos.", takeToolEvidence("t1")).unverified,
    ).toEqual(["1,742"]);
  });
});

describe("footer + flag", () => {
  it("formats a Spanish footer capped at 8 items and reads the annotate flag (on by default)", () => {
    expect(formatUnverifiedFooter({ unverified: [] })).toBe("");
    const footer = formatUnverifiedFooter({
      unverified: Array.from({ length: 10 }, (_, i) => `${i + 10}%`),
    });
    expect(footer).toContain("10%, 11%, 12%, 13%, 14%, 15%, 16%, 17% (+2)");
    expect(numbersAnnotateEnabled({})).toBe(true);
    expect(
      numbersAnnotateEnabled({ TASK_GATES_NUMBERS_ANNOTATE: "true" }),
    ).toBe(true);
    expect(
      numbersAnnotateEnabled({ TASK_GATES_NUMBERS_ANNOTATE: "false" }),
    ).toBe(false);
  });
});

describe("write-outcome collector (queue 2026-10-08 late item 10)", () => {
  it("keeps only the LATEST write per task, caps the error at 300 chars, frees on take", () => {
    recordWriteOutcome("w1", "file_edit", false, "e".repeat(500));
    expect(takeWriteOutcome("w1")).toEqual({ tool: "file_edit", ok: false, error: "e".repeat(300) });
    expect(takeWriteOutcome("w1")).toBeUndefined();
    recordWriteOutcome("w2", "file_edit", false, "boom");
    recordWriteOutcome("w2", "file_write", true);
    expect(takeWriteOutcome("w2")).toEqual({ tool: "file_write", ok: true });
    recordWriteOutcome("w3", "file_write", true);
    recordWriteOutcome("w3", "file_edit", false);
    expect(takeWriteOutcome("w3")).toEqual({ tool: "file_edit", ok: false, error: "" });
    recordWriteOutcome("", "file_edit", false, "x");
    expect(takeWriteOutcome("")).toBeUndefined();
  });

  it("takeToolEvidence frees it too (dispatcher finally path); the reset hook clears it", () => {
    recordWriteOutcome("w4", "file_edit", false, "x");
    takeToolEvidence("w4");
    expect(takeWriteOutcome("w4")).toBeUndefined();
    recordWriteOutcome("w5", "file_edit", false, "x");
    _resetToolEvidence();
    expect(takeWriteOutcome("w5")).toBeUndefined();
  });

  it("TASK_GATES_WRITE_FAILURE defaults to shadow; off / enforce honoured (trimmed, any case); junk ⇒ shadow", () => {
    expect(writeFailureMode({})).toBe("shadow");
    expect(writeFailureMode({ TASK_GATES_WRITE_FAILURE: " OFF " })).toBe("off");
    expect(writeFailureMode({ TASK_GATES_WRITE_FAILURE: "Enforce" })).toBe("enforce");
    expect(writeFailureMode({ TASK_GATES_WRITE_FAILURE: "yes" })).toBe("shadow");
  });
});

describe("unrepaired write failures (trace only)", () => {
  it("a later success of the same tool repairs a failure on another key; another tool on a shared key repairs it too", () => {
    recordWriteOutcome("h1", "file_edit", false, "x", ["a.md"]);
    recordWriteOutcome("h1", "file_edit", true, undefined, ["b.md"]);
    expect(takeHiddenWriteFailures("h1")).toBeUndefined();
    recordWriteOutcome("h2", "file_edit", false, "x", ["a.md", "c.md"]);
    recordWriteOutcome("h2", "file_write", true, undefined, ["c.md"]);
    expect(takeHiddenWriteFailures("h2")).toBeUndefined();
  });

  it("a success of another tool on another key leaves the failure kept, while the latest outcome is still the success", () => {
    recordWriteOutcome("h3", "wp_create_post", false, "rejected");
    recordWriteOutcome("h3", "jarvis_file_write", true, undefined, ["notes/a.md"]);
    expect(takeHiddenWriteFailures("h3")).toEqual({ tool: "wp_create_post", count: 1 });
    expect(takeWriteOutcome("h3")).toEqual({ tool: "jarvis_file_write", ok: true });
  });

  it("a repeated failure of the same tool with the same keys replaces its entry; other keys or another tool add one; the newest names the tool", () => {
    recordWriteOutcome("h4", "file_edit", false, "x", ["a.md"]);
    recordWriteOutcome("h4", "file_edit", false, "y", ["a.md"]);
    recordWriteOutcome("h4", "file_edit", false, "z", ["b.md"]);
    recordWriteOutcome("h4", "file_write", false, "w", ["c.md"]);
    recordWriteOutcome("h4", "gdocs_write", true, undefined, ["DOC12345678"]);
    expect(takeHiddenWriteFailures("h4")).toEqual({ tool: "file_write", count: 3 });
  });

  it("a success repairs only the failures it matches", () => {
    recordWriteOutcome("h5", "file_edit", false, "x", ["a.md"]);
    recordWriteOutcome("h5", "gdocs_write", false, "y", ["DOC12345678"]);
    recordWriteOutcome("h5", "file_write", true, undefined, ["a.md"]);
    expect(takeHiddenWriteFailures("h5")).toEqual({ tool: "gdocs_write", count: 1 });
  });

  it("a later FAILED write on a shared key repairs nothing: both failures stay kept beside an unrelated success", () => {
    recordWriteOutcome("h13", "file_edit", false, "x", ["k.md"]);
    recordWriteOutcome("h13", "file_write", false, "y", ["k.md"]);
    recordWriteOutcome("h13", "gdocs_write", true, undefined, ["DOC12345678"]);
    expect(takeHiddenWriteFailures("h13")).toEqual({ tool: "file_write", count: 2 });
  });

  it("keys compare as exact text: another tool's success on the same key in another letter case or with surrounding spaces repairs nothing", () => {
    recordWriteOutcome("h14", "file_edit", false, "x", ["notes/a.md"]);
    recordWriteOutcome("h14", "file_write", true, undefined, ["NOTES/A.MD"]);
    recordWriteOutcome("h14", "jarvis_file_write", true, undefined, [" notes/a.md "]);
    expect(takeHiddenWriteFailures("h14")).toEqual({ tool: "file_edit", count: 1 });
  });

  it("the same tool failing on key A, then on key B as the latest outcome: only A is counted", () => {
    recordWriteOutcome("h15", "file_edit", false, "x", ["a.md"]);
    recordWriteOutcome("h15", "file_edit", false, "y", ["b.md"]);
    expect(takeHiddenWriteFailures("h15")).toEqual({ tool: "file_edit", count: 1 });
    expect(takeWriteOutcome("h15")).toEqual({ tool: "file_edit", ok: false, error: "y" });
  });

  it("when the latest outcome failed it is not counted: only the earlier unrepaired failures are; a lone failure or only successes give none", () => {
    recordWriteOutcome("h6", "wp_create_post", false, "rejected");
    recordWriteOutcome("h6", "jarvis_file_write", true, undefined, ["notes/a.md"]);
    recordWriteOutcome("h6", "file_edit", false, "x", ["e.md"]);
    expect(takeHiddenWriteFailures("h6")).toEqual({ tool: "wp_create_post", count: 1 });
    expect(takeWriteOutcome("h6")).toEqual({ tool: "file_edit", ok: false, error: "x" });
    recordWriteOutcome("h7", "file_edit", false, "x", ["e.md"]);
    expect(takeHiddenWriteFailures("h7")).toBeUndefined();
    recordWriteOutcome("h8", "file_write", true, undefined, ["a.md"]);
    recordWriteOutcome("h8", "gdocs_write", true, undefined, ["DOC12345678"]);
    expect(takeHiddenWriteFailures("h8")).toBeUndefined();
  });

  it("freed by takeWriteOutcome, by takeToolEvidence and by the reset hook; read once; nothing kept for an empty task id", () => {
    const hide = (id: string) => {
      recordWriteOutcome(id, "wp_create_post", false, "rejected");
      recordWriteOutcome(id, "jarvis_file_write", true, undefined, ["notes/a.md"]);
    };
    hide("h9");
    takeWriteOutcome("h9");
    expect(takeHiddenWriteFailures("h9")).toBeUndefined();
    hide("h10");
    takeToolEvidence("h10");
    expect(takeHiddenWriteFailures("h10")).toBeUndefined();
    hide("h11");
    _resetToolEvidence();
    expect(takeHiddenWriteFailures("h11")).toBeUndefined();
    hide("h12");
    expect(takeHiddenWriteFailures("h12")).toEqual({ tool: "wp_create_post", count: 1 });
    expect(takeHiddenWriteFailures("h12")).toBeUndefined();
    hide("");
    expect(takeHiddenWriteFailures("")).toBeUndefined();
  });
});

describe("jina_search (2026-10-22)", () => {
  it("counts as an evidence tool and as a checkable source", () => {
    expect(EVIDENCE_TOOL_RE.test("jina_search")).toBe(true);
    expect(CHECKABLE_SOURCE_RE.test("jina_search precio del plan")).toBe(true);
  });
});

describe("ritual_read", () => {
  it("a read-back of the agent's own stored text is not evidence", () => {
    expect(EVIDENCE_TOOL_RE.test("ritual_read")).toBe(false);
    expect(CHECKABLE_SOURCE_RE.test("ritual_read cierre del 10")).toBe(false);
  });
});
