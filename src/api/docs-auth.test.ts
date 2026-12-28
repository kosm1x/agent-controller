import { describe, it, expect, vi } from "vitest";
import { createApp } from "./index.js";

// Only the lookup of the service's key is stood in for; the rest of the
// config module stays real.
const TEST_KEY = vi.hoisted(() => "test-key");
vi.mock("../config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../config.js")>()),
  getConfig: () => ({ apiKey: TEST_KEY }),
}));

// The raw files describe the service's internals: no caller gets them keyless.
const peer = (remoteAddress: string) => ({
  incoming: { socket: { remoteAddress } },
});
const PATHS = ["/docs/raw/CLAUDE.md", "/docs/llms.txt", "/docs/"];

describe("/docs auth gate", () => {
  const app = createApp();

  it("rejects a public peer without an API key", async () => {
    for (const path of PATHS) {
      const res = await app.request(path, {}, peer("203.0.113.7"));
      expect(res.status, path).toBe(401);
    }
  });

  it("rejects a loopback peer without an API key", async () => {
    for (const path of PATHS) {
      const res = await app.request(path, {}, peer("127.0.0.1"));
      expect(res.status, path).toBe(401);
    }
  });

  it("rejects a loopback peer with a wrong API key", async () => {
    for (const path of PATHS) {
      const res = await app.request(
        path,
        { headers: { "X-Api-Key": "wrong-key" } },
        peer("127.0.0.1"),
      );
      expect(res.status, path).toBe(403);
    }
  });

  it("serves a loopback peer with the API key, without shared caching", async () => {
    const res = await app.request(
      "/docs/raw/CLAUDE.md",
      { headers: { "X-Api-Key": TEST_KEY } },
      peer("127.0.0.1"),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toMatch(/^private\b/);
  });
});
