import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyReplySig } from "../src/caller-auth.ts";
import { addCaller, loadOrCreateCallerKey, signCall } from "../src/caller-key.ts";
import { openE2eeResponse, sealE2eeRequest, verifyDeviceIdentity, type DeviceIdentity } from "../src/e2ee.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const procs: ReturnType<typeof Bun.spawn>[] = [];
afterAll(() => {
  for (const p of procs) p.kill();
});

describe("real code-mcp behind a gateway: local E2EE tier", () => {
  test("accepts a signed HPKE envelope, runs the call, and signs+seals the reply", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prime-e2ee-dev-"));
    const callers = join(dir, "callers.json");
    const keyPath = join(dir, "caller.pem");
    const key = loadOrCreateCallerKey(keyPath);
    addCaller(callers, { pub: key.publicKey, label: "test" });

    let socket: { send(text: string): void } | undefined;
    const pending = new Map<string, (m: Record<string, any>) => void>();
    let ready!: () => void;
    const connected = new Promise<void>((r) => (ready = r));
    let registeredFrame: Record<string, any> | undefined;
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
          if (m.type === "register") {
            registeredFrame = m;
            ready();
          } else if (m.id && pending.has(m.id)) pending.get(m.id)!(m);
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
          "--caller-auth",
          "enforce",
          "--callers",
          callers,
          "--token",
          "t",
        ],
        { cwd: dir, env: { ...process.env, HOME: dir, PRIME_CALLER_KEY: keyPath, PRIME_DEVICE_KEYS: join(dir, "pins.json") }, stdout: "ignore", stderr: "pipe" },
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
      const identity = registeredFrame?.identity as DeviceIdentity | undefined;
      expect(registeredFrame?.type).toBe("register");
      expect(verifyDeviceIdentity(identity)).toBeTruthy();

      let n = 0;
      const send = (frame: Record<string, unknown>) => {
        const id = `f${++n}`;
        return new Promise<Record<string, any>>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("no reply from code-mcp: " + logText)), 20_000);
          pending.set(id, (m) => {
            clearTimeout(timer);
            resolve(m);
          });
          socket!.send(JSON.stringify({ id, ...frame }));
        });
      };

      const inner = JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list", params: {} });
      const sealed = sealE2eeRequest({ deviceId: "laptop", deviceX25519: identity!.x25519, clientKeyId: key.keyId, requestText: inner });
      const callerSig = signCall(key, "device:laptop", sealed.envelopeText);
      const reply = await send({ e2ee: sealed.envelopeText, callerSig });
      expect(typeof reply.responseText).toBe("string");
      expect(reply.responseText.includes("tools/list")).toBe(false);
      const nonce = callerSig.split(".")[3]!;
      const pub = verifyReplySig(reply.replySig, nonce, sealed.envelopeText, reply.responseText);
      expect(pub).toBeTruthy();
      // The identity's Ed25519 key is the one signing the reply.
      expect(pub!.toString("base64url")).toBe(identity!.ed25519);
      const plain = openE2eeResponse(sealed, reply.responseText);
      const parsed = JSON.parse(plain) as { result?: { tools?: { name: string }[] } };
      const names = (parsed.result?.tools ?? []).map((t) => t.name);
      expect(names.length).toBeGreaterThan(0);

      // Replaying the same envelope is refused (a replay refusal is deliberately not signed).
      const replay = await send({ e2ee: sealed.envelopeText, callerSig });
      const replayJson = replay.response ?? (() => {
        try {
          return JSON.parse(openE2eeResponse(sealed, replay.responseText));
        } catch {
          return JSON.parse(replay.responseText);
        }
      })();
      expect(replayJson.error?.code).toBe(-32001);
      expect(replayJson.error?.data?.reason).toBe("replay");

      // A key restricted to `ls` cannot open an E2EE envelope that asks for another tool.
      addCaller(callers, { pub: key.publicKey, tools: ["ls"] });
      const deniedInner = JSON.stringify({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "read", arguments: { path: join(dir, "nope.txt") } } });
      const deniedSealed = sealE2eeRequest({ deviceId: "laptop", deviceX25519: identity!.x25519, clientKeyId: key.keyId, requestText: deniedInner });
      const deniedReply = await send({ e2ee: deniedSealed.envelopeText, callerSig: signCall(key, "device:laptop", deniedSealed.envelopeText) });
      expect(typeof deniedReply.responseText).toBe("string");
      const deniedJson = JSON.parse(openE2eeResponse(deniedSealed, deniedReply.responseText)) as { error?: { code?: number; data?: { reason?: string } } };
      expect(deniedJson.error?.code).toBe(-32001);
      expect(deniedJson.error?.data?.reason).toBe("tool-not-allowed");

      // The envelope's clientKeyId must name the caller whose key signed the outer envelope.
      const otherKey = loadOrCreateCallerKey(join(dir, "other.pem"));
      const spoofInner = JSON.stringify({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "ls", arguments: { path: dir } } });
      const spoofSealed = sealE2eeRequest({ deviceId: "laptop", deviceX25519: identity!.x25519, clientKeyId: otherKey.keyId, requestText: spoofInner });
      const spoofReply = await send({ e2ee: spoofSealed.envelopeText, callerSig: signCall(key, "device:laptop", spoofSealed.envelopeText) });
      expect(typeof spoofReply.responseText).toBe("string");
      const spoofJson = JSON.parse(openE2eeResponse(spoofSealed, spoofReply.responseText)) as { error?: { code?: number } };
      expect(spoofJson.error?.code).toBe(-32600);
      proc.kill();
    } finally {
      gw.stop(true);
    }
  });
});
