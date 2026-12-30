import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CallerAuth } from "../src/caller-auth.ts";
import { addCaller, loadOrCreateCallerKey, signCall, CallSigner } from "../src/caller-key.ts";
import { GatewayClient } from "../src/client.ts";
import {
  E2eeError,
  openE2eeRequest,
  openE2eeResponse,
  sealE2eeRequest,
  sealE2eeResponse,
  verifyDeviceIdentity,
  loadOrCreateX25519KeyFile,
} from "../src/e2ee.ts";
import { CALL_SIG_HEADER, parseCallSig, verifyCallSignature } from "../src/caller-key.ts";
import { verifyReplySig } from "../src/caller-auth.ts";

const scratch = () => mkdtempSync(join(tmpdir(), "prime-e2ee-"));

describe("E2EE envelope", () => {
  test("HPKE request/response opens only for the right keys and binds the request", () => {
    const deviceKey = loadOrCreateX25519KeyFile(join(scratch(), "device-x25519.pem"));
    const requestText = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "echo", arguments: { text: "secret" } } });
    const state = sealE2eeRequest({ deviceId: "dev-1", deviceX25519: deviceKey.publicB64u, clientKeyId: "client-1", requestText });
    expect(state.envelopeText.includes("secret")).toBe(false);
    const opened = openE2eeRequest(state.envelopeText, deviceKey.secret, "dev-1");
    expect(opened.requestText).toBe(requestText);
    const responseText = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: "response-secret-7f3a9c" }] } });
    const sealed = sealE2eeResponse(state.envelopeText, opened.epk, responseText);
    expect(sealed.envelopeText.includes("response-secret-7f3a9c")).toBe(false);
    expect(openE2eeResponse(state, sealed.envelopeText)).toBe(responseText);
    // Tampered ciphertext / wrong key fails closed.
    const tampered = JSON.stringify({ ...sealed.envelope, ct: sealed.envelope.ct.slice(0, -4) + "AAAA" });
    expect(() => openE2eeResponse(state, tampered)).toThrow(E2eeError);
    const otherKey = loadOrCreateX25519KeyFile(join(scratch(), "other.pem"));
    expect(() => openE2eeRequest(state.envelopeText, otherKey.secret, "dev-1")).toThrow(E2eeError);
    expect(() => openE2eeRequest(state.envelopeText, deviceKey.secret, "dev-2")).toThrow(E2eeError);
  });

  test("device identity bundle signs the Ed25519 + X25519 binding", () => {
    const dir = scratch();
    const auth = new CallerAuth({ deviceId: "dev-1", callersFile: join(dir, "callers.json"), stateDir: join(dir, "state") });
    const identity = auth.e2eeIdentity()!;
    const verified = verifyDeviceIdentity(identity)!;
    expect(verified.deviceId).toBe("dev-1");
    expect(verified.x25519B64u).toBe(identity.x25519);
    expect(verified.ed25519B64u).toBe(identity.ed25519);
    expect(verifyDeviceIdentity({ ...identity, x25519: "A".repeat(43) })).toBeUndefined();
    expect(verifyDeviceIdentity({ ...identity, deviceId: "dev-2" })).toBeUndefined();
  });

  test("CallerAuth.admitE2ee verifies caller signature and rejects replay or unknown caller", async () => {
    const dir = scratch();
    const callers = join(dir, "callers.json");
    const key = loadOrCreateCallerKey(join(dir, "caller.pem"));
    addCaller(callers, { pub: key.publicKey, label: "tester" });
    const auth = new CallerAuth({ deviceId: "dev-1", callersFile: callers, stateDir: join(dir, "state") });
    const requestText = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const state = sealE2eeRequest({ deviceId: "dev-1", deviceX25519: auth.e2eeIdentity()!.x25519, clientKeyId: key.keyId, requestText });
    const sig = signCall(key, "device:dev-1", state.envelopeText);
    const admitted = auth.admitE2ee({ e2ee: state.envelopeText, callerSig: sig });
    expect(admitted.ok).toBe(true);
    if (admitted.ok) expect(admitted.keyId).toBe(key.keyId);
    const replay = auth.admitE2ee({ e2ee: state.envelopeText, callerSig: sig });
    expect(replay.ok).toBe(false);
    if (!replay.ok && replay.admission.action === "refuse") expect(replay.admission.response.error.data?.reason).toBe("replay");
    const unsigned = auth.admitE2ee({ e2ee: state.envelopeText });
    expect(unsigned.ok).toBe(false);
    const otherKey = loadOrCreateCallerKey(join(dir, "other.pem"));
    const state2 = sealE2eeRequest({ deviceId: "dev-1", deviceX25519: auth.e2eeIdentity()!.x25519, clientKeyId: otherKey.keyId, requestText });
    const bad = auth.admitE2ee({ e2ee: state2.envelopeText, callerSig: signCall(otherKey, "device:dev-1", state2.envelopeText) });
    expect(bad.ok).toBe(false);
  });

  test("CallerAuth.admitE2ee in off mode still binds a signed caller's reply", () => {
    const dir = scratch();
    const key = loadOrCreateCallerKey(join(dir, "caller.pem"));
    const auth = new CallerAuth({ mode: "off", deviceId: "dev-1", callersFile: join(dir, "callers.json"), stateDir: join(dir, "state") });
    const requestText = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    const state = sealE2eeRequest({ deviceId: "dev-1", deviceX25519: auth.e2eeIdentity()!.x25519, clientKeyId: key.keyId, requestText });
    const sig = signCall(key, "device:dev-1", state.envelopeText);
    const admitted = auth.admitE2ee({ e2ee: state.envelopeText, callerSig: sig });
    expect(admitted.ok).toBe(true);
    if (!admitted.ok) return;
    expect(admitted.reply?.nonce).toBe(parseCallSig(sig)?.nonce);
    expect(admitted.reply?.raw).toBe(state.envelopeText);
  });

  test("CallerAuth.admitE2ee carries the caller's tool restriction to the opened request", () => {
    const dir = scratch();
    const callers = join(dir, "callers.json");
    const key = loadOrCreateCallerKey(join(dir, "caller.pem"));
    addCaller(callers, { pub: key.publicKey, tools: ["read"] });
    const auth = new CallerAuth({ mode: "enforce", deviceId: "dev-1", callersFile: callers, stateDir: join(dir, "state") });
    const requestText = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "bash", arguments: {} } });
    const state = sealE2eeRequest({ deviceId: "dev-1", deviceX25519: auth.e2eeIdentity()!.x25519, clientKeyId: key.keyId, requestText });
    const admitted = auth.admitE2ee({ e2ee: state.envelopeText, callerSig: signCall(key, "device:dev-1", state.envelopeText) });
    expect(admitted.ok).toBe(true);
    if (!admitted.ok) return;
    expect(admitted.tools).toEqual(["read"]);
    expect(auth.e2eeRequestAllowed(admitted.tools, JSON.parse(requestText))).toBe(false);
    expect(auth.e2eeRequestAllowed(admitted.tools, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "read" } })).toBe(true);
    expect(auth.e2eeRequestAllowed(undefined, JSON.parse(requestText))).toBe(true);
  });

  test("GatewayClient E2EE works for a fleet member (primary) through the fleet route", async () => {
    const dir = scratch();
    const oldPins = process.env.PRIME_DEVICE_KEYS;
    process.env.PRIME_DEVICE_KEYS = join(dir, "pins.json");
    const callers = join(dir, "callers.json");
    const callerKey = loadOrCreateCallerKey(join(dir, "caller.pem"));
    addCaller(callers, { pub: callerKey.publicKey, label: "fleet-tester" });
    const device = new CallerAuth({ deviceId: "member-1", callersFile: callers, stateDir: join(dir, "member-state") });
    const identity = device.e2eeIdentity()!;
    let sawCipher = false;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "GET" && url.pathname === "/device/member-1/identity") return Response.json({ identity });
        if (req.method === "POST" && url.pathname === "/device/caller-1" && url.searchParams.get("fleet") === "acme") {
          const ct = (req.headers.get("content-type") ?? "").toLowerCase();
          const text = await req.text();
          if (!ct.startsWith("application/vnd.prime.e2ee")) {
            // Plain signed probe asking which member is primary.
            return Response.json({ jsonrpc: "2.0", id: 0, error: { code: -32001, message: "no such tool", data: { reason: "fleet-member", member: "member-1" } } });
          }
          sawCipher = true;
          const sig = req.headers.get(CALL_SIG_HEADER) ?? "";
          const parsed = parseCallSig(sig)!;
          expect(verifyCallSignature(parsed, callerKey.publicKey, "fleet:acme@member-1", text)).toBe(true);
          const opened = openE2eeRequest(text, device.e2eeSecret()!, "member-1");
          const inner = JSON.parse(opened.requestText) as { id: number; method: string };
          const sealed = sealE2eeResponse(text, opened.epk, JSON.stringify({ jsonrpc: "2.0", id: inner.id, result: { tools: [{ name: "echo:" + inner.method }] } }));
          const replySig = device.replySig({ nonce: parsed.nonce, raw: text }, sealed.envelopeText)!;
          expect(verifyReplySig(replySig, parsed.nonce, text, sealed.envelopeText)?.toString("base64url")).toBe(identity.ed25519);
          return new Response(sealed.envelopeText, { status: 200, headers: { "content-type": "application/json", "x-prime-reply-sig": replySig } });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const client = new GatewayClient(
        { deviceId: "caller-1", fleet: "acme", gateway: `http://127.0.0.1:${server.port}`, timeoutMs: 10_000 },
        { signer: new CallSigner({ path: join(dir, "caller.pem"), warn: () => {} }), notice: () => {}, authority: { pinned: () => true } as any, e2ee: {} },
      );
      const result = await client.rpc("tools/list", {});
      expect(result).toEqual({ tools: [{ name: "echo:tools/list" }] });
      expect(sawCipher).toBe(true);
    } finally {
      server.stop(true);
      if (oldPins === undefined) delete process.env.PRIME_DEVICE_KEYS;
      else process.env.PRIME_DEVICE_KEYS = oldPins;
    }
  });

  test("GatewayClient seals requests, verifies the device reply signature and opens the reply", async () => {
    const dir = scratch();
    const oldPins = process.env.PRIME_DEVICE_KEYS;
    process.env.PRIME_DEVICE_KEYS = join(dir, "pins.json");
    const callers = join(dir, "callers.json");
    const callerKey = loadOrCreateCallerKey(join(dir, "caller.pem"));
    addCaller(callers, { pub: callerKey.publicKey, label: "tester" });
    const device = new CallerAuth({ deviceId: "dev-1", callersFile: callers, stateDir: join(dir, "device-state") });
    const identity = device.e2eeIdentity()!;
    const seenBodies: string[] = [];
    let sawContentType = "";
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const url = new URL(req.url);
        if (req.method === "GET" && url.pathname === "/device/dev-1/identity") return Response.json({ identity });
        if (req.method === "POST" && url.pathname === "/device/dev-1") {
          sawContentType = req.headers.get("content-type") ?? "";
          const e2ee = await req.text();
          seenBodies.push(e2ee);
          const admitted = device.admitE2ee({ e2ee, callerSig: req.headers.get(CALL_SIG_HEADER) ?? undefined });
          if (!admitted.ok) {
            if (admitted.admission.action === "refuse") {
              const text = JSON.stringify(admitted.admission.response);
              const sig = admitted.admission.reply ? device.replySig(admitted.admission.reply, text) : undefined;
              return new Response(text, { status: 200, headers: { "content-type": "application/json", ...(sig ? { "x-prime-reply-sig": sig } : {}) } });
            }
            return Response.json({ error: "refused" }, { status: 401 });
          }
          const opened = openE2eeRequest(admitted.raw, device.e2eeSecret()!, "dev-1");
          const inner = JSON.parse(opened.requestText) as { id: number; method: string };
          const responseText = JSON.stringify({ jsonrpc: "2.0", id: inner.id, result: { tools: [{ name: "echo:" + inner.method }] } });
          const sealed = sealE2eeResponse(admitted.raw, opened.epk, responseText);
          const replySig = device.replySig(admitted.reply!, sealed.envelopeText)!;
          return new Response(sealed.envelopeText, { status: 200, headers: { "content-type": "application/json", "x-prime-reply-sig": replySig } });
        }
        return new Response("not found", { status: 404 });
      },
    });
    try {
      const client = new GatewayClient(
        { deviceId: "dev-1", gateway: `http://127.0.0.1:${server.port}`, timeoutMs: 10_000 },
        { signer: new CallSigner({ path: join(dir, "caller.pem"), warn: () => {} }), e2ee: {} },
      );
      const result = await client.rpc("tools/list", {});
      expect(result).toEqual({ tools: [{ name: "echo:tools/list" }] });
      expect(sawContentType).toContain("application/vnd.prime.e2ee");
      expect(seenBodies.length).toBe(1);
      expect(seenBodies[0]!.includes("tools/list")).toBe(false);
      // Second call gets a fresh nonce and works too.
      const second = await client.rpc("tools/list", {});
      expect(second).toEqual({ tools: [{ name: "echo:tools/list" }] });
      expect(seenBodies.length).toBe(2);
      expect(seenBodies[0]).not.toBe(seenBodies[1]);
    } finally {
      server.stop(true);
      if (oldPins === undefined) delete process.env.PRIME_DEVICE_KEYS;
      else process.env.PRIME_DEVICE_KEYS = oldPins;
    }
  });
});
