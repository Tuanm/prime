import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const procs: ReturnType<typeof Bun.spawn>[] = [];
afterAll(() => {
  for (const p of procs) p.kill();
});

function b64url(value: Uint8Array | string): string {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  let text = "";
  for (const b of bytes) text += String.fromCharCode(b);
  return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function signJwt(privateKey: CryptoKey, payload: Record<string, unknown>): Promise<string> {
  const header = { alg: "ES256", typ: "at+jwt", kid: "gw-key" };
  const head = b64url(JSON.stringify(header));
  const body = b64url(JSON.stringify(payload));
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, privateKey, new TextEncoder().encode(head + "." + body));
  return head + "." + body + "." + b64url(new Uint8Array(sig));
}

describe("real code-mcp hosted-app OAuth verification", () => {
  test("verifies a forwarded access token itself and refuses a wrong device/scope token", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prime-hosted-dev-"));
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
    const publicJwk = { ...((await crypto.subtle.exportKey("jwk", pair.publicKey)) as Record<string, unknown>), kid: "gw-key", alg: "ES256", use: "sig" };
    const jwksServer = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ keys: [publicJwk] }) });
    const issuer = `http://127.0.0.1:${jwksServer.port}`;

    let socket: { send(text: string): void } | undefined;
    const pending = new Map<string, (m: Record<string, any>) => void>();
    let ready!: () => void;
    const connected = new Promise<void>((r) => (ready = r));
    const gw = Bun.serve({
      port: 0,
      fetch(req, server) {
        if (server.upgrade(req)) return undefined;
        return new Response("no", { status: 400 });
      },
      websocket: {
        open(ws) {
          socket = ws;
        },
        message(_ws, data) {
          const m = JSON.parse(String(data)) as Record<string, any>;
          if (m.type === "register") ready();
          else if (m.id && pending.has(m.id)) pending.get(m.id)!(m);
        },
      },
    });
    const free = Bun.serve({ port: 0, fetch: () => new Response("") });
    const port = free.port;
    free.stop(true);
    try {
      const proc = Bun.spawn(
        [
          "bun",
          join(ROOT, "src", "code-mcp.ts"),
          "--gateway",
          `ws://127.0.0.1:${gw.port}`,
          "--id",
          "laptop",
          "--port",
          String(port),
          "--bind",
          "127.0.0.1",
          "--token",
          "t",
          "--oauth-jwks",
          `http://127.0.0.1:${jwksServer.port}/oauth/jwks.json`,
          "--oauth-issuer",
          issuer,
          "--callers",
          join(dir, "callers.json"),
        ],
        { cwd: dir, env: { ...process.env, HOME: dir }, stdout: "ignore", stderr: "pipe" },
      );
      procs.push(proc);
      let logText = "";
      void (async () => {
        const reader = (proc.stderr as ReadableStream<Uint8Array>).getReader();
        const decoder = new TextDecoder();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          logText += decoder.decode(value, { stream: true });
        }
      })().catch(() => undefined);
      await Promise.race([
        connected,
        proc.exited.then(async (code) => {
          await new Promise((r) => setTimeout(r, 100));
          throw new Error(`code-mcp exited ${code}: ${logText}`);
        }),
      ]);
      let n = 0;
      const send = (frame: Record<string, unknown>) => {
        const id = `f${++n}`;
        return new Promise<Record<string, any>>((resolve, reject) => {
          const t = setTimeout(() => reject(new Error("no reply: " + logText)), 20_000);
          pending.set(id, (m) => {
            clearTimeout(t);
            resolve(m);
          });
          socket!.send(JSON.stringify({ id, ...frame }));
        });
      };
      const now = Math.floor(Date.now() / 1000);
      const claims = {
        iss: issuer,
        sub: "user@example.com",
        client_id: "pc_test",
        device_id: "laptop",
        scope: "mcp:device:laptop offline_access",
        iat: now,
        exp: now + 600,
        jti: "j1",
      };
      const token = await signJwt(pair.privateKey, claims);
      const frame = { request: { jsonrpc: "2.0", id: 5, method: "tools/list", params: {} }, auth: { token } };
      const okReply = await send(frame);
      const okBody = okReply.response ?? JSON.parse(okReply.responseText);
      expect(Array.isArray(okBody.result?.tools)).toBe(true);
      // A token for another device is refused even if its signature is valid.
      const wrong = await signJwt(pair.privateKey, { ...claims, device_id: "other", scope: "mcp:device:other" });
      const refused = await send({ ...frame, auth: { token: wrong } });
      const refusedBody = refused.response ?? JSON.parse(refused.responseText);
      expect(refusedBody.error?.code).toBe(-32001);
      expect(refusedBody.error?.data?.reason).toBe("oauth-wrong-device");
      proc.kill();
    } finally {
      gw.stop(true);
      jwksServer.stop(true);
    }
  });
});
