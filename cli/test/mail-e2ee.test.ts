// Client-held mail E2EE: CLI keyring/register flow and reading encrypted mail from a mock gateway.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { emptyConfig, saveConfig } from "../src/config";
import { ensureMailKeyring, loadMailKeyring, MailE2eeError, openMailEnvelope, rotateMailKeyring } from "../src/mail-e2ee";
import { sealBase } from "../src/push/hpke";

const SCRATCH = mkdtempSync(join(tmpdir(), "prime-mail-e2ee-test-"));
const ENTRY = join(import.meta.dir, "..", "src", "index.ts");
const ALIAS = "ab3k7q2mzx";
const DOMAIN = "mail.example.com";

afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

function envelopeFor(publicKey: string, raw: Uint8Array): string {
  const info = Buffer.from("prime-mail-e2ee-v1\n" + publicKey, "utf8");
  const { enc, ct } = sealBase(Buffer.from(publicKey, "base64url"), info, info, raw);
  return JSON.stringify({ v: 1, kind: "mail-e2ee", keyId: publicKey, epk: enc.toString("base64url"), ct: ct.toString("base64url") });
}

interface Stored {
  id: number;
  raw: Uint8Array;
  e2ee: boolean;
  envelope?: string;
  subject: string;
  body: string;
}

const gw = (() => {
  let registered: string | null = null;
  const messages: Stored[] = [];
  const requests: string[] = [];
  const meta = (m: Stored) => ({
    id: m.id,
    dir: "in",
    received_at: Date.now() - 60_000,
    size: m.raw.byteLength,
    tag: "",
    from: "Sender <sender@example.org>",
    from_addr: "sender@example.org",
    env_from: "sender@example.org",
    to: ALIAS + "@" + DOMAIN,
    subject: m.subject,
    date: "Tue, 1 Dec 2026 10:00:00 +0000",
    message_id: `<${m.id}@example.org>`,
    auth: "spf=pass dkim=pass dmarc=pass",
    seen: false,
    ...(m.e2ee ? { e2ee: true } : {}),
  });
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      requests.push(req.method + " " + url.pathname);
      const json = (body: unknown, status = 200) => Response.json(body, { status });
      if (url.pathname === "/api/mail/e2ee") {
        if (req.method === "GET") return json({ enabled: Boolean(registered), key_id: registered });
        if (req.method === "POST") {
          const body = (await req.json().catch(() => ({}))) as { public_key?: unknown };
          if (typeof body.public_key !== "string" || Buffer.from(body.public_key, "base64url").length !== 32) return json({ error: "invalid public_key" }, 400);
          registered = body.public_key;
          return json({ ok: true, enabled: true, key_id: registered });
        }
        if (req.method === "DELETE") {
          registered = null;
          return json({ ok: true, enabled: false });
        }
      }
      if (url.pathname === "/api/mail" && req.method === "GET") {
        return json({
          address: ALIAS + "@" + DOMAIN,
          alias: ALIAS,
          domain: DOMAIN,
          usage: { count: messages.length, bytes: messages.reduce((a, m) => a + m.raw.length, 0) },
          limits: { retention_days: 7, send_max_recipients: 5 },
          send: { enabled: true, left_hour: 9, left_day: 29 },
          ...(registered ? { e2ee: { enabled: true, key_id: registered } } : {}),
        });
      }
      if (url.pathname === "/api/mail/messages" && req.method === "GET") return json({ messages: messages.filter((m) => !url.searchParams.get("after") || m.id > Number(url.searchParams.get("after"))).map(meta), next_before: null, max_id: messages.reduce((a, m) => Math.max(a, m.id), 0) });
      const one = /^\/api\/mail\/messages\/(\d+)(\/raw)?$/.exec(url.pathname);
      if (one) {
        const m = messages.find((x) => x.id === Number(one[1]));
        if (!m) return json({ error: "not-found" }, 404);
        if (one[2]) {
          if (m.e2ee) {
            return new Response(m.envelope!, { headers: { "content-type": "application/vnd.prime.e2ee+json", "x-prime-e2ee": "1" } });
          }
          return new Response(m.raw, { headers: { "content-type": "message/rfc822" } });
        }
        if (m.e2ee) return json({ ...meta(m), e2ee: true, text: "", attachments: [], truncated: false });
        return json({ ...meta(m), seen: true, text: m.body, attachments: [], truncated: false });
      }
      return json({ error: "not-found" }, 404);
    },
  });
  return {
    server,
    requests,
    get registered() {
      return registered;
    },
    deliver(subject: string, body: string): Stored {
      const raw = new TextEncoder().encode(`From: Sender <sender@example.org>\r\nTo: ${ALIAS}@${DOMAIN}\r\nSubject: ${subject}\r\nMessage-ID: <m${messages.length + 1}@example.org>\r\nDate: Tue, 1 Dec 2026 10:00:00 +0000\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}\r\n`);
      const m: Stored = { id: messages.length + 1, raw, e2ee: Boolean(registered), ...(registered ? { envelope: envelopeFor(registered, raw) } : {}), subject, body };
      messages.push(m);
      return m;
    },
  };
})();

afterAll(() => gw.server.stop(true));

function writeConfig(): string {
  const path = join(SCRATCH, "config.yaml");
  const cfg = emptyConfig();
  cfg.devices = { "acme-box": { token: "tok-1", gateway: "http://127.0.0.1:" + gw.server.port } };
  cfg.codeMcp = { id: "acme-box" };
  saveConfig(path, cfg);
  return path;
}

async function prime(args: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string; err: string }> {
  const proc = Bun.spawn([process.execPath, ENTRY, ...args], {
    cwd: SCRATCH,
    env: { PATH: process.env.PATH ?? "", HOME: SCRATCH, PRIME_CONFIG: writeConfig(), NO_COLOR: "1", PRIME_GATEWAY_URL: "", PRIME_DEVICE_TOKEN: "", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const timer = setTimeout(() => proc.kill(), 30_000);
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  const code = await proc.exited;
  clearTimeout(timer);
  return { code, out, err };
}

describe("mail E2EE keyring", () => {
  test("keys are created, rotated with old keys kept, and envelopes open only with the matching key", () => {
    const path = join(SCRATCH, "unit-keys.json");
    const a = ensureMailKeyring(path);
    expect(Object.keys(a.keys).length).toBe(1);
    const oldId = a.current;
    const b = rotateMailKeyring(path);
    expect(b.keyring.current).not.toBe(oldId);
    expect(Object.keys(b.keyring.keys).length).toBe(2);
    expect(loadMailKeyring(path).keys[oldId]).toBe(a.keys[oldId]!);
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
    const raw = new TextEncoder().encode("Subject: hi\r\n\r\nbody");
    const envOld = envelopeFor(oldId, raw);
    expect(openMailEnvelope(envOld, loadMailKeyring(path)).bytes.equals(Buffer.from(raw))).toBe(true);
    expect(() => openMailEnvelope(envelopeFor(a.current, raw), { v: 1, current: "x", keys: { x: Buffer.alloc(32, 1).toString("base64url") } })).toThrow();
    // A hostile key id (for example "__proto__") is a malformed envelope, never a lookup on the keyring's prototype.
    const hostile = JSON.stringify({
      v: 1,
      kind: "mail-e2ee",
      keyId: "__proto__",
      epk: Buffer.alloc(32, 2).toString("base64url"),
      ct: Buffer.alloc(16, 3).toString("base64url"),
    });
    expect(() => openMailEnvelope(hostile, loadMailKeyring(path))).toThrow(MailE2eeError);
    if (process.platform !== "win32") {
      chmodSync(path, 0o644);
      expect(() => loadMailKeyring(path)).toThrow(/readable by others/);
      chmodSync(path, 0o600);
    }
  });
});

describe("prime mails e2ee through a gateway", () => {
  test("enable, read encrypted text/json/raw/headers and list, rotate, disable, and fail closed without the key", async () => {
    const keysPath = join(SCRATCH, "mail-keys.json");
    const enable = await prime(["mails", "e2ee", "enable"]);
    expect(enable.code).toBe(0);
    expect(enable.out).toContain("mailbox encryption on");
    expect(existsSync(keysPath)).toBe(true);
    const firstKey = loadMailKeyring(keysPath).current;
    expect(gw.registered).toBe(firstKey);

    const first = gw.deliver("Your code", "Your code is 987654");
    expect(first.e2ee).toBe(true);
    expect(Buffer.from(gw.registered!, "base64url").length).toBe(32);
    // The mock gateway stores the raw message only in its own memory; what travels is a sealed envelope.
    const stored = loadMailKeyring(keysPath);
    expect(stored.keys[firstKey]).toBeTruthy();

    const view = await prime(["mails", "view", String(first.id), "--text"]);
    expect(view.code).toBe(0);
    expect(view.out).toContain("Your code is 987654");
    const viewJson = await prime(["mails", "view", String(first.id), "--json"]);
    expect(viewJson.code).toBe(0);
    expect(JSON.parse(viewJson.out).message.content.text.trim()).toBe("Your code is 987654");
    const raw = await prime(["mails", "view", String(first.id), "--raw"]);
    expect(raw.code).toBe(0);
    expect(raw.out).toContain("Subject: Your code");
    const headers = await prime(["mails", "view", String(first.id), "--headers"]);
    expect(headers.code).toBe(0);
    expect(headers.out).toContain("Subject: Your code");
    const list = await prime(["mails", "list", "--json"]);
    expect(list.code).toBe(0);
    expect(JSON.parse(list.out).messages[0]).toMatchObject({ id: 1, subject: "Your code", e2ee: true });

    // Rotate: the old message still opens with the old key in the keyring; new mail seals to the new key.
    const rotate = await prime(["mails", "e2ee", "rotate"]);
    expect(rotate.code).toBe(0);
    const secondKey = loadMailKeyring(keysPath).current;
    expect(secondKey).not.toBe(firstKey);
    expect(gw.registered).toBe(secondKey);
    const second = gw.deliver("Second", "second body 246810");
    expect(second.e2ee).toBe(true);
    expect((await prime(["mails", "view", "1", "--text"])).out).toContain("987654");
    expect((await prime(["mails", "view", "2", "--text"])).out).toContain("246810");

    // Disable: new mail is legacy plaintext and readable; old encrypted mail still needs and finds the key.
    const disable = await prime(["mails", "e2ee", "disable"]);
    expect(disable.code).toBe(0);
    expect(gw.registered).toBeNull();
    const third = gw.deliver("Plain", "plain body after disable");
    expect(third.e2ee).toBe(false);
    expect((await prime(["mails", "view", "3", "--text"])).out).toContain("plain body after disable");
    expect((await prime(["mails", "view", "1", "--text"])).out).toContain("987654");
    const status = await prime(["mails", "e2ee", "status", "--json"]);
    expect(status.code).toBe(0);
    expect(JSON.parse(status.out)).toMatchObject({ enabled: false, local_key_id: secondKey });

    // Without the keyring, an encrypted message fails closed instead of showing ciphertext.
    const missing = await prime(["mails", "view", "1", "--text"], { PRIME_MAIL_KEYS: join(SCRATCH, "missing-keys.json") });
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("not in this keyring");
  });
});
