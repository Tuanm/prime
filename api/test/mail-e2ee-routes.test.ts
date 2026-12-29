// /api/mail/e2ee and the worker's read path for a mailbox whose stored content is sealed to the device's key.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { DOMAIN, makeWorld, installWorld, restoreWorld } from "./mail-world";
import { rfc822 } from "./mail-fakes";

beforeAll(installWorld);
afterAll(restoreWorld);

function keypair() {
  const pair = generateKeyPairSync("x25519");
  const d = pair.publicKey.export({ format: "der", type: "spki" });
  const s = pair.privateKey.export({ format: "der", type: "pkcs8" });
  return {
    pub: new Uint8Array(d.subarray(d.length - 32)),
    sec: new Uint8Array(s.subarray(s.length - 32)),
    pubB64u: Buffer.from(d.subarray(d.length - 32)).toString("base64url"),
  };
}

const mail = (subject: string, body = "hello") =>
  rfc822({ "Authentication-Results": "mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass", From: "Sender <sender@example.org>", Subject: subject, "Message-ID": `<${subject.replace(/\W/g, "")}@example.org>` }, body);

describe("mail E2EE routes", () => {
  test("needs the device credential and rejects malformed keys", async () => {
    const w = await makeWorld();
    const a = await w.register("acme-a");
    expect((await w.api("GET", "/api/mail/e2ee")).status).toBe(401);
    expect((await w.api("POST", "/api/mail/e2ee", { body: { public_key: "x" } })).status).toBe(401);
    expect((await w.api("POST", "/api/mail/e2ee", { as: a, body: { public_key: "short" } })).status).toBe(400);
    expect((await w.api("POST", "/api/mail/e2ee", { as: a, body: { public_key: Buffer.alloc(32).toString("base64url") } })).status).toBe(400);
    expect((await w.api("POST", "/api/mail/e2ee", { as: a, body: {} })).status).toBe(400);
    expect((await w.api("POST", "/api/mail/e2ee", { as: a, rawBody: "null", contentType: "application/json" })).status).toBe(400);
    expect((await w.api("POST", "/api/mail/e2ee", { as: a, rawBody: "[]", contentType: "application/json" })).status).toBe(400);
    expect((await w.api("POST", "/api/mail/e2ee", { as: a, rawBody: "{" + " ".repeat(5000) + "}", contentType: "application/json" })).status).toBe(413);
    expect((await w.api("POST", "/api/mail/e2ee", { as: a, rawBody: "{}", contentType: "text/plain" })).status).toBe(415);
    expect((await w.api("PUT", "/api/mail/e2ee", { as: a })).status).toBe(405);
  });

  test("registers, encrypts incoming mail, returns opaque raw, and reports status; deleting clears it", async () => {
    const w = await makeWorld();
    const a = await w.register("acme-a");
    const address = (await w.api("GET", "/api/mail", { as: a })).json.address as string;
    const k = keypair();
    const off = await w.api("GET", "/api/mail/e2ee", { as: a });
    expect(off.json).toEqual({ enabled: false, key_id: null });

    const set = await w.api("POST", "/api/mail/e2ee", { as: a, body: { public_key: k.pubB64u } });
    expect(set.status).toBe(200);
    expect(set.json).toEqual({ ok: true, enabled: true, key_id: k.pubB64u });
    expect((await w.api("GET", "/api/mail/e2ee", { as: a })).json).toEqual({ enabled: true, key_id: k.pubB64u });
    expect((await w.api("GET", "/api/mail", { as: a })).json.e2ee).toEqual({ enabled: true, key_id: k.pubB64u });

    const raw = mail("Your code is 555111", "Code: 555111");
    const delivered = await w.deliver(address, raw);
    expect(delivered).toEqual({ rejects: [], thrown: null });
    const stored = [...w.bucket.objects.values()][0]!;
    const storedText = new TextDecoder().decode(stored);
    expect(storedText).not.toContain("555111");
    expect(storedText).toContain('"kind":"mail-e2ee"');

    const list = await w.api("GET", "/api/mail/messages", { as: a });
    expect(list.json.messages[0]).toMatchObject({ subject: "Your code is 555111", e2ee: true });
    const view = await w.api("GET", "/api/mail/messages/1?format=text", { as: a });
    expect(view.status).toBe(200);
    expect(view.json).toMatchObject({ e2ee: true, text: "", attachments: [], truncated: false });
    const html = await w.api("GET", "/api/mail/messages/1/html", { as: a });
    expect(html.status).toBe(409);
    expect(html.json.error).toBe("e2ee-message");
    const rawView = await w.api("GET", "/api/mail/messages/1/raw", { as: a });
    expect(rawView.status).toBe(200);
    expect(rawView.headers.get("x-prime-e2ee")).toBe("1");
    expect(rawView.headers.get("content-type")).toBe("application/vnd.prime.e2ee+json");
    expect(rawView.text).not.toContain("555111");
    expect(rawView.text).toContain('"kind":"mail-e2ee"');

    const cleared = await w.api("DELETE", "/api/mail/e2ee", { as: a });
    expect(cleared.status).toBe(200);
    expect((await w.api("GET", "/api/mail", { as: a })).json.e2ee).toBeUndefined();
    const plain = mail("After off", "plain body");
    await w.deliver(address, plain);
    const plainRaw = await w.api("GET", "/api/mail/messages/2/raw", { as: a });
    expect(plainRaw.headers.get("x-prime-e2ee")).toBeNull();
    expect(plainRaw.text).toContain("plain body");
  });
});
