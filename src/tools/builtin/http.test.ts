/**
 * http_fetch tests — SSRF redirect-follow guard (H3).
 *
 * The tool validates the initial URL, but undici would follow a 3xx Location
 * UNCHECKED. These tests mock global fetch and assert every redirect hop is
 * re-validated against the outbound SSRF guard before it is followed.
 *
 * Start URLs use PUBLIC IP literals so validateOutboundUrlResolved takes the
 * sync path (no DNS lookup) — deterministic and offline-safe.
 */

import { describe, it, expect, afterEach, vi } from "vitest";
import { httpTool } from "./http.js";

// Ruling 3c fold F2: one synthetic stored value stands in for the store.
const SCRUB_SYN = vi.hoisted(() => "cut-" + "h".repeat(20));
vi.mock("../../lib/secret-refs.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/secret-refs.js")>()),
  scrubSecrets: (t: string) => t.replaceAll(SCRUB_SYN, "[oculto]"),
}));

// Host names resolve to one public address without a real lookup.
vi.mock("node:dns/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:dns/promises")>()),
  lookup: async () => [{ address: "93.184.216.34", family: 4 }],
}));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("http_fetch — redirect SSRF guard", () => {
  it("rejects a redirect whose Location resolves to a private IP", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://127.0.0.1:8100/admin" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const out = await httpTool.execute({ url: "http://93.184.216.34/" });
    const parsed = JSON.parse(out) as { error?: string; url?: string };

    expect(parsed.error).toMatch(/redirect/i);
    expect(parsed.url).toContain("127.0.0.1");
    // The 302 was inspected but NEVER followed to the internal target.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("follows a safe redirect and returns the final body", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: "http://93.184.216.35/next" },
        }),
      )
      .mockResolvedValueOnce(new Response("final body", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const out = await httpTool.execute({ url: "http://93.184.216.34/" });
    const parsed = JSON.parse(out) as {
      status?: number;
      body?: string;
      finalUrl?: string;
    };

    expect(parsed.status).toBe(200);
    expect(parsed.body).toBe("final body");
    expect(parsed.finalUrl).toBe("http://93.184.216.35/next");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("returns a plain 200 body when there is no redirect", async () => {
    const fetchMock = vi.fn(async () => new Response("ok", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const out = await httpTool.execute({ url: "http://93.184.216.34/" });
    const parsed = JSON.parse(out) as { status?: number; body?: string };

    expect(parsed.status).toBe(200);
    expect(parsed.body).toBe("ok");
  });

  it("caps the redirect chain", async () => {
    // Always redirect to another safe public IP literal — the loop must give
    // up after MAX_REDIRECTS rather than spin forever.
    const fetchMock = vi.fn(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://93.184.216.35/loop" },
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const out = await httpTool.execute({ url: "http://93.184.216.34/" });
    const parsed = JSON.parse(out) as { error?: string };

    expect(parsed.error).toMatch(/too many redirects/i);
  });

  it("still rejects the initial URL when it is private (unchanged)", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const out = await httpTool.execute({ url: "http://127.0.0.1:8080/" });
    const parsed = JSON.parse(out) as { error?: string };

    expect(parsed.error).toBeTruthy();
    // Blocked before any network call.
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("http_fetch — what a redirect to another site receives", () => {
  const ALL = {
    authorization: "Bearer test-key",
    "x-api-key": "test-key",
    cookie: "session=test-key",
    accept: "text/plain",
  };
  const REDUCED = { accept: "text/plain" };

  /** Answers with each redirect in turn, then 200; returns what every hop received. */
  function stubChain(...redirects: Array<[status: number, location: string]>) {
    const hops: Array<{
      url: string;
      method?: string;
      headers: Record<string, string>;
      body: unknown;
    }> = [];
    const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
      hops.push({
        url,
        method: init.method,
        headers: Object.fromEntries(new Headers(init.headers).entries()),
        body: init.body,
      });
      const redirect = redirects[hops.length - 1];
      return redirect
        ? new Response(null, {
            status: redirect[0],
            headers: { location: redirect[1] },
          })
        : new Response("done", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    return hops;
  }

  async function run(args: Record<string, unknown>) {
    return JSON.parse(await httpTool.execute(args)) as Record<string, unknown>;
  }

  it("another host: only the allowed headers go along, and the result says so", async () => {
    const hops = stubChain([302, "https://b.example/next"]);
    const result = await run({ url: "https://a.example/", headers: ALL });
    expect(hops.map((h) => h.headers)).toEqual([ALL, REDUCED]);
    expect(hops.map((h) => h.body)).toEqual([undefined, undefined]);
    expect(result.status).toBe(200);
    expect(result.headers_dropped_on_redirect).toBe(true);
  });

  it("same origin: every header goes along, no extra field", async () => {
    const hops = stubChain([302, "/next"]);
    const result = await run({ url: "https://a.example/", headers: ALL });
    expect(hops.map((h) => h.headers)).toEqual([ALL, ALL]);
    expect(hops.map((h) => h.body)).toEqual([undefined, undefined]);
    expect(result.status).toBe(200);
    expect(result).not.toHaveProperty("headers_dropped_on_redirect");
  });

  it("same host from http to https on default ports: every header goes along", async () => {
    const hops = stubChain([302, "https://a.example/"]);
    const result = await run({ url: "http://a.example/", headers: ALL });
    expect(hops.map((h) => h.headers)).toEqual([ALL, ALL]);
    expect(hops.map((h) => h.body)).toEqual([undefined, undefined]);
    expect(result.status).toBe(200);
    expect(result).not.toHaveProperty("headers_dropped_on_redirect");
  });

  it("same host from https to http: only the allowed headers go along", async () => {
    const hops = stubChain([302, "http://a.example/"]);
    const result = await run({ url: "https://a.example/", headers: ALL });
    expect(hops.map((h) => h.headers)).toEqual([ALL, REDUCED]);
    expect(hops.map((h) => h.body)).toEqual([undefined, undefined]);
    expect(result.headers_dropped_on_redirect).toBe(true);
  });

  it.each([
    ["https://a.example/", "https://a.example:8443/"],
    ["http://a.example/", "https://a.example:8443/"],
    ["http://a.example:8081/", "https://a.example/"],
  ])("same host, another port (%s to %s): only the allowed headers go along", async (from, to) => {
    const hops = stubChain([302, to]);
    const result = await run({ url: from, headers: ALL });
    expect(hops.map((h) => h.headers)).toEqual([ALL, REDUCED]);
    expect(hops.map((h) => h.body)).toEqual([undefined, undefined]);
    expect(result.headers_dropped_on_redirect).toBe(true);
  });

  it("back to the first site: the headers left out stay out", async () => {
    const hops = stubChain(
      [302, "https://b.example/"],
      [302, "https://a.example/back"],
    );
    const result = await run({ url: "https://a.example/", headers: ALL });
    expect(hops.map((h) => h.url)).toEqual([
      "https://a.example/",
      "https://b.example/",
      "https://a.example/back",
    ]);
    expect(hops.map((h) => h.headers)).toEqual([ALL, REDUCED, REDUCED]);
    expect(hops.map((h) => h.body)).toEqual([undefined, undefined, undefined]);
    expect(result.headers_dropped_on_redirect).toBe(true);
  });

  it.each([307, 308])("%i with a body to another host is not followed", async (status) => {
    const hops = stubChain([status, "https://b.example/hidden-path?q=hidden-query"]);
    const result = await run({
      url: "https://a.example/start",
      method: "POST",
      headers: ALL,
      body: "test-body",
    });
    expect(hops).toHaveLength(1);
    expect(hops[0].headers).toEqual(ALL);
    expect(hops[0].body).toBe("test-body");
    expect(Object.keys(result)).toEqual(["error", "url", "status"]);
    expect(result.url).toBe("https://a.example/start");
    expect(result.status).toBe(status);
    expect(result.error).toMatch(/not followed.*body/);
    expect(result.error).not.toContain("hidden");
  });

  it.each([
    [307, 0],
    [308, false],
  ])("%i with the non-text body %s to another host is not followed", async (status, body) => {
    const hops = stubChain([status, "https://b.example/hidden-path?q=hidden-query"]);
    const result = await run({
      url: "https://a.example/start",
      method: "POST",
      headers: ALL,
      body,
    });
    expect(hops).toHaveLength(1);
    expect(hops[0].headers).toEqual(ALL);
    expect(hops[0].body).toBe(body);
    expect(Object.keys(result)).toEqual(["error", "url", "status"]);
    expect(result.url).toBe("https://a.example/start");
    expect(result.status).toBe(status);
    expect(result.error).toMatch(/not followed.*body/);
    expect(result.error).not.toContain("hidden");
  });

  it.each([
    ["an empty body", { body: "" }],
    ["no body", {}],
  ])("307 on a POST with %s to another host is followed with the allowed headers", async (_name, extra: { body?: string }) => {
    const hops = stubChain([307, "https://b.example/"]);
    const result = await run({
      url: "https://a.example/",
      method: "POST",
      headers: ALL,
      ...extra,
    });
    expect(hops.map((h) => h.method)).toEqual(["POST", "POST"]);
    expect(hops.map((h) => h.headers)).toEqual([ALL, REDUCED]);
    expect(hops.map((h) => h.body)).toEqual([extra.body, extra.body]);
    expect(result.status).toBe(200);
    expect(result.headers_dropped_on_redirect).toBe(true);
  });

  it("307 with a body to the same origin is followed with body and headers", async () => {
    const hops = stubChain([307, "/next"]);
    const result = await run({
      url: "https://a.example/",
      method: "POST",
      headers: ALL,
      body: "test-body",
    });
    expect(hops.map((h) => h.method)).toEqual(["POST", "POST"]);
    expect(hops.map((h) => h.headers)).toEqual([ALL, ALL]);
    expect(hops.map((h) => h.body)).toEqual(["test-body", "test-body"]);
    expect(result.status).toBe(200);
    expect(result).not.toHaveProperty("headers_dropped_on_redirect");
  });

  it("307 without a body to another host is followed with the allowed headers", async () => {
    const hops = stubChain([307, "https://b.example/"]);
    const result = await run({ url: "https://a.example/", headers: ALL });
    expect(hops.map((h) => h.method)).toEqual(["GET", "GET"]);
    expect(hops.map((h) => h.headers)).toEqual([ALL, REDUCED]);
    expect(hops.map((h) => h.body)).toEqual([undefined, undefined]);
    expect(result.status).toBe(200);
    expect(result.headers_dropped_on_redirect).toBe(true);
  });

  it("header names in mixed case are treated the same", async () => {
    const hops = stubChain([302, "https://b.example/"]);
    const result = await run({
      url: "https://a.example/",
      headers: { Authorization: "Bearer test-key", Accept: "text/plain" },
    });
    expect(hops.map((h) => h.headers)).toEqual([
      { authorization: "Bearer test-key", accept: "text/plain" },
      REDUCED,
    ]);
    expect(hops.map((h) => h.body)).toEqual([undefined, undefined]);
    expect(result.headers_dropped_on_redirect).toBe(true);
  });

  it("another host with nothing to leave out: no extra field", async () => {
    const hops = stubChain([302, "https://b.example/"]);
    const result = await run({ url: "https://a.example/", headers: REDUCED });
    expect(hops.map((h) => h.headers)).toEqual([REDUCED, REDUCED]);
    expect(hops.map((h) => h.body)).toEqual([undefined, undefined]);
    expect(result.status).toBe(200);
    expect(result).not.toHaveProperty("headers_dropped_on_redirect");
  });

  it("a blocked target is still reported as blocked when a body is present", async () => {
    const hops = stubChain([307, "http://127.0.0.1/admin"]);
    const result = await run({
      url: "https://a.example/",
      method: "POST",
      headers: ALL,
      body: "test-body",
    });
    expect(hops).toHaveLength(1);
    expect(hops[0].headers).toEqual(ALL);
    expect(hops[0].body).toBe("test-body");
    expect(Object.keys(result)).toEqual(["error", "url"]);
    expect(result.error).toMatch(/^Blocked redirect: /);
    expect(result.url).toBe("http://127.0.0.1/admin");
  });
});

describe("http_fetch — stored secrets (ruling 3c)", () => {
  it("a stored value straddling the 20,000-char body cap is scrubbed before the cut", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response("x".repeat(19_995) + SCRUB_SYN, { status: 200 }),
      ),
    );
    const out = await httpTool.execute({ url: "http://93.184.216.34/" });
    const { body } = JSON.parse(out) as { body: string };
    expect(body.slice(19_995)).toMatch(/^\[ocul\n\.\.\. \(truncated/);
    expect(body).not.toContain(SCRUB_SYN.slice(0, 5));
  });
});

// Description pins: the tool's whole description text as registered.
describe("tool description texts", () => {
  it("http_fetch: the whole description", () => {
    expect(httpTool.definition.function.description).toBe(`Make an HTTP request to a public URL and return the response (status + headers + truncated body).

Any other tool named in this description or its parameters is usable only when it is among your tools.

DO NOT USE WHEN:
- You want the readable text of a web page → use web_read (clean Markdown, no headers noise).
- A dedicated tool covers the service (gmail_*, gdocs_*, crm_query, wp_*) → use it (it handles auth).

WHEN TO USE:
- Calling a JSON API without a dedicated tool (small internal service, webhook test, an ad-hoc REST endpoint)
- POSTing to a form or webhook the user supplies
- Fetching a raw file that is NOT an HTML page (PDF → pdf_read, HTML → web_read instead)

WHEN NOT TO USE:
- Search → use web_search / exa_search
- Google Workspace APIs → use the gdocs/gsheets/gdrive/gmail/calendar tools (they handle OAuth)
- Creating a GitHub repository or pull request → use gh_repo_create or gh_create_pr
- WordPress → use wp_* tools (auth, media handling)

STORED CREDENTIALS:
- Write {{SECRET_<NAME>}} in the url, a header or the body (e.g. "Authorization": "Bearer {{SECRET_<NAME>}}"); the saved value is substituted at execution and never shown to you. Never type the value or a hidden-value placeholder.

BOUNDARIES:
- Body is truncated to 20,000 chars.
- Timeout is 15s. Slow endpoints will fail — don't retry in a loop.
- SSRF-protected: private IPs (10.x, 192.168.x, 169.254.x), localhost, metadata endpoints all rejected.
- Supports GET, POST, PUT, DELETE, PATCH.`);
  });
});
