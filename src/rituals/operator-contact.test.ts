/**
 * src/rituals/operator-contact.ts — the operator's name and mail address in
 * routine texts come from the private settings, read when a text is built.
 * Stand-in values only (src/test-utils/private-settings-fixture.ts).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";

vi.mock("../db/jarvis-fs.js", () => ({ getFile: vi.fn() }));

import { setPrivateSettingsForTest } from "../lib/private-settings.js";
import { PRIVATE_SETTINGS_FIXTURE } from "../test-utils/private-settings-fixture.js";
import {
  OPERATOR_MAIL_ABSENT,
  OPERATOR_MAIL_ABSENT_WARNING,
  operatorMail,
  operatorMailConfigured,
  operatorName,
} from "./operator-contact.js";
import type { TaskSubmission } from "../dispatch/dispatcher.js";
import { createMorningBriefing } from "./morning.js";
import { createNightlyClose } from "./nightly.js";
import { createSignalIntelligence } from "./signal-intelligence.js";
import { createWeeklyReview } from "./weekly-review.js";
import { createMarketMorningScan } from "./market-morning-scan.js";

const MAIL = PRIVATE_SETTINGS_FIXTURE["operator.mail"];
const NAME = PRIVATE_SETTINGS_FIXTURE["operator.name"];
const DATE = "2026-11-08";

/** A mail address literal: an `@` between word characters. */
const ADDRESS_RE = /\w@\w/;

/**
 * `names`: each place the name stands, as the text around it plus the word
 * used there when `operator.name` is not set. `offered`: the offered tools
 * with the address configured. `required` / `requiredAbsent`: the required
 * tools with and without it.
 */
const ROUTINES: Array<{
  file: string;
  submit: () => TaskSubmission;
  names: Array<[(who: string) => string, string]>;
  offered: string[];
  required: string[];
  requiredAbsent: string[];
}> = [
  {
    file: "morning.ts",
    submit: () => createMorningBriefing(DATE),
    names: [
      [(w) => `You are Jarvis, ${w}'s personal strategic assistant.`, "the operator"],
      [(w) => `what ${w} was actively working on`, "the operator"],
      [(w) => `**Buenos días, ${w}.**`, "operador"],
    ],
    offered: [
      "jarvis_file_read",
      "memory_search",
      "gmail_send",
      "project_list",
      "intel_query",
      "intel_alert_history",
      "learner_model_status",
      "submit_report",
    ],
    required: ["gmail_send"],
    requiredAbsent: [],
  },
  {
    file: "nightly.ts",
    submit: () => createNightlyClose(DATE, null),
    names: [[(w) => `You are Jarvis, ${w}'s personal strategic assistant.`, "the operator"]],
    offered: ["project_list", "gmail_send"],
    required: ["gmail_send"],
    requiredAbsent: [],
  },
  {
    file: "signal-intelligence.ts",
    submit: () => createSignalIntelligence(DATE),
    names: [
      [(w) => `You are Jarvis, ${w}'s strategic intelligence analyst.`, "the operator"],
      [(w) => `signals relevant to ${w}'s active projects`, "the operator"],
    ],
    offered: [
      "user_fact_list",
      "web_search",
      "web_read",
      "exa_search",
      "rss_read",
      "gmail_send",
      "memory_search",
      "intel_query",
      "intel_alert_history",
    ],
    required: ["exa_search", "gmail_send"],
    requiredAbsent: ["exa_search"],
  },
];

/** Chat-only routines (operator ruling 2026-12-29): no mail with or without an address. */
const CHAT_ONLY: Array<{
  file: string;
  submit: () => TaskSubmission;
  offered: string[];
  required: string[];
}> = [
  {
    file: "weekly-review.ts",
    submit: () => createWeeklyReview(DATE),
    offered: ["project_list", "memory_search"],
    required: [],
  },
  {
    file: "market-morning-scan.ts",
    submit: () => createMarketMorningScan(DATE),
    offered: [
      "market_calendar",
      "alert_budget_status",
      "macro_regime",
      "alpha_latest",
      "backtest_latest",
      "paper_portfolio",
      "market_signals",
      "intel_query",
    ],
    required: ["market_calendar", "paper_portfolio"],
  },
];

afterEach(() => {
  setPrivateSettingsForTest(null);
  vi.restoreAllMocks();
});

describe("operatorMail / operatorName", () => {
  it("return the settings when present", () => {
    setPrivateSettingsForTest(PRIVATE_SETTINGS_FIXTURE);
    expect(operatorMail()).toBe(MAIL);
    expect(operatorName("the operator")).toBe(NAME);
  });

  it("return the fixed phrase and the call site's fallback when absent", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(operatorMail()).toBe(OPERATOR_MAIL_ABSENT);
    expect(operatorName("the operator")).toBe("the operator");
    expect(operatorName("operador")).toBe("operador");
  });

  it("the fixed phrase holds no @ and says no mail is sent", () => {
    expect(OPERATOR_MAIL_ABSENT).not.toContain("@");
    expect(OPERATOR_MAIL_ABSENT).toMatch(/no operator mail address is configured/);
    expect(OPERATOR_MAIL_ABSENT).toMatch(/do NOT send any mail/);
    expect(OPERATOR_MAIL_ABSENT).toMatch(/never guess/);
    expect(OPERATOR_MAIL_ABSENT).toMatch(/final output/);
  });

  it("read the settings at call time (hook set after import)", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(operatorMail()).toBe(OPERATOR_MAIL_ABSENT);
    expect(operatorMailConfigured()).toBe(false);
    setPrivateSettingsForTest({ "operator.mail": "later@example.com", "operator.name": "Latername" });
    expect(operatorMail()).toBe("later@example.com");
    expect(operatorMailConfigured()).toBe(true);
    expect(operatorName("the operator")).toBe("Latername");
  });

  it("operatorMail writes the fixed warning once per call when absent, none when present", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    operatorMail();
    operatorMail();
    expect(warn.mock.calls).toEqual([[OPERATOR_MAIL_ABSENT_WARNING], [OPERATOR_MAIL_ABSENT_WARNING]]);
    expect(OPERATOR_MAIL_ABSENT_WARNING).toMatch(/^\[operator-contact\] /);
    expect(OPERATOR_MAIL_ABSENT_WARNING).not.toContain("@");
    expect(OPERATOR_MAIL_ABSENT_WARNING).not.toContain("/");

    warn.mockClear();
    setPrivateSettingsForTest(PRIVATE_SETTINGS_FIXTURE);
    operatorMail();
    expect(operatorMailConfigured()).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("the chat-only routines never mail", () => {
  for (const r of CHAT_ONLY) {
    it.each([true, false])(`${r.file}: address configured = %s → no mail tool offered or required, no mail in the text`, (configured) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      if (configured) setPrivateSettingsForTest(PRIVATE_SETTINGS_FIXTURE);
      const s = r.submit();
      expect(s.tools).toEqual(r.offered);
      expect(s.requiredTools).toEqual(r.required);
      expect(s.description).not.toMatch(/mail|correo/i);
      expect(s.description).not.toMatch(ADDRESS_RE);
      expect(warn).not.toHaveBeenCalled();
    });
  }

  it("market-morning-scan.ts names the operator from the settings, with the fallback word when absent", () => {
    expect(createMarketMorningScan(DATE).description).toContain("You are Jarvis, the operator's market-intelligence ritual.");
    setPrivateSettingsForTest(PRIVATE_SETTINGS_FIXTURE);
    expect(createMarketMorningScan(DATE).description).toContain(`You are Jarvis, ${NAME}'s market-intelligence ritual.`);
  });
});

describe("the three mailed routines build their text from the settings", () => {
  for (const r of ROUTINES) {
    it(`${r.file}: hook set after import → the stand-ins are in the built text; offered and required tools as today`, () => {
      setPrivateSettingsForTest(PRIVATE_SETTINGS_FIXTURE);
      const s = r.submit();
      const d = s.description;
      expect(d).toContain(`gmail_send to ${MAIL} `);
      for (const [at] of r.names) expect(d).toContain(at(NAME));
      expect(d).not.toContain(OPERATOR_MAIL_ABSENT);
      expect(s.tools).toEqual(r.offered);
      expect(s.tools).toContain("gmail_send");
      expect(s.requiredTools).toEqual(r.required);
    });

    it(`${r.file}: settings absent → the fixed phrase and fallback words, no address, gmail_send neither offered nor required`, () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const s = r.submit();
      const d = s.description;
      expect(d).toContain(OPERATOR_MAIL_ABSENT);
      expect(d).not.toMatch(ADDRESS_RE);
      expect(d).not.toContain(NAME);
      for (const [at, fallback] of r.names) expect(d).toContain(at(fallback));
      expect(s.tools).not.toContain("gmail_send");
      expect(s.tools).toEqual(r.offered.filter((t) => t !== "gmail_send"));
      expect(s.requiredTools).toEqual(r.requiredAbsent);
      expect(s.requiredTools).not.toContain("gmail_send");
      expect(s.requiredTools).toEqual(r.required.filter((t) => t !== "gmail_send"));
    });
  }

  it("no routine file holds a mail address literal", () => {
    for (const r of [...ROUTINES, ...CHAT_ONLY]) {
      const source = readFileSync(new URL(`./${r.file}`, import.meta.url), "utf8");
      expect(source, r.file).not.toMatch(ADDRESS_RE);
    }
  });
});
