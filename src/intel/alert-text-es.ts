/**
 * Spanish text of a world-event alert, for the chat only.
 *
 * The stored title and body stay as alert-router.ts wrote them (tools and the
 * signals digest read those). Both are fixed sentence shapes around a metric
 * and its numbers, so the Spanish is rebuilt from those parts and every number
 * is copied character by character. Any part without a Spanish form makes the
 * whole alert return null: the caller then sends the stored text unchanged.
 */

/** Keyed `source/key`, as the title prints it: one entry per METRICS row (parity test). */
const METRIC_ES: Record<string, string> = {
  "finnhub/VIX": "Volatilidad de la bolsa (índice VIX)",
  "finnhub/SPY": "Bolsa de EE. UU. (SPY)",
  "finnhub/DXY": "Fuerza del dólar (índice DXY)",
  "coingecko/bitcoin": "Bitcoin en dólares",
  "frankfurter/MXN": "Pesos mexicanos por dólar",
  // The adapter reads the average rate of Treasury Notes, not a 10-year yield.
  "treasury/10Y": "Tasa promedio de las notas del Tesoro de EE. UU.",
  "oilprice/WTI": "Petróleo WTI",
  "geo_rss/conflict_articles": "Noticias sobre conflictos",
  "gdelt/goldstein_avg": "Cooperación o conflicto en el mundo (promedio Goldstein)",
  "cisa_kev/new_vulns": "Fallas de seguridad ya explotadas (CISA, última semana)",
  "nvd/critical_cves_24h": "Fallas de seguridad críticas (último día)",
  "usgs/quakes_5plus": "Sismos fuertes, de magnitud cinco o más",
  "nws/active_warnings": "Avisos de clima severo activos en EE. UU.",
  "who/new_outbreaks": "Brotes nuevos de enfermedades (OMS)",
  "cloudflare/anomalies_24h": "Anomalías de internet (último día)",
  "ioda/outage_events": "Cortes de internet",
};

const DOMAIN_ES: Record<string, string> = {
  weather: "Clima y sismos",
  geopolitical: "Geopolítica",
  financial: "Finanzas",
  cyber: "Ciberseguridad",
  infrastructure: "Infraestructura",
  health: "Salud",
  unknown: "Sin categoría",
};

const SEVERITY_ES: Record<string, string> = {
  critical: "crítica",
  high: "alta",
  moderate: "moderada",
  normal: "normal",
};

const NUM = String.raw`-?\d+(?:\.\d+)?(?:e[+-]\d+)?`;
const TITLE_RE = /^(🔴|🟠) (.+)$/u;
const LINE_RE = /^(\w+\/(\w+)): (.+)$/;
const FIRST_RE = new RegExp(`^(${NUM}) \\(first observation\\)$`);
const COUNT_CHANGE_RE = new RegExp(`^(${NUM} [↑↓→] ${NUM}) \\(Δ ([+-]${NUM})\\)$`, "u");
const PERCENT_CHANGE_RE = new RegExp(`^${NUM} [↑↓→] ${NUM} \\([+-]?${NUM}%\\)$`, "u");
const BATCH_RE = /^(\w+): (\d+) moderate signals$/;
const BODY_RE = new RegExp(`^(\\w+) changed from (${NUM}|N/A) to (${NUM}) \\((\\w+), ratio (${NUM})x\\)$`);

function changeEs(change: string): string | null {
  const first = FIRST_RE.exec(change);
  if (first) return `${first[1]} (primera observación)`;
  const count = COUNT_CHANGE_RE.exec(change);
  if (count) return `${count[1]} (cambio ${count[2]})`;
  return PERCENT_CHANGE_RE.test(change) ? change : null; // numbers, arrow and % only
}

/** `source/key: <change>` — a single alert's title and each line of a batch. */
function lineEs(line: string): { key: string; text: string } | null {
  const m = LINE_RE.exec(line);
  if (!m) return null;
  const label = METRIC_ES[m[1]];
  const change = changeEs(m[3]);
  return label && change ? { key: m[2], text: `${label}: ${change}` } : null;
}

export function alertTextEs(title: string, body: string): { title: string; body: string } | null {
  const t = TITLE_RE.exec(title);
  if (!t) return null;
  const [, icon, rest] = t;

  const batch = BATCH_RE.exec(rest);
  if (batch) {
    const domain = DOMAIN_ES[batch[1]];
    const lines = body.split("\n").map((l) => lineEs(l.trim())?.text);
    if (!domain || lines.length !== Number(batch[2]) || lines.includes(undefined)) return null;
    return { title: `${icon} ${domain}: ${batch[2]} señales moderadas`, body: lines.join("\n") };
  }

  const line = lineEs(rest);
  const b = BODY_RE.exec(body);
  const severity = b && SEVERITY_ES[b[4]];
  if (!line || !b || !severity || b[1] !== line.key) return null;
  const from = b[2] === "N/A" ? "sin dato previo" : b[2];
  return {
    title: `${icon} ${line.text}`,
    body: `Pasó de ${from} a ${b[3]} (gravedad ${severity}, ${b[5]}x el umbral de aviso)`,
  };
}
