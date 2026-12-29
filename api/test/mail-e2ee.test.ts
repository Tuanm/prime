// Client-held mailbox encryption: registration, sealed storage, view responses, and legacy plaintext mail.
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";

mock.module("cloudflare:workers", () => ({
  DurableObject: class {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));
const { MailboxDO } = await import("../src/mail-do");
const { sealMailEnvelope, parseMailEnvelope, parseMailPublicKey } = await import("../src/mail-e2ee");
const { viewMessage } = await import("../src/mail-view");
const { mailLimits } = await import("../src/config");
const { openBase } = await import("../../cli/src/push/hpke");
const { fakeBucket, fakeCtx, installStreamPolyfill, removeStreamPolyfill, rfc822, streamOf } = await import("./mail-fakes");

beforeAll(installStreamPolyfill);
afterAll(removeStreamPolyfill);

const ALIAS = "ab3k7q2mzx";

function keypair() {
  const pair = generateKeyPairSync("x25519");
  const d = pair.publicKey.export({ format: "der", type: "spki" });
  const s = pair.privateKey.export({ format: "der", type: "pkcs8" });
  const pub = new Uint8Array(d.subarray(d.length - 32));
  const sec = new Uint8Array(s.subarray(s.length - 32));
  return { pub, sec, pubB64u: Buffer.from(pub).toString("base64url") };
}

function openEnvelope(text: string, sec: Uint8Array): Buffer {
  const e = parseMailEnvelope(text);
  if (!e) throw new Error("not an envelope");
  const info = Buffer.from("prime-mail-e2ee-v1\n" + e.keyId, "utf8");
  return openBase(Buffer.from(e.epk, "base64url"), sec, info, info, Buffer.from(e.ct, "base64url"));
}

async function box(vars: Record<string, string> = {}, bucket = fakeBucket()) {
  const fake = fakeCtx();
  const env = { MAIL_BUCKET: bucket, REGISTRY: { idFromName: () => "g", get: () => ({ fetch: async () => new Response("{}") }) }, ...vars };
  const dobj = new MailboxDO(fake.ctx as never, env as never);
  const call = async (method: string, path: string, body?: unknown, alias = ALIAS) => {
    const res = await dobj.fetch(
      new Request("https://mailbox" + path, {
        method,
        headers: { "x-mail-alias": alias, ...(body === undefined ? {} : { "content-type": "application/json" }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      }),
    );
    const text = await res.text();
    return { status: res.status, json: text ? (JSON.parse(text) as Record<string, any>) : {} };
  };
  const ingest = async (bytes: Uint8Array) => {
    const q = new URLSearchParams({ size: String(bytes.byteLength), from: "sender@example.com", rcpt: `${ALIAS}@mail.example.com`, tag: "" });
    const res = await dobj.fetch(
      new Request("https://mailbox/ingest?" + q, { method: "POST", headers: { "x-mail-alias": ALIAS }, body: streamOf(bytes, 11), duplex: "half" } as RequestInit),
    );
    return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, any> };
  };
  return { dobj, call, ingest, bucket };
}

const message = (subject: string, body: string) =>
  rfc822(
    {
      "Authentication-Results": "mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass",
      From: "Sender <sender@example.com>",
      Subject: subject,
      "Message-ID": `<${subject.replace(/\W/g, "")}@example.com>`,
      Date: "Tue, 1 Dec 2026 10:00:00 +0000",
    },
    body,
  );

describe("mail E2EE", () => {
  test("HPKE envelope opens with the recipient's X25519 secret and not another key", async () => {
    const a = keypair();
    const b = keypair();
    expect(parseMailPublicKey(a.pubB64u)?.keyId).toBe(a.pubB64u);
    const raw = message("secret code", "424242");
    const envelope = await sealMailEnvelope(raw, a.pubB64u, a.pub);
    expect(envelope.includes("424242")).toBe(false);
    expect(openEnvelope(envelope, a.sec)).toEqual(Buffer.from(raw));
    expect(() => openEnvelope(envelope, b.sec)).toThrow();
  });

  test("registers a key, seals newly received messages, keeps metadata listable and opens the stored bytes with the key", async () => {
    const k = keypair();
    const b = await box();
    const set = await b.call("POST", "/e2ee", { public_key: k.pubB64u });
    expect(set.status).toBe(200);
    expect(set.json.key_id).toBe(k.pubB64u);
    expect((await b.call("GET", "/info")).json.e2ee).toEqual({ enabled: true, key_id: k.pubB64u });

    const raw = message("Your code is 123456", "Code: 123456");
    const inRes = await b.ingest(raw);
    expect(inRes.status).toBe(200);
    const stored = [...b.bucket.objects.values()][0]!;
    const storedText = new TextDecoder().decode(stored);
    expect(storedText).not.toContain("123456");
    expect(storedText).not.toContain("Your code");
    expect(storedText).toContain('"kind":"mail-e2ee"');
    expect(openEnvelope(storedText, k.sec)).toEqual(Buffer.from(raw));

    const list = await b.call("GET", "/list");
    expect(list.json.messages[0].subject).toBe("Your code is 123456");
    expect(list.json.messages[0].e2ee).toBe(true);

    const boxCall = async (path: string, init?: RequestInit) => {
      const r = await b.dobj.fetch(new Request("https://mailbox" + path, { ...init, headers: { "x-mail-alias": ALIAS, ...(init?.headers as Record<string, string> | undefined) } }));
      return { status: r.status, body: await r.json().catch(() => ({})) as Record<string, unknown>, response: r };
    };
    const get = await b.call("GET", "/get?id=1");
    const encrypted = await boxCall("/get?id=1");
    const env = { MAIL_BUCKET: b.bucket } as never;
    const ctx = { env, alias: ALIAS, box: boxCall as never, limits: mailLimits(env as never) };
    const rawView = await viewMessage(ctx, 1, { kind: "raw" });
    expect(rawView.status).toBe(200);
    expect(rawView.headers.get("x-prime-e2ee")).toBe("1");
    const rawBody = await rawView.text();
    expect(openEnvelope(rawBody, k.sec)).toEqual(Buffer.from(raw));
    const textView = await viewMessage(ctx, 1, { kind: "text" });
    expect(textView.status).toBe(200);
    const textJson = (await textView.json()) as Record<string, unknown>;
    expect(textJson.e2ee).toBe(true);
    expect(textJson.text).toBe("");
    const htmlView = await viewMessage(ctx, 1, { kind: "html", images: false });
    expect(htmlView.status).toBe(409);
    expect(get.json.message.e2ee).toBe(true);
    expect(encrypted.status).toBe(200);
  });

  test("disabling the key returns new mail to the legacy plaintext path", async () => {
    const k = keypair();
    const b = await box();
    expect((await b.call("POST", "/e2ee", { public_key: k.pubB64u })).status).toBe(200);
    expect((await b.call("DELETE", "/e2ee")).status).toBe(200);
    expect((await b.call("GET", "/info")).json.e2ee).toBeUndefined();
    const raw = message("plain again", "hello");
    await b.ingest(raw);
    expect([...b.bucket.objects.values()][0]).toEqual(raw);
    expect((await b.call("GET", "/list")).json.messages[0].e2ee).toBeUndefined();
  });


  test("unusable or corrupt stored mail keys refuse new mail instead of falling back to plaintext", async () => {
    const k = keypair();
    const b = await box();
    expect((await b.call("POST", "/e2ee", { public_key: Buffer.alloc(32).toString("base64url") })).status).toBe(400);
    expect((await b.call("GET", "/info")).json.e2ee).toBeUndefined();
    expect((await b.call("POST", "/e2ee", { public_key: k.pubB64u })).status).toBe(200);

    // A stored value that no longer parses must not silently downgrade new messages to plaintext.
    const fake = fakeCtx();
    const bucket = fakeBucket();
    const env = { MAIL_BUCKET: bucket, REGISTRY: { idFromName: () => "g", get: () => ({ fetch: async () => new Response("{}") }) } };
    const dobj = new MailboxDO(fake.ctx as never, env as never);
    fake.state.db.exec("INSERT INTO meta (k, v) VALUES ('e2ee_pub', 'not-a-key') ON CONFLICT(k) DO UPDATE SET v = excluded.v");
    const raw = message("secret", "body");
    const q = new URLSearchParams({ size: String(raw.byteLength), from: "sender@example.com", rcpt: `${ALIAS}@mail.example.com`, tag: "" });
    const refused = await dobj.fetch(
      new Request("https://mailbox/ingest?" + q, { method: "POST", headers: { "x-mail-alias": ALIAS }, body: streamOf(raw, 11), duplex: "half" } as RequestInit),
    );
    expect(refused.status).toBe(503);
    expect(bucket.objects.size).toBe(0);
  });

  test("an existing mailbox database migrates to the e2ee column without losing its mail table", async () => {
    const fake = fakeCtx();
    fake.state.db.exec(`CREATE TABLE msg (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      dir TEXT NOT NULL CHECK (dir IN ('in','out')),
      received_at INTEGER NOT NULL,
      r2_key TEXT,
      size INTEGER NOT NULL,
      tag TEXT NOT NULL DEFAULT '',
      env_from TEXT NOT NULL,
      hdr_from TEXT NOT NULL DEFAULT '',
      from_addr TEXT NOT NULL DEFAULT '',
      rcpt TEXT NOT NULL,
      subject TEXT NOT NULL DEFAULT '',
      date_hdr TEXT NOT NULL DEFAULT '',
      message_id TEXT NOT NULL DEFAULT '',
      in_reply_to TEXT NOT NULL DEFAULT '',
      auth TEXT NOT NULL DEFAULT '',
      seen INTEGER NOT NULL DEFAULT 0
    )`);
    const bucket = fakeBucket();
    const env = { MAIL_BUCKET: bucket, REGISTRY: { idFromName: () => "g", get: () => ({ fetch: async () => new Response("{}") }) } };
    const dobj = new MailboxDO(fake.ctx as never, env as never);
    const call = async (method: string, path: string, body?: unknown) => {
      const r = await dobj.fetch(new Request("https://mailbox" + path, { method, headers: { "x-mail-alias": ALIAS, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) }));
      return { status: r.status, json: (await r.json().catch(() => ({}))) as Record<string, any> };
    };
    expect((await call("GET", "/list")).status).toBe(200);
    const k = keypair();
    expect((await call("POST", "/e2ee", { public_key: k.pubB64u })).status).toBe(200);
    const raw = message("After migration", "migrated body");
    const q = new URLSearchParams({ size: String(raw.byteLength), from: "sender@example.com", rcpt: `${ALIAS}@mail.example.com`, tag: "" });
    const res = await dobj.fetch(new Request("https://mailbox/ingest?" + q, { method: "POST", headers: { "x-mail-alias": ALIAS }, body: streamOf(raw, 7), duplex: "half" } as RequestInit));
    expect(res.status).toBe(200);
    expect((await call("GET", "/list")).json.messages[0].e2ee).toBe(true);
  });

  test("a malformed or missing public key is refused", async () => {
    const b = await box();
    expect((await b.call("POST", "/e2ee", { public_key: "bad" })).status).toBe(400);
    expect((await b.call("POST", "/e2ee", {})).status).toBe(400);
  });
});
