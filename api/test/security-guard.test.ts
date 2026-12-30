import { describe, expect, test } from "bun:test";
import { scanSource } from "../../scripts/check-security.ts";

describe("security guardrails", () => {
  test("flags unbounded public body reads, fetches without a timeout, and raw clientIp limiter keys", () => {
    const bad = [
      'async function route(request: Request) { await request.json(); await request.text(); }',
      'async function out() { return fetch("https://example.test/data"); }',
      'function limited(limiter: any, request: Request) { return limiter.allow(clientIp(request)); }',
    ].join("\n");
    const problems = scanSource("api/src/new-route.ts", bad);
    expect(problems.map((p) => p.rule).sort()).toEqual(["bounded-body", "bounded-body", "fetch-timeout", "ipv6-rate-key"]);
  });

  test("allows bounded helpers, explicit signals, clientKey, internal DO fetches, and strings/comments", () => {
    const good = `
      // fetch("https://example.test/no-timeout") in a comment is not code
      const ui = \`fetch("/api/session")\`;
      async function fetch(request: Request) { return new Response("internal stub method"); }
      async function route(request: Request, stub: any, limiter: any) {
        const text = await readBoundedText(request, 1024);
        limiter.allow(clientKey(request));
        await stub.fetch("https://internal/");
        return fetch("https://example.test/data", { signal: AbortSignal.timeout(1000), body: text });
      }
    `;
    expect(scanSource("api/src/safe-route.ts", good)).toEqual([]);
  });

  test("flags request.json().catch(() => ({})) because a literal null slips through", () => {
    const problems = scanSource("api/src/route.ts", 'const body = await request.json().catch(() => ({}));');
    expect(problems.map((p) => p.rule)).toContain("json-null-body");
  });

  test("requires CLI fetches to carry a signal", () => {
    expect(scanSource("cli/src/unsafe.ts", 'fetch("https://example.test")')).toHaveLength(1);
    expect(scanSource("cli/src/unsafe.ts", 'fetch("https://example.test", { method: "POST" })')).toHaveLength(1);
    expect(scanSource("cli/src/safe.ts", 'fetch("https://example.test", { signal: AbortSignal.timeout(5000) })')).toEqual([]);
    expect(scanSource("cli/src/safe.ts", 'fetch("https://example.test", { signal: controller.signal })')).toEqual([]);
  });

  test("internal Durable Object files are allowlisted for their already-bounded bodies", () => {
    expect(scanSource("api/src/files-do.ts", "const body = await request.json();")).toEqual([]);
    expect(scanSource("api/src/files-routes.ts", "const body = await request.json();")).toHaveLength(1);
  });
});
