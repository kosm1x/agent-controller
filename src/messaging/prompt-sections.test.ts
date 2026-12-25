/**
 * Tests for prompt-sections.ts — detectToolFlags and conditional sections.
 */

import { afterEach, describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import {
  detectToolFlags,
  identitySection,
  timeContextLine,
  fileSystemSection,
  capabilitiesSection,
  wordpressSection,
  codingSection,
  browserSection,
  researchSection,
  sourceGroundingSection,
  figuresProvenanceSection,
  confirmationSection,
  toolFirstSection,
  availableSkillsSection,
  cohortSection,
  personalDataSection,
} from "./prompt-sections.js";
import { listFirstPartySkills, listSkillsForTools } from "../skills/catalog.js";
import type { CohortMember } from "../cohort/self-defining.js";
import * as jarvisFileTools from "../tools/builtin/jarvis-files.js";

// ---------------------------------------------------------------------------
// detectToolFlags
// ---------------------------------------------------------------------------

describe("detectToolFlags", () => {
  it("detects browser tools by the scope-GATED playwright prefix — the always-on lightpanda pair no longer builds the browser rules for every turn (design audit D3)", () => {
    expect(detectToolFlags(["browser__goto", "browser__markdown"]).hasBrowser).toBe(false);
    const flags = detectToolFlags(["playwright__browser_navigate", "browser__goto"]);
    expect(flags.hasBrowser).toBe(true);
    expect(flags.hasWordpress).toBe(false);
  });

  it("a bare chat turn (CORE + MISC tools only) builds neither the coding nor the browser rules (D3)", () => {
    const bare = ["file_read", "list_dir", "web_search", "jarvis_file_read", "browser__goto", "user_fact_set"];
    const flags = detectToolFlags(bare);
    expect(flags.hasCoding).toBe(false);
    expect(flags.hasBrowser).toBe(false);
    expect(flags.hasWebResearch).toBe(true);
  });

  it("detects wordpress tools by prefix", () => {
    const flags = detectToolFlags(["wp_list_posts", "wp_publish"]);
    expect(flags.hasWordpress).toBe(true);
    expect(flags.hasBrowser).toBe(false);
  });

  it("detects coding tools by name match (scope-gated ones; file_read alone is CORE)", () => {
    expect(detectToolFlags(["file_read", "grep"]).hasCoding).toBe(true);
    expect(detectToolFlags(["shell_exec"]).hasCoding).toBe(true);
    expect(detectToolFlags(["file_read", "list_dir"]).hasCoding).toBe(false);
  });

  it("detects google tools by name match", () => {
    const flags = detectToolFlags(["gmail_send", "calendar_list"]);
    expect(flags.hasGoogle).toBe(true);
  });

  it("detects jarvis file tools via jarvis_file_read", () => {
    const flags = detectToolFlags(["jarvis_file_read"]);
    expect(flags.hasJarvisFiles).toBe(true);
  });

  it("detects research tools by name match", () => {
    const flags = detectToolFlags(["gemini_upload", "gemini_research"]);
    expect(flags.hasResearch).toBe(true);
  });

  it("detects web research tools by name match", () => {
    expect(detectToolFlags(["web_search"]).hasWebResearch).toBe(true);
    expect(detectToolFlags(["web_read"]).hasWebResearch).toBe(true);
    expect(detectToolFlags(["expand_read"]).hasWebResearch).toBe(true);
    expect(detectToolFlags(["gemini_research"]).hasWebResearch).toBe(false);
  });

  it("returns all false for empty tool list", () => {
    const flags = detectToolFlags([]);
    expect(flags.hasBrowser).toBe(false);
    expect(flags.hasWordpress).toBe(false);
    expect(flags.hasCoding).toBe(false);
    expect(flags.hasGoogle).toBe(false);
    expect(flags.hasJarvisFiles).toBe(false);
    expect(flags.hasResearch).toBe(false);
    expect(flags.hasWebResearch).toBe(false);
  });

  it("returns all false for unrecognized tools", () => {
    const flags = detectToolFlags(["web_search", "user_fact_set"]);
    expect(flags.hasCoding).toBe(false);
    expect(flags.hasGoogle).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Conditional sections — verify they include/exclude content based on flags
// ---------------------------------------------------------------------------

describe("conditional prompt sections", () => {
  it("identitySection is static (no date/time) so the prompt cache can hit", () => {
    // Efficiency audit fix: date/time are injected into the user message
    // via timeContextLine(), not into the system prompt. Embedding mxTime
    // in the system prompt broke Anthropic prompt caching — every second
    // the prefix changed and every call missed the cache.
    const s1 = identitySection();
    const s2 = identitySection();
    expect(s1).toBe(s2); // byte-identical
    expect(s1).toContain("Jarvis");
    expect(s1).not.toMatch(/\d{4}-\d{2}-\d{2}/); // no dates (excluding cache-history comment, which is stripped from output)
    expect(s1).not.toMatch(/\d{2}:\d{2}/); // no times
  });

  it("identitySection community-manager section mentions audit-awareness (v7.7 Spine 1 Phase 2b)", () => {
    // Regression guard: if a future "this prose is verbose" cleanup removes
    // this paragraph, the LLM stops being aware of the write-gate and reply
    // quality degrades (more false-fails as the LLM stops self-policing).
    // Phase 2b R1-I2 from the audit log.
    const s = identitySection();
    expect(s).toMatch(/[Aa]uditoría automática del reply/);
    expect(s).toMatch(/cuando dudes, defiere al equipo/i);
  });

  it("timeContextLine emits the date + time in a compact single-line form", () => {
    const line = timeContextLine("2026-04-22", "14:30");
    expect(line).toContain("2026-04-22");
    expect(line).toContain("14:30");
    expect(line).toContain("CDMX");
    expect(line.split("\n").length).toBe(1); // exactly one line
  });

  it("fileSystemSection mentions jarvis files and never NorthStar (retired 2026-11-03)", () => {
    const s = fileSystemSection();
    expect(s).toContain("jarvis_file_read");
    expect(s).toContain("projects/");
    expect(s).toContain("logs/");
    expect(s).not.toMatch(/northstar/i);
  });

  it("fileSystemSection names the search tool by its exact name", () => {
    const named = fileSystemSection().match(/jarvis_file_\w+/g) ?? [];
    expect(named).toContain("jarvis_file_search");
  });

  it("every jarvis_file_ tool that fileSystemSection names exists", () => {
    const existing = Object.values(jarvisFileTools).map((t) => t.name);
    const named = fileSystemSection().match(/jarvis_file_\w+/g) ?? [];
    expect(named.length).toBeGreaterThan(0);
    for (const name of named) expect(existing).toContain(name);
  });

  it("fileSystemSection holds the rule that places search before the index and the folder list", () => {
    const search = jarvisFileTools.jarvisFileSearchTool.name;
    const list = jarvisFileTools.jarvisFileListTool.name;
    const lines = fileSystemSection().split("\n").filter((l) => l.includes(search));
    expect(lines.length).toBeGreaterThanOrEqual(2);
    const rule = lines.find((l) => l.includes("INDEX.md") && l.includes(list)) ?? "";
    expect(rule).toMatch(/^- /);
    expect(rule.indexOf(search)).toBeLessThan(rule.indexOf("INDEX.md"));
    expect(rule.indexOf("INDEX.md")).toBeLessThan(rule.indexOf(list));
  });

  it("fileSystemSection grew by at most 300 characters when search was named", () => {
    // 1498 = length before that change; the bound keeps the stable prompt small.
    expect(fileSystemSection().length).toBeLessThanOrEqual(1498 + 300);
  });

  it("no chat prompt section points the model at NorthStar (retired 2026-11-03)", () => {
    const flags = detectToolFlags([
      "jarvis_file_read",
      "jarvis_file_write",
      "gmail_send",
      "wp_publish",
      "file_edit",
    ]);
    const sections = [
      identitySection(),
      fileSystemSection(),
      capabilitiesSection(flags),
      confirmationSection(flags),
      toolFirstSection(flags),
    ];
    for (const s of sections) expect(s).not.toMatch(/northstar/i);
  });

  it("tasks/goals questions route to project_list + the day-log", () => {
    const flags = detectToolFlags(["jarvis_file_read"]);
    const tf = toolFirstSection(flags);
    expect(tf).toMatch(/"Qué tareas hay\?" → project_list PRIMERO \+ el day-log/);
    expect(tf).toMatch(/"Qué metas\/objetivos tengo\?" → project_list PRIMERO \+ el day-log/);
    const caps = capabilitiesSection(flags);
    expect(caps).toContain("project_list");
    expect(caps).toContain("logs/day-logs/");
    expect(capabilitiesSection(detectToolFlags([]))).not.toContain(
      "Tareas, metas y objetivos",
    );
  });

  it("capabilitiesSection includes Google when flag set", () => {
    const flags = detectToolFlags(["gmail_send", "calendar_list"]);
    const s = capabilitiesSection(flags);
    expect(s).toContain("Google Workspace");
    expect(s).toContain("gmail_read");
  });

  it("capabilitiesSection excludes Google when flag not set", () => {
    const flags = detectToolFlags(["web_search"]);
    const s = capabilitiesSection(flags);
    expect(s).not.toContain("Google Workspace");
  });

  it("capabilitiesSection includes coding when flag set", () => {
    const flags = detectToolFlags(["file_read", "shell_exec"]);
    const s = capabilitiesSection(flags);
    expect(s).toContain("Código");
  });

  it("confirmationSection includes gmail_send when google active", () => {
    const flags = detectToolFlags(["gmail_send"]);
    const s = confirmationSection(flags);
    expect(s).toContain("gmail_send");
  });

  it("confirmationSection frames confirmation as NOT a block (anti-confabulation)", () => {
    // Prevents the "gmail está bloqueado en modo don't ask" false refusal
    // (2026-06-16): the model must never read "confirmación obligatoria" as a
    // system-level permission gate.
    const flags = detectToolFlags(["gmail_send"]);
    const s = confirmationSection(flags);
    expect(s).toContain("NO es un bloqueo");
    expect(s.toLowerCase()).toContain("don't ask");
  });

  it("identitySection routes a genuine scope-miss to a recoverable ask, not a dead-end", () => {
    // 2026-06-17 root cause A: when a needed tool is genuinely OUT of scope, the
    // model confabulated a "don't ask block" and punted ("hazlo tú manualmente")
    // instead of naming the missing capability so its scope re-activates. The
    // persona must offer the escape-hatch, and the old dead-end must be gone.
    // 2026-08-23 usability Phase 1.2: the escape-hatch is no longer a
    // keyword for the user to type — the model names the tool in ONE line
    // and the router widens scope + re-runs the turn. The persona must say
    // so, and must forbid asking for "usa X"; the dead-end stays gone.
    const s = identitySection();
    expect(s).toContain("Necesito `shell_exec` para esto");
    expect(s).toContain("reintenta tu turno solo");
    expect(s).not.toContain('pídemelo con \"usa shell_exec\"');
    expect(s).not.toContain("reformule con la palabra clave");
    expect(s).not.toContain(
      "No tengo esa herramienta disponible en este momento",
    );
  });

  it("toolFirstSection includes WP rules when wordpress active", () => {
    const flags = detectToolFlags(["wp_publish"]);
    const s = toolFirstSection(flags);
    expect(s).toContain("wp_publish");
    expect(s).toContain("wp_list_posts");
  });

  it("toolFirstSection: a mailbox password is read with the mailbox tool when offered, else said unconfirmable, never stated from memory", () => {
    const s = toolFirstSection(detectToolFlags([]));
    expect(s).toContain(
      `- "Cuál es la contraseña del buzón?" → si shell_exec está entre tus herramientas, lee la contraseña vigente con la herramienta del buzón (stalwart-inbox vía shell_exec) PRIMERO; si no está, di que ahora no se puede confirmar; nunca des una contraseña de buzón de memoria ni de un turno anterior`,
    );
    expect(toolFirstSection(detectToolFlags(["shell_exec"]))).toBe(s);
  });

  it("toolFirstSection excludes WP rules when wordpress inactive", () => {
    const flags = detectToolFlags(["web_search"]);
    const s = toolFirstSection(flags);
    expect(s).not.toContain("wp_publish");
  });

  it("wordpressSection mentions all WP protocols", () => {
    const s = wordpressSection();
    expect(s).toContain("wp_read_post");
    expect(s).toContain("content_file");
    expect(s).toContain("wp_plugins");
  });

  it("codingSection mentions file_edit workflow", () => {
    const s = codingSection();
    expect(s).toContain("file_edit");
    expect(s).toContain("grep");
  });

  it("codingSection routes git remotes to the tools that can set one (trustr dead-end, task 8953, 2026-09-01)", () => {
    const s = codingSection();
    // gh_repo_create must be called WITH cwd so it wires origin.
    expect(s).toContain("gh_repo_create");
    expect(s).toContain("cwd=<directorio del proyecto>");
    // shell_exec is banned for git remote, and the no-origin cases have a named next step.
    expect(s).toMatch(/NUNCA uses shell_exec para .*git remote/);
    expect(s).toContain("git_push con remote=<url>");
  });

  it("codingSection includes Karpathy coding principles", () => {
    const s = codingSection();
    expect(s).toContain("ANTES DE CODIFICAR");
    expect(s).toContain("trazarse directamente al request");
  });

  it("codingSection includes agent-skills methodology", () => {
    const s = codingSection();
    expect(s).toContain("causa raíz primero");
    expect(s).toContain("hard-cut");
    expect(s).toContain("invariante");
  });

  it("codingSection never tells the model to run the full suite (ruling 4)", () => {
    const s = codingSection();
    expect(s).not.toMatch(/Suite completa al final|npx vitest run\)/);
    expect(s).toContain(
      "Al final, solo los tests relacionados (`npx vitest related --run <archivos cambiados>`); la suite completa corre en CI",
    );
    expect(s).toContain(
      "corre los tests de lo que cambiaste (`npx vitest related --run <archivos>`); la suite completa la corre CI. Si fallan",
    );
  });

  it("browserSection mentions browser__click", () => {
    const s = browserSection();
    expect(s).toContain("browser__click");
  });

  it("researchSection mentions gemini_upload workflow", () => {
    const s = researchSection();
    expect(s).toContain("gemini_upload");
    expect(s).toContain("gemini_research");
    expect(s).toContain("48h");
  });
});

// ---------------------------------------------------------------------------
// availableSkillsSection (v7.6 Spine 5)
// ---------------------------------------------------------------------------

describe("availableSkillsSection", () => {
  it("returns empty string when registry is empty (cache-stable omission)", () => {
    expect(availableSkillsSection([])).toBe("");
  });

  it("renders header + bullet list when registry is populated", () => {
    const s = availableSkillsSection([
      { surface: "test-a", label: "Test A", source: "html-compose" },
      { surface: "test-b", label: "Test B", source: "svg-diagram" },
    ]);
    expect(s).toContain("## Skills disponibles");
    expect(s).toContain("test-a");
    expect(s).toContain("test-b");
    expect(s).toContain("Test A");
    expect(s).toContain("Test B");
    expect(s).toContain("(html-compose)");
    expect(s).toContain("(svg-diagram)");
  });

  it("renders the production catalog with all 6 first-party surfaces visible", () => {
    const s = availableSkillsSection(listFirstPartySkills());
    expect(s).toContain("## Skills disponibles");
    expect(s).toContain("html-compose-skill-gate");
    expect(s).toContain("html-compose-house-style");
    expect(s).toContain("html-compose-visual-styles");
    expect(s).toContain("svg-diagram-palette-dark");
    expect(s).toContain("svg-diagram-palette-light");
    expect(s).toContain("svg-diagram-layout-rules");
  });

  it("does NOT inline full skill content (only surface + label)", () => {
    // Content stays in tool descriptions; the section is an index, not a
    // duplicate. Spot-check a few content fragments that should NOT appear.
    const s = availableSkillsSection(listFirstPartySkills());
    expect(s).not.toContain("HARD CONSTRAINTS");
    expect(s).not.toContain("FRAME RATE");
    expect(s).not.toContain("EDITORIAL");
    expect(s).not.toContain("Layout rules");
  });

  it("omits the section entirely when no parent tool is in scope (round-1 H1 fix)", () => {
    // Identity-section rule violation guard: section must NOT advertise a
    // skill whose parent tool isn't loaded.
    const s = availableSkillsSection(
      listSkillsForTools(["web_search", "memory_store"]),
    );
    expect(s).toBe("");
  });

  it("renders only html-compose surfaces when only video_html_compose is in scope", () => {
    const s = availableSkillsSection(
      listSkillsForTools(["video_html_compose"]),
    );
    expect(s).toContain("html-compose-skill-gate");
    expect(s).not.toContain("svg-diagram-palette-dark");
    expect(s).not.toContain("svg-diagram-layout-rules");
  });

  it("renders only svg-diagram surfaces when only diagram_generate is in scope", () => {
    const s = availableSkillsSection(listSkillsForTools(["diagram_generate"]));
    expect(s).toContain("svg-diagram-palette-dark");
    expect(s).not.toContain("html-compose-skill-gate");
    expect(s).not.toContain("html-compose-house-style");
  });
});

// ---------------------------------------------------------------------------
// cohortSection (V8.1 Phase A — Conway Pattern 2 grounding)
// ---------------------------------------------------------------------------

describe("cohortSection", () => {
  const member = (
    kind: CohortMember["member_kind"],
    label: string,
    salience: number,
  ): CohortMember => ({
    id: salience,
    member_id: `${kind}:${label}`,
    member_kind: kind,
    label,
    source_ref: `ref/${label}`,
    salience,
    signals: {},
    first_seen_at: "2026-05-01T00:00:00.000Z",
    last_rolled_at: "2026-05-20T00:00:00.000Z",
    active: true,
  });

  it("returns empty string for an empty cohort (cache-stable omission)", () => {
    expect(cohortSection([], true)).toBe("");
  });

  it("renders the header + grounding instruction when populated", () => {
    const s = cohortSection([member("project", "EurekaMD", 9)], true);
    expect(s).toContain("## Cohorte activa del operador");
    // The grounding directive is the whole point — must be present.
    expect(s).toContain("No inventes proyectos");
  });

  it("maps each member_kind to its Spanish label", () => {
    const s = cohortSection(
      [
        member("project", "EurekaMD", 9),
        member("objective", "Cerrar piloto CRM", 7),
        member("thread", "Rotación de claves AV", 3),
      ],
      true,
    );
    expect(s).toContain("- [proyecto] EurekaMD");
    expect(s).toContain("- [objetivo] Cerrar piloto CRM");
    expect(s).toContain("- [hilo] Rotación de claves AV");
  });

  it("preserves the input order (salience-DESC as getCohort returns it)", () => {
    const s = cohortSection(
      [
        member("project", "Alta", 9),
        member("objective", "Media", 5),
        member("thread", "Baja", 1),
      ],
      true,
    );
    expect(s.indexOf("Alta")).toBeLessThan(s.indexOf("Media"));
    expect(s.indexOf("Media")).toBeLessThan(s.indexOf("Baja"));
  });

  // SECURITY GATE — operator-private data must never reach a public channel.
  it("returns empty string when ownerChannel is false, even with members", () => {
    const members = [
      member("project", "Solera Properties", 9),
      member("objective", "biomarcadores cardiovasculares", 8),
    ];
    const s = cohortSection(members, false);
    expect(s).toBe("");
    // The private labels must appear nowhere in the output.
    expect(s).not.toContain("Solera");
    expect(s).not.toContain("biomarcadores");
  });

  it("renders the cohort when ownerChannel is true", () => {
    const s = cohortSection([member("project", "EurekaMD", 9)], true);
    expect(s).toContain("EurekaMD");
  });
});

// ---------------------------------------------------------------------------
// figuresProvenanceSection — usability Phase 3 (2026-08-23)
// ---------------------------------------------------------------------------

describe("figuresProvenanceSection", () => {
  it("names the deterministic tools, the inline mark and the artifact tags the harness enforces", () => {
    const s = figuresProvenanceSection();
    expect(s).toContain("data_summarize");
    expect(s).toContain("market_quote");
    expect(s).toContain("(sin verificar)");
    expect(s).toContain("fuente:");
    expect(s).toContain("calc:");
    expect(s).toContain("supuesto:");
    // Never teaches the magic-word path (Phase 1 invariant).
    expect(s).not.toMatch(/usa X|palabra clave/);
  });
});

// sourceGroundingSection — citation anti-fabrication rule (2026-07-20 incident)
// ---------------------------------------------------------------------------

describe("sourceGroundingSection", () => {
  it("binds citations to in-conversation web tool results via URL", () => {
    const s = sourceGroundingSection();
    expect(s).toContain("web_search");
    expect(s).toContain("URL");
    expect(s).toContain("ESTA conversación");
  });

  it("forbids completing bibliographies from memory and demands re-search", () => {
    const s = sourceGroundingSection();
    expect(s).toContain("NUNCA inventes");
    expect(s).toContain("RE-BUSCA");
    // Loose mentions from a prior turn are explicitly NOT citations —
    // the exact loophole task 7756 used ("tengo todo en el contexto").
    expect(s).toContain("NO son citas");
  });

  it("prefers honest-partial over a complete fabricated bibliography", () => {
    const s = sourceGroundingSection();
    expect(s).toContain("sin verificar — de memoria");
    expect(s).toContain("Pocas fuentes verificadas");
  });

  it("is deterministic (stable for prompt cache)", () => {
    expect(sourceGroundingSection()).toBe(sourceGroundingSection());
  });
});

describe("identitySection — WhatsApp dormant (operator ruling 2026-08-22)", () => {
  const prev = process.env.WHATSAPP_ENABLED;
  afterEach(() => {
    if (prev === undefined) delete process.env.WHATSAPP_ENABLED;
    else process.env.WHATSAPP_ENABLED = prev;
  });

  it("omits the Piotr/group block and names only Telegram when WhatsApp is not enabled", () => {
    delete process.env.WHATSAPP_ENABLED;
    const text = identitySection();
    expect(text).not.toContain("Grupos de WhatsApp");
    expect(text).not.toContain("Tu nombre en WhatsApp es Piotr");
    expect(text).toContain("Además de Telegram, te pueden escribir por correo");
    expect(text).toContain("igual que en Telegram.");
  });

  it("restores the block when the channel is enabled (config flip, not a rebuild)", () => {
    process.env.WHATSAPP_ENABLED = "true";
    const text = identitySection();
    expect(text).toContain("## Grupos de WhatsApp");
    expect(text).toContain("Tu nombre en WhatsApp es Piotr");
    expect(text).toContain("Además de WhatsApp y Telegram");
  });
});

describe("identitySection — Piotr is Jarvis's OWN name (identity fix 2026-08-31)", () => {
  // Jarvis mirrored the vocative "Gracias Piotr" back at the operator as THEIR name twice
  // (08-28, 08-31): the production prompt never said who Piotr is — the only
  // mention lived in the compiled-out WhatsApp group block, and the user_facts
  // bullet `preferences.jarvis_name` sits in the last-tier profile list.
  const prev = process.env.WHATSAPP_ENABLED;
  afterEach(() => {
    if (prev === undefined) delete process.env.WHATSAPP_ENABLED;
    else process.env.WHATSAPP_ENABLED = prev;
  });

  it.each([
    ["dormant", undefined],
    ["enabled", "true"],
  ])("names Piotr as Jarvis, never as Fede — WhatsApp %s", (_label, wa) => {
    if (wa === undefined) delete process.env.WHATSAPP_ENABLED;
    else process.env.WHATSAPP_ENABLED = wa;
    const text = identitySection();
    expect(text).toContain("Fede te llama **Piotr**: Piotr eres TÚ");
    expect(text).toContain("nunca llames Piotr a Fede");
    // The rule sits in the P1 identity paragraph, before the first channel
    // block (the WhatsApp group block when enabled, email otherwise).
    const firstChannelBlock =
      wa === "true" ? "## Grupos de WhatsApp" : "## Correo electrónico";
    expect(text.indexOf(firstChannelBlock)).toBeGreaterThan(0);
    expect(text.indexOf("Piotr eres TÚ")).toBeLessThan(
      text.indexOf(firstChannelBlock),
    );
  });
});

describe("identitySection — external caller (jarvis-pull)", () => {
  const prev = process.env.WHATSAPP_ENABLED;
  afterEach(() => {
    if (prev === undefined) delete process.env.WHATSAPP_ENABLED;
    else process.env.WHATSAPP_ENABLED = prev;
  });

  // Pinned when the `external` option was added (2026-09-30): the default
  // output is byte-identical to the pre-option text. An intended edit to the
  // identity section updates these two hashes.
  it("default output is byte-identical (sha256 pin, WhatsApp off and on)", () => {
    delete process.env.WHATSAPP_ENABLED;
    expect(createHash("sha256").update(identitySection()).digest("hex")).toBe(
      "69e6d895b8ab81faa1a93b12c9dfce5da35e334875b38073d0aa921e29b966b7",
    );
    process.env.WHATSAPP_ENABLED = "true";
    expect(createHash("sha256").update(identitySection()).digest("hex")).toBe(
      "209fbf97ee5614e177419ca1ab7e7b631d691151600a0369ec293cad6cd270e0",
    );
  });

  it("external differs from the default ONLY by the operator-addressing pieces and the scope-retry rule", () => {
    delete process.env.WHATSAPP_ENABLED;
    const d = identitySection();
    const e = identitySection({ external: true });
    const sentence = / Estás hablando con Fede o su equipo, igual que en [^.]*\./.exec(d)?.[0];
    const piotr = / Fede te llama \*\*Piotr\*\*:[^\n]*?a Fede le hablas como Fede\./.exec(d)?.[0];
    const lineWith = (needle: string) =>
      d.split("\n").find((l) => l.includes(needle));
    const bullet = lineWith("NO repitas la dirección del remitente");
    const act = lineWith("Cuando Fede pida algo, HAZLO");
    const retry = / En ese caso responde con UNA sola línea [^\n]*?reintenta tu turno solo\./.exec(d)?.[0];
    const retryLine = / Di en UNA línea qué herramienta te falta[^\n]*?sin que el usuario haga nada\./.exec(d)?.[0];
    const vps = / NO estás en un sandbox ni en una interfaz web de chat — [^\n]*?Supabase, Hindsight\)\./.exec(d)?.[0];
    for (const piece of [sentence, piotr, bullet, act, retry, retryLine, vps]) expect(piece).toBeTruthy();
    expect(identitySection({})).toBe(d);
    expect(identitySection({ external: false })).toBe(d);
    expect(
      d
        .replace(sentence!, "")
        .replace(piotr!, "")
        .replace(`${bullet}\n`, "")
        .replace(`${act}\n`, "")
        .replace(retry!, "")
        .replace(retryLine!, "")
        .replace(vps!, ""),
    ).toBe(e);
    for (const gone of [
      "Fede o su equipo",
      "Piotr eres TÚ",
      "NO repitas la dirección del remitente",
      "Cuando Fede pida algo",
      "UNA sola línea",
      "reintenta tu turno solo",
      "VPS Linux",
      "Supabase, Hindsight",
    ]) {
      expect(e).not.toContain(gone);
    }
  });
});

describe("personalDataSection (Ruling 3c, 2026-10-01)", () => {
  it("tells the model to store credentials with user_fact_set (stored hidden); no .env refusal", () => {
    const s = personalDataSection();
    const storeLine = s.split("\n").find((l) => l.includes("dato técnico"))!;
    for (const cred of ["API keys", "credenciales", "tokens", "user_fact_set"]) {
      expect(storeLine).toContain(cred);
    }
    expect(s).not.toContain(".env");
    expect(s).not.toContain("rechaza");
  });
});

// Text pin: the whole site section, exactly.
describe("site section text", () => {
  it("is the reviewed text", () => {
    expect(wordpressSection()).toBe(`## PROTOCOLO OBLIGATORIO: WordPress

### Cambio de estado (publicar, despublicar, republicar):
Solo necesitas post_id + status. NO envíes content. NO necesitas wp_read_post.
1. wp_list_posts para encontrar el post_id
2. wp_publish con post_id y status (ej: "publish", "draft") — SIN campo content
Esto cambia el estado sin tocar el contenido del artículo.

### Modificación de contenido (editar texto, agregar sección, etc.):
1. PRIMERO: wp_list_posts para encontrar el post_id correcto
2. SEGUNDO: wp_read_post → guarda el HTML completo en un archivo temporal, te devuelve content_file
3. TERCERO: file_edit para hacer los cambios necesarios EN EL ARCHIVO (no en tu contexto)
4. CUARTO: wp_publish con post_id y content_file=<ruta del archivo>
NUNCA envíes "content" inline al editar artículos existentes — usa content_file para evitar truncamiento.
El campo "content" REEMPLAZA todo el cuerpo del artículo.

### Administración del sitio (plugins, scripts, configuración):
- wp_plugins para listar, instalar, activar o desactivar plugins
- wp_settings para leer título, tagline y timezone del sitio, y actualizar solo título y tagline
- wp_delete para eliminar posts, páginas o medios
- wp_pages para listar páginas del sitio
- wp_raw_api para llamar CUALQUIER endpoint REST de WordPress (plugins custom, widgets, etc.)

### Inyección de código (GA4, tracking, scripts en head):
Las herramientas wp_* tienen autenticación integrada — SIEMPRE úsalas en vez de http_fetch.
Si necesitas configurar un plugin que no expone REST API (como WPCode Lite):
1. Usa browser__goto para navegar al panel de admin del plugin
2. Usa browser__fill para llenar los campos de configuración
3. Usa browser__click para guardar los cambios
4. Usa browser__evaluate para verificar que el código aparece en el <head> del sitio
Las credenciales de WordPress ya están guardadas en WP_SITES — NO necesitas pedirlas al usuario.`);
  });
});
