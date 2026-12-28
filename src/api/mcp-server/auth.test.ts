/**
 * Tests for the bearer-token auth middleware.
 *
 * Runs on the real `mcp_tokens` schema from initDatabase(":memory:") so the
 * revoked / expiry predicate is checked against the table it gates.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import client from "prom-client";
import { closeDatabase, initDatabase } from "../../db/index.js";
import { mcpAuth } from "./auth.js";

let db: Database.Database;

/** Either the middleware's 401 body or the /probe route body below. */
type ProbeBody = { error?: string; id?: number; client?: string; scope?: string };

function insertToken(clientName: string, rawToken: string): number {
  const hash = createHash("sha256").update(rawToken).digest("hex");
  const info = db
    .prepare(
      "INSERT INTO mcp_tokens (token_hash, client_name, scope) VALUES (?, ?, 'read_only') RETURNING id",
    )
    .get(hash, clientName) as { id: number };
  return info.id;
}

// Long tokens for tests — must be >= 32 chars to pass the BEARER_RE
// min-length rule introduced in v7.7.1.
const TOKEN_A = "jrvs_a11111111111111111111111111111111111111111111";
const TOKEN_B = "jrvs_b22222222222222222222222222222222222222222222";
const TOKEN_C = "jrvs_c33333333333333333333333333333333333333333333";
const TOKEN_D = "jrvs_d44444444444444444444444444444444444444444444";
const TOKEN_E = "jrvs_e55555555555555555555555555555555555555555555";
const TOKEN_F = "jrvs_f66666666666666666666666666666666666666666666";

beforeEach(() => {
  db = initDatabase(":memory:");
});

afterEach(() => {
  closeDatabase();
});

function makeApp() {
  const app = new Hono();
  app.use("/*", mcpAuth());
  app.get("/probe", (c) => {
    const token = c.get("mcpToken");
    return c.json({
      id: token.id,
      client: token.clientName,
      scope: token.scope,
    });
  });
  return app;
}

async function refusals(): Promise<Record<string, number>> {
  const metric = await client.register.getSingleMetric("mc_api_refusals_total")!.get();
  return Object.fromEntries(metric.values.map((v) => [String(v.labels.reason), v.value]));
}

/** The refusal reasons that moved since the case began, with how much. */
async function moved(): Promise<Record<string, number>> {
  const now = await refusals();
  return Object.fromEntries(
    Object.keys(now)
      .map((r): [string, number] => [r, now[r] - (atStart[r] ?? 0)])
      .filter(([, n]) => n !== 0),
  );
}

let atStart: Record<string, number>;
beforeEach(async () => {
  atStart = await refusals();
});

describe("mcpAuth middleware", () => {
  it("rejects requests with no Authorization header (401)", async () => {
    const app = makeApp();
    const res = await app.request("/probe");
    expect(res.status).toBe(401);
    const body = (await res.json()) as ProbeBody;
    expect(body.error).toBe("missing_or_malformed_bearer");
    expect(await moved()).toEqual({ no_token: 1 });
  });

  it("rejects malformed Authorization header (401)", async () => {
    const app = makeApp();
    const res = await app.request("/probe", {
      headers: { Authorization: "Basic abc123" },
    });
    expect(res.status).toBe(401);
    expect(await moved()).toEqual({ no_token: 1 });
  });

  it("rejects unknown tokens (401)", async () => {
    const app = makeApp();
    const res = await app.request("/probe", {
      headers: { Authorization: `Bearer ${TOKEN_A}` },
    });
    expect(res.status).toBe(401);
    const body = (await res.json()) as ProbeBody;
    expect(body.error).toBe("invalid_or_revoked_token");
    expect(await moved()).toEqual({ wrong_token: 1 });
  });

  it("accepts valid tokens and populates mcpToken in context", async () => {
    const id = insertToken("claude-code-test", TOKEN_A);

    const app = makeApp();
    const res = await app.request("/probe", {
      headers: { Authorization: `Bearer ${TOKEN_A}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ProbeBody;
    expect(body).toMatchObject({
      id,
      client: "claude-code-test",
      scope: "read_only",
    });
    expect(await moved()).toEqual({});
  });

  it("rejects revoked tokens (401)", async () => {
    const id = insertToken("claude-code-revoked", TOKEN_B);
    db.prepare("UPDATE mcp_tokens SET revoked = 1 WHERE id = ?").run(id);

    const app = makeApp();
    const res = await app.request("/probe", {
      headers: { Authorization: `Bearer ${TOKEN_B}` },
    });
    expect(res.status).toBe(401);
    expect(await moved()).toEqual({ wrong_token: 1 });
  });

  it("touches last_used_at on successful auth", async () => {
    const id = insertToken("claude-code-touch", TOKEN_C);

    const app = makeApp();
    await app.request("/probe", {
      headers: { Authorization: `Bearer ${TOKEN_C}` },
    });

    const row = db
      .prepare("SELECT last_used_at FROM mcp_tokens WHERE id = ?")
      .get(id) as { last_used_at: string | null };
    expect(row.last_used_at).not.toBeNull();
  });

  // v7.7.1 M5 regression — BEARER_RE min length 32 chars. Short tokens
  // make probing cheap and must be refused at the regex layer, before
  // any DB lookup.
  it("rejects tokens shorter than 32 chars (401)", async () => {
    const shortToken = "jrvs_short";
    const app = makeApp();
    const res = await app.request("/probe", {
      headers: { Authorization: `Bearer ${shortToken}` },
    });
    expect(res.status).toBe(401);
    const body = (await res.json()) as ProbeBody;
    expect(body.error).toBe("missing_or_malformed_bearer");
    expect(await moved()).toEqual({ no_token: 1 });
  });

  it("rejects tokens with exactly 31 chars (boundary)", async () => {
    // 31 chars total — one below the floor
    const boundary = "a".repeat(31);
    const app = makeApp();
    const res = await app.request("/probe", {
      headers: { Authorization: `Bearer ${boundary}` },
    });
    expect(res.status).toBe(401);
    const body = (await res.json()) as ProbeBody;
    expect(body.error).toBe("missing_or_malformed_bearer");
    expect(await moved()).toEqual({ no_token: 1 });
  });

  // v7.7.1 W2 regression — expires_at enforcement
  it("rejects tokens with expires_at in the past (401)", async () => {
    const id = insertToken("claude-code-expired", TOKEN_D);
    db.prepare(
      "UPDATE mcp_tokens SET expires_at = datetime('now', '-1 hours') WHERE id = ?",
    ).run(id);

    const app = makeApp();
    const res = await app.request("/probe", {
      headers: { Authorization: `Bearer ${TOKEN_D}` },
    });
    expect(res.status).toBe(401);
    const body = (await res.json()) as ProbeBody;
    expect(body.error).toBe("invalid_or_revoked_token");
    expect(await moved()).toEqual({ wrong_token: 1 });
  });

  it("accepts tokens with expires_at in the future", async () => {
    const id = insertToken("claude-code-future", TOKEN_E);
    db.prepare(
      "UPDATE mcp_tokens SET expires_at = datetime('now', '+1 days') WHERE id = ?",
    ).run(id);

    const app = makeApp();
    const res = await app.request("/probe", {
      headers: { Authorization: `Bearer ${TOKEN_E}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ProbeBody;
    expect(body.id).toBe(id);
  });

  it("accepts tokens with expires_at NULL (no expiry)", async () => {
    const id = insertToken("claude-code-forever", TOKEN_F);
    // expires_at stays NULL from insertToken helper

    const app = makeApp();
    const res = await app.request("/probe", {
      headers: { Authorization: `Bearer ${TOKEN_F}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as ProbeBody;
    expect(body.id).toBe(id);
  });
});
