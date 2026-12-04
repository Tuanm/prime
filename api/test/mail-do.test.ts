// MailboxDO: ingest (streamed, quota'd, rate-limited), listing without R2, viewing, deleting, retention, purge, send allowances.
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";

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
const { MailboxDO, captureHead, likeEscape, HEAD_BYTES } = await import("../src/mail-do");
const { fakeBucket, fakeCtx, installStreamPolyfill, removeStreamPolyfill, rfc822, streamOf } = await import("./mail-fakes");

beforeAll(installStreamPolyfill);
afterAll(removeStreamPolyfill);

const ALIAS = "ab3k7q2mzx";
const OTHER = "zzzzzzzzzz";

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
  const ingest = async (bytes: Uint8Array, opts: { from?: string; rcpt?: string; tag?: string; size?: number; chunk?: number } = {}) => {
    const q = new URLSearchParams({
      size: String(opts.size ?? bytes.byteLength),
      from: opts.from ?? "sender@example.com",
      rcpt: opts.rcpt ?? `${ALIAS}@mail.example.com`,
      tag: opts.tag ?? "",
    });
    const res = await dobj.fetch(
      new Request("https://mailbox/ingest?" + q, { method: "POST", headers: { "x-mail-alias": ALIAS }, body: bytes.byteLength ? streamOf(bytes, opts.chunk) : undefined, duplex: "half" } as RequestInit),
    );
    return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, any> };
  };
  return { dobj, call, ingest, bucket, fake, env };
}

const msg = (subject: string, from = "Sender <sender@example.com>", extra: Record<string, string> = {}, body = "hello") =>
  rfc822(
    {
      "Authentication-Results": "mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass",
      From: from,
      Subject: subject,
      "Message-ID": `<${subject.replace(/\W/g, "")}@example.com>`,
      Date: "Tue, 1 Dec 2026 10:00:00 +0000",
      ...extra,
    },
    body,
  );

describe("ingest", () => {
  test("streams the message into R2 and records its headers", async () => {
    const b = await box();
    const bytes = msg("Your code is 123456", "GitHub <noreply@github.example>", {}, "Code: 123456");
    const res = await b.ingest(bytes, { tag: "GitHub", from: "Bounce@Example.com", chunk: 5 });
    expect(res.status).toBe(200);
    expect(res.json.id).toBe(1);

    expect(b.bucket.objects.size).toBe(1);
    const [key, stored] = [...b.bucket.objects.entries()][0]!;
    expect(key.startsWith(ALIAS + "/")).toBe(true);
    expect(stored).toEqual(bytes);

    const list = await b.call("GET", "/list");
    expect(list.json.messages).toEqual([
      {
        id: 1,
        dir: "in",
        received_at: expect.any(Number),
        size: bytes.byteLength,
        tag: "github",
        from: "GitHub <noreply@github.example>",
        from_addr: "noreply@github.example",
        env_from: "bounce@example.com",
        to: `${ALIAS}@mail.example.com`,
        subject: "Your code is 123456",
        date: "Tue, 1 Dec 2026 10:00:00 +0000",
        message_id: "<YourcodeIs123456@example.com>".replace("Is", "is"),
        auth: "spf=pass dkim=pass dmarc=pass",
        seen: false,
      },
    ]);
  });

  test("a message of 3 MiB goes through without being held: it is read in chunks", async () => {
    const b = await box();
    const big = new Uint8Array(3 * 1024 * 1024).fill(97);
    const head = msg("Big");
    const bytes = new Uint8Array(head.byteLength + big.byteLength);
    bytes.set(head);
    bytes.set(big, head.byteLength);
    const res = await b.ingest(bytes, { chunk: 64 * 1024 });
    expect(res.status).toBe(200);
    expect([...b.bucket.objects.values()][0]!.byteLength).toBe(bytes.byteLength);
    expect((await b.call("GET", "/list")).json.messages[0].subject).toBe("Big");
  });

  test("only the header block is read for the list, and nothing is read back from R2", async () => {
    const b = await box();
    await b.ingest(msg("A", "a@example.com", {}, "x".repeat(HEAD_BYTES * 2)));
    expect((await b.call("GET", "/list")).status).toBe(200);
    expect((await b.call("GET", "/info")).status).toBe(200);
    expect(b.bucket.gets).toEqual([]);
    expect(b.bucket.lists).toBe(0);
  });

  test("a body that is not the declared length is refused and leaves nothing", async () => {
    const b = await box();
    const bytes = msg("short");
    const orig = console.error;
    console.error = () => {};
    let res;
    try {
      res = await b.ingest(bytes, { size: bytes.byteLength + 10 });
    } finally {
      console.error = orig;
    }
    expect(res.status).toBe(502);
    expect((await b.call("GET", "/list")).json.messages).toEqual([]);
    expect(b.bucket.objects.size).toBe(0);
    expect((await b.call("GET", "/info")).json.count).toBe(0);
    // and the box still takes the next message: the reservation was given back
    expect((await b.ingest(bytes)).status).toBe(200);
  });

  test("a message whose bytes are not the declared number is named as such in the log, with no address, and gives its slot in the hour back", async () => {
    const b = await box({ MAIL_IN_PER_HOUR: "2" });
    const logged: string[] = [];
    const orig = console.error;
    console.error = (...args: unknown[]) => void logged.push(args.join(" "));
    try {
      const bytes = msg("short", "a@example.com");
      for (const declared of [bytes.byteLength + 10, bytes.byteLength - 10, bytes.byteLength + 1]) {
        const res = await b.ingest(bytes, { size: declared });
        expect(res.status).toBe(502);
        expect(res.json.error).toBe("length-mismatch");
      }
    } finally {
      console.error = orig;
    }
    expect(logged).toHaveLength(3);
    expect(logged[0]).toContain("mail ingest length mismatch");
    expect(logged[0]).toContain('"declared"');
    expect(logged.join("")).not.toMatch(/@|sender|short/);
    // three refusals did not use up the two slots of the hour
    expect((await b.ingest(msg("a"))).status).toBe(200);
    expect((await b.ingest(msg("b"))).status).toBe(200);
    expect((await b.ingest(msg("c"))).status).toBe(429);
  });

  test("an R2 failure is not called a length mismatch, and gives its slot back", async () => {
    const b = await box({ MAIL_IN_PER_HOUR: "1" });
    const logged: string[] = [];
    const orig = console.error;
    console.error = (...args: unknown[]) => void logged.push(args.join(" "));
    try {
      b.bucket.failPut = true;
      const res = await b.ingest(msg("x"));
      expect(res.json.error).toBe("store-failed");
    } finally {
      console.error = orig;
    }
    expect(logged).toEqual([]);
    b.bucket.failPut = false;
    expect((await b.ingest(msg("y"))).status).toBe(200);
  });

  test("an R2 failure is a 502, leaves no row, and gives the reservation back", async () => {
    const b = await box({ MAIL_MAX_BOX_MESSAGES: "1" });
    b.bucket.failPut = true;
    expect((await b.ingest(msg("x"))).status).toBe(502);
    b.bucket.failPut = false;
    expect((await b.ingest(msg("y"))).status).toBe(200);
  });

  test("a message over the size limit is 413, before anything is stored", async () => {
    const b = await box({ MAIL_MAX_MESSAGE_BYTES: "200" });
    const res = await b.ingest(msg("x", "a@example.com", {}, "y".repeat(500)));
    expect(res.status).toBe(413);
    expect(b.bucket.puts).toEqual([]);
  });

  test("a full box (messages) is 507, and frees up when mail is removed", async () => {
    const b = await box({ MAIL_MAX_BOX_MESSAGES: "2" });
    expect((await b.ingest(msg("1"))).status).toBe(200);
    expect((await b.ingest(msg("2"))).status).toBe(200);
    const full = await b.ingest(msg("3"));
    expect(full.status).toBe(507);
    expect(full.json.error).toBe("mailbox-full");
    expect(b.bucket.objects.size).toBe(2);
    await b.call("POST", "/delete", { id: 1 });
    expect((await b.ingest(msg("4"))).status).toBe(200);
  });

  test("a full box (bytes)", async () => {
    const small = msg("1", "a@example.com", {}, "x".repeat(300));
    const b = await box({ MAIL_MAX_BOX_BYTES: String(small.byteLength * 2 + 10) });
    expect((await b.ingest(small)).status).toBe(200);
    expect((await b.ingest(small)).status).toBe(200);
    expect((await b.ingest(small)).status).toBe(507);
  });

  test("sent mail does not count against the inbound box", async () => {
    const b = await box({ MAIL_MAX_BOX_MESSAGES: "1" });
    await b.call("POST", "/record-out", { to: ["a@example.com"], subject: "s", message_id: "m", size: 10 });
    expect((await b.ingest(msg("1"))).status).toBe(200);
  });

  test("a flood is rate limited per hour", async () => {
    const b = await box({ MAIL_IN_PER_HOUR: "3" });
    for (let i = 0; i < 3; i++) expect((await b.ingest(msg("m" + i))).status).toBe(200);
    const limited = await b.ingest(msg("m3"));
    expect(limited.status).toBe(429);
    expect(limited.json.error).toBe("rate-limited");
    expect(b.bucket.objects.size).toBe(3);
  });

  test("two uploads at once cannot both take the last place", async () => {
    const b = await box({ MAIL_MAX_BOX_MESSAGES: "1" });
    const [x, y] = await Promise.all([b.ingest(msg("x"), { chunk: 3 }), b.ingest(msg("y"), { chunk: 3 })]);
    expect([x.status, y.status].sort()).toEqual([200, 507]);
    expect(b.bucket.objects.size).toBe(1);
  });

  test("hostile headers are stored as one clean line", async () => {
    const b = await box();
    await b.ingest(msg("=?UTF-8?Q?a=0D=0Ab=1B[31m?="));
    const subject = (await b.call("GET", "/list")).json.messages[0].subject as string;
    expect(subject).not.toMatch(/[\r\n\x1b]/);
  });

  test("a message with no headers at all is still stored", async () => {
    const b = await box();
    expect((await b.ingest(new TextEncoder().encode("just a line"))).status).toBe(200);
    expect((await b.call("GET", "/list")).json.messages[0].subject).toBe("");
  });

  test("an empty message", async () => {
    const b = await box();
    expect((await b.ingest(new Uint8Array(0))).status).toBe(200);
    expect((await b.call("GET", "/list")).json.messages[0].size).toBe(0);
  });

  test("the alarm is armed for the oldest message's expiry", async () => {
    const b = await box({ MAIL_RETENTION_DAYS: "1" });
    const before = Date.now();
    await b.ingest(msg("x"));
    expect(b.fake.state.alarm).toBeGreaterThanOrEqual(before + 86_400_000);
    expect(b.fake.state.alarm).toBeLessThan(Date.now() + 86_400_000 + 1000);
  });
});

describe("alias pinning", () => {
  test("a box answers only to the alias it was first used with", async () => {
    const b = await box();
    expect((await b.call("GET", "/info")).status).toBe(200);
    expect((await b.call("GET", "/info", undefined, OTHER)).status).toBe(409);
    expect((await b.call("GET", "/info", undefined, "not-an-alias")).status).toBe(400);
  });
  test("unknown paths are 404", async () => {
    const b = await box();
    expect((await b.call("GET", "/nope")).status).toBe(404);
  });
});

describe("list", () => {
  async function filled() {
    const b = await box();
    await b.ingest(msg("Your GitHub code", "GitHub <noreply@github.example>"), { tag: "gh" });
    await b.ingest(msg("Invoice 100%_paid", "Billing <billing@shop.example>"), { tag: "shop" });
    await b.ingest(msg("Hello", "Alice <alice@Mail.Example.org>"));
    await b.ingest(msg("Hello again", "alice@other.example"));
    return b;
  }
  const ids = (r: { json: Record<string, any> }) => (r.json.messages as { id: number }[]).map((m) => m.id);

  test("newest first, with the highest id", async () => {
    const b = await filled();
    const r = await b.call("GET", "/list");
    expect(ids(r)).toEqual([4, 3, 2, 1]);
    expect(r.json.max_id).toBe(4);
    expect(r.json.next_before).toBeNull();
  });
  test("an empty box", async () => {
    const b = await box();
    const r = await b.call("GET", "/list");
    expect(r.json).toEqual({ messages: [], next_before: null, max_id: 0 });
  });
  test("paging: a full page names where the next one starts", async () => {
    const b = await filled();
    const first = await b.call("GET", "/list?limit=2");
    expect(ids(first)).toEqual([4, 3]);
    expect(first.json.next_before).toBe(3);
    const second = await b.call("GET", "/list?limit=2&before=3");
    expect(ids(second)).toEqual([2, 1]);
    expect(second.json.next_before).toBe(1);
    expect(ids(await b.call("GET", "/list?limit=2&before=1"))).toEqual([]);
  });
  test("after: only newer ids", async () => {
    const b = await filled();
    expect(ids(await b.call("GET", "/list?after=2"))).toEqual([4, 3]);
    expect(ids(await b.call("GET", "/list?after=4"))).toEqual([]);
  });
  test("the limit is clamped to 1..100 and defaults to 20", async () => {
    const b = await filled();
    expect(ids(await b.call("GET", "/list?limit=0"))).toEqual([4, 3, 2, 1]);
    expect((await b.call("GET", "/list?limit=1")).json.messages.length).toBe(1);
    expect((await b.call("GET", "/list?limit=100000")).json.messages.length).toBe(4);
    expect((await b.call("GET", "/list?limit=abc")).json.messages.length).toBe(4);
  });
  test("tag is exact and case-insensitive", async () => {
    const b = await filled();
    expect(ids(await b.call("GET", "/list?tag=GH"))).toEqual([1]);
    expect(ids(await b.call("GET", "/list?tag=g"))).toEqual([]);
  });
  test("from: exact address, @domain suffix, or a prefix", async () => {
    const b = await filled();
    expect(ids(await b.call("GET", "/list?from=alice@mail.example.org"))).toEqual([3]);
    expect(ids(await b.call("GET", "/list?from=@mail.example.org"))).toEqual([3]);
    expect(ids(await b.call("GET", "/list?from=@example.org"))).toEqual([]); // a suffix of the whole domain, not of a part
    expect(ids(await b.call("GET", "/list?from=alice"))).toEqual([4, 3]);
    expect(ids(await b.call("GET", "/list?from=alice@"))).toEqual([]);
    expect(ids(await b.call("GET", "/list?from=Billing@shop.example"))).toEqual([2]); // case does not matter
    expect(ids(await b.call("GET", "/list?from=Billing"))).toEqual([2]); // the display name is not what is matched: this is the address's start
    expect(ids(await b.call("GET", "/list?from=GitHub"))).toEqual([]);
  });
  test("subject is a case-insensitive substring, and % and _ are literal", async () => {
    const b = await filled();
    expect(ids(await b.call("GET", "/list?subject=github"))).toEqual([1]);
    expect(ids(await b.call("GET", "/list?subject=hello"))).toEqual([4, 3]);
    expect(ids(await b.call("GET", "/list?subject=" + encodeURIComponent("100%_"))).length).toBe(1);
    expect(ids(await b.call("GET", "/list?subject=" + encodeURIComponent("%"))).length).toBe(1);
    expect(ids(await b.call("GET", "/list?subject=" + encodeURIComponent("_")))).toEqual([2]);
    expect(ids(await b.call("GET", "/list?subject=" + encodeURIComponent("' OR 1=1 --")))).toEqual([]);
  });
  test("since is an absolute time in milliseconds", async () => {
    const b = await filled();
    expect(ids(await b.call("GET", "/list?since=" + (Date.now() + 60_000))).length).toBe(0);
    expect(ids(await b.call("GET", "/list?since=0")).length).toBe(4);
  });
  test("unseen", async () => {
    const b = await filled();
    await b.call("GET", "/get?id=2&seen=1");
    expect(ids(await b.call("GET", "/list?unseen=1"))).toEqual([4, 3, 1]);
  });
  test("filters combine", async () => {
    const b = await filled();
    expect(ids(await b.call("GET", "/list?from=alice&subject=again"))).toEqual([4]);
  });
  test("dir=out lists what was sent, with its own max_id", async () => {
    const b = await filled();
    const sent = await b.call("POST", "/record-out", { to: ["x@example.com", "y@example.com"], subject: "Re: Hello", message_id: "<m1@out>", size: 5, tag: "ci", domain: "mail.example.com" });
    expect(sent.json.id).toBe(5);
    const out = await b.call("GET", "/list?dir=out");
    expect(out.json.messages).toEqual([
      expect.objectContaining({ id: 5, dir: "out", to: "x@example.com,y@example.com", subject: "Re: Hello", message_id: "<m1@out>", tag: "ci", env_from: `${ALIAS}+ci@mail.example.com`, seen: true }),
    ]);
    expect(out.json.max_id).toBe(5);
    expect((await b.call("GET", "/list")).json.max_id).toBe(4);
    // sent mail is not in the inbox
    expect(ids(await b.call("GET", "/list"))).toEqual([4, 3, 2, 1]);
  });
  test("likeEscape", () => {
    expect(likeEscape("a%b_c\\d")).toBe("a\\%b\\_c\\\\d");
  });
});

describe("get", () => {
  test("returns the message, and marks it seen only when asked", async () => {
    const b = await box();
    await b.ingest(msg("Hi"));
    const peek = await b.call("GET", "/get?id=1");
    expect(peek.json.message.seen).toBe(false);
    expect(peek.json.r2_key).toMatch(new RegExp("^" + ALIAS + "/[0-9a-f]{24}$"));
    expect((await b.call("GET", "/get?id=1&seen=1")).json.message.seen).toBe(true);
    expect((await b.call("GET", "/get?id=1")).json.message.seen).toBe(true);
  });
  test("unknown and invalid ids", async () => {
    const b = await box();
    expect((await b.call("GET", "/get?id=9")).status).toBe(404);
    expect((await b.call("GET", "/get?id=abc")).status).toBe(400);
    expect((await b.call("GET", "/get?id=0")).status).toBe(400);
  });
  test("a sent row has no object key", async () => {
    const b = await box();
    await b.call("POST", "/record-out", { to: ["x@example.com"], subject: "s", message_id: "m" });
    expect((await b.call("GET", "/get?id=1")).json.r2_key).toBeNull();
  });
});

describe("delete", () => {
  async function three() {
    const b = await box();
    for (const s of ["a", "b", "c"]) await b.ingest(msg(s));
    return b;
  }
  test("one message: the row and the object", async () => {
    const b = await three();
    const key = (await b.call("GET", "/get?id=2")).json.r2_key as string;
    expect((await b.call("POST", "/delete", { id: 2 })).status).toBe(200);
    expect(b.bucket.objects.has(key)).toBe(false);
    expect(b.bucket.objects.size).toBe(2);
    expect((await b.call("GET", "/get?id=2")).status).toBe(404);
    expect((await b.call("POST", "/delete", { id: 2 })).status).toBe(404);
    expect((await b.call("POST", "/delete", { id: "x" })).status).toBe(400);
  });
  test("an id that is not this box's is not found, and no other object is touched", async () => {
    const b = await three();
    b.bucket.objects.set(OTHER + "/foreign", new Uint8Array(1));
    expect((await b.call("POST", "/delete", { id: 99 })).status).toBe(404);
    expect(b.bucket.objects.has(OTHER + "/foreign")).toBe(true);
  });
  test("all", async () => {
    const b = await three();
    expect((await b.call("POST", "/delete-many", { all: true })).json.deleted).toBe(3);
    expect(b.bucket.objects.size).toBe(0);
    expect((await b.call("GET", "/list")).json.messages).toEqual([]);
    expect(b.fake.state.alarm).toBeNull();
  });
  test("before an id", async () => {
    const b = await three();
    expect((await b.call("POST", "/delete-many", { before: 3 })).json.deleted).toBe(2);
    expect((await b.call("GET", "/list")).json.messages.map((m: { id: number }) => m.id)).toEqual([3]);
  });
  test("older than an age in milliseconds", async () => {
    const b = await three();
    b.fake.state.db.run("UPDATE msg SET received_at = ? WHERE id = 1", [Date.now() - 3 * 86_400_000]);
    expect((await b.call("POST", "/delete-many", { older_than: 2 * 86_400_000 })).json.deleted).toBe(1);
    expect((await b.call("GET", "/list")).json.messages.length).toBe(2);
  });
  test("by direction", async () => {
    const b = await three();
    await b.call("POST", "/record-out", { to: ["x@example.com"], subject: "s", message_id: "m" });
    expect((await b.call("POST", "/delete-many", { all: true, dir: "out" })).json.deleted).toBe(1);
    expect((await b.call("GET", "/list")).json.messages.length).toBe(3);
    expect((await b.call("POST", "/delete-many", { all: true })).json.deleted).toBe(3);
  });
  test("with nothing to say what to delete, nothing is", async () => {
    const b = await three();
    expect((await b.call("POST", "/delete-many", {})).status).toBe(400);
    expect((await b.call("POST", "/delete-many", { before: "x" })).status).toBe(400);
    expect((await b.call("POST", "/delete-many", { older_than: -1 })).status).toBe(400);
    expect((await b.call("GET", "/list")).json.messages.length).toBe(3);
  });
  test("more than a batch", async () => {
    const b = await box({ MAIL_IN_PER_HOUR: "0" });
    for (let i = 0; i < 620; i++) b.fake.state.db.run("INSERT INTO msg (dir, received_at, r2_key, size, env_from, rcpt) VALUES ('in', ?, ?, 1, 'a', 'b')", [Date.now(), "k" + i]);
    expect((await b.call("POST", "/delete-many", { all: true })).json.deleted).toBe(620);
    expect(b.bucket.deletes.length).toBe(620);
  });
  test("a failing R2 delete does not keep the row", async () => {
    const b = await three();
    b.bucket.delete = async () => {
      throw new Error("down");
    };
    expect((await b.call("POST", "/delete", { id: 1 })).status).toBe(200);
    expect((await b.call("GET", "/get?id=1")).status).toBe(404);
  });
});

describe("retention", () => {
  test("gc removes what is older than the retention, keeps the rest and re-arms the alarm", async () => {
    const b = await box({ MAIL_RETENTION_DAYS: "1" });
    await b.ingest(msg("old"));
    await b.ingest(msg("new"));
    const old = Date.now() - 2 * 86_400_000;
    b.fake.state.db.run("UPDATE msg SET received_at = ? WHERE id = 1", [old]);
    const keyOld = (await b.call("GET", "/get?id=1")).json.r2_key as string;
    const res = await b.call("POST", "/gc");
    expect(res.json.deleted).toBe(1);
    expect(b.bucket.objects.has(keyOld)).toBe(false);
    expect(b.bucket.objects.size).toBe(1);
    expect((await b.call("GET", "/list")).json.messages.map((m: { subject: string }) => m.subject)).toEqual(["new"]);
    expect(b.fake.state.alarm).toBeGreaterThan(Date.now() + 86_000_000);
  });
  test("the alarm runs gc", async () => {
    const b = await box({ MAIL_RETENTION_DAYS: "0.0000001" });
    await b.ingest(msg("x"));
    await new Promise((r) => setTimeout(r, 30));
    await b.dobj.alarm();
    expect((await b.call("GET", "/list")).json.messages).toEqual([]);
    expect(b.bucket.objects.size).toBe(0);
    expect(b.fake.state.alarm).toBeNull();
  });
  test("sent rows expire like received ones", async () => {
    const b = await box({ MAIL_RETENTION_DAYS: "1" });
    await b.call("POST", "/record-out", { to: ["x@example.com"], subject: "s", message_id: "m" });
    b.fake.state.db.run("UPDATE msg SET received_at = ?", [Date.now() - 2 * 86_400_000]);
    expect((await b.call("POST", "/gc")).json.deleted).toBe(1);
  });
  test("gc on an empty box clears the alarm", async () => {
    const b = await box();
    b.fake.state.alarm = 5;
    await b.call("POST", "/gc");
    expect(b.fake.state.alarm).toBeNull();
  });
});

describe("purge", () => {
  test("removes every row and object under the alias, including orphans, and the alarm", async () => {
    const b = await box();
    await b.ingest(msg("a"));
    await b.ingest(msg("b"));
    b.bucket.objects.set(ALIAS + "/orphan", new Uint8Array(1)); // an upload that died before its row
    b.bucket.objects.set(OTHER + "/not-mine", new Uint8Array(1));
    const res = await b.call("POST", "/purge");
    expect(res.json.deleted).toBe(2);
    expect([...b.bucket.objects.keys()]).toEqual([OTHER + "/not-mine"]);
    expect(b.fake.state.deletedAll).toBe(1);
    expect(b.fake.state.alarm).toBeNull();
    // idempotent, and the object still works afterwards
    expect((await b.call("POST", "/purge")).status).toBe(200);
    expect((await b.call("GET", "/list")).json.messages).toEqual([]);
  });
});

describe("a box that has been purged", () => {
  test("takes no more mail: 410, nothing stored", async () => {
    const b = await box();
    await b.ingest(msg("a"));
    await b.call("POST", "/purge");
    const res = await b.ingest(msg("b"));
    expect(res.status).toBe(410);
    expect(res.json.error).toBe("retired");
    expect(b.bucket.objects.size).toBe(0);
    expect((await b.call("GET", "/list")).json.messages).toEqual([]);
    // and it stays closed after the object is made again (the flag is kept)
    expect((await b.ingest(msg("c"))).status).toBe(410);
  });
  test("an upload that is on its way when the purge runs removes its own object and leaves no row", async () => {
    const b = await box();
    const bytes = msg("late", "a@example.com", {}, "x".repeat(200));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let at = 0;
    const slow = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (at === 0) {
          controller.enqueue(bytes.slice(0, 50));
          at = 50;
          return;
        }
        await gate; // the purge runs while this waits
        if (at >= bytes.byteLength) return controller.close();
        controller.enqueue(bytes.slice(at));
        at = bytes.byteLength;
      },
    });
    const q = new URLSearchParams({ size: String(bytes.byteLength), from: "a@example.com", rcpt: ALIAS + "@mail.example.com", tag: "" });
    const upload = b.dobj.fetch(new Request("https://mailbox/ingest?" + q, { method: "POST", headers: { "x-mail-alias": ALIAS }, body: slow, duplex: "half" } as RequestInit));
    await new Promise((r) => setTimeout(r, 20));
    expect((await b.call("POST", "/purge")).status).toBe(200);
    release();
    const res = await upload;
    expect(res.status).toBe(410);
    expect(b.bucket.objects.size).toBe(0);
    expect((await b.call("GET", "/list")).json.messages).toEqual([]);
    expect((await b.call("GET", "/info")).json.count).toBe(0);
  });
});

describe("sending allowances", () => {
  test("counts recipients per hour and per day, and says when to retry", async () => {
    const b = await box({ MAIL_SEND_PER_HOUR: "4", MAIL_SEND_PER_DAY: "6" });
    const a = await b.call("POST", "/send-admit", { n: 3 });
    expect(a.json).toMatchObject({ ok: true, left_hour: 1, left_day: 3 });
    const hour = await b.call("POST", "/send-admit", { n: 2 });
    expect(hour.status).toBe(429);
    expect(hour.json.error).toBe("send-limit-hour");
    expect(hour.json.retry_after).toBeGreaterThan(0);
    expect(hour.json.retry_after).toBeLessThanOrEqual(3600);
    // the refused ask took nothing
    expect((await b.call("POST", "/send-admit", { n: 1 })).json.left_hour).toBe(0);
  });
  test("the day limit binds when the hour's does not", async () => {
    const b = await box({ MAIL_SEND_PER_HOUR: "0", MAIL_SEND_PER_DAY: "3" });
    expect((await b.call("POST", "/send-admit", { n: 3 })).json).toMatchObject({ left_hour: null, left_day: 0 });
    const day = await b.call("POST", "/send-admit", { n: 1 });
    expect(day.status).toBe(429);
    expect(day.json.error).toBe("send-limit-day");
    expect(day.json.retry_after).toBeLessThanOrEqual(86400);
  });
  test("a refund gives recipients back", async () => {
    const b = await box({ MAIL_SEND_PER_HOUR: "4" });
    await b.call("POST", "/send-admit", { n: 3 });
    await b.call("POST", "/send-refund", { n: 3 });
    expect((await b.call("GET", "/info")).json.left_hour).toBe(4);
    await b.call("POST", "/send-refund", { n: 3 });
    expect((await b.call("GET", "/info")).json.left_hour).toBe(4); // never above the limit
  });
  test("counters of an earlier window are dropped", async () => {
    const b = await box({ MAIL_SEND_PER_HOUR: "4" });
    b.fake.state.db.run("INSERT INTO meta (k, v) VALUES ('out_hour:1', '4'), ('out_day:1', '9')");
    expect((await b.call("POST", "/send-admit", { n: 1 })).status).toBe(200);
    const keys = b.fake.state.db.query("SELECT k FROM meta WHERE k LIKE 'out_%'").all() as { k: string }[];
    expect(keys.map((k) => k.k).sort()).toEqual([expect.stringMatching(/^out_day:\d+$/), expect.stringMatching(/^out_hour:\d+$/)]);
    expect(keys.some((k) => k.k.endsWith(":1"))).toBe(false);
  });
  test("a reply target: its Message-ID comes back, and an unknown one is 404 and costs nothing", async () => {
    const b = await box({ MAIL_SEND_PER_HOUR: "4" });
    await b.ingest(msg("Question"));
    const ok = await b.call("POST", "/send-admit", { n: 1, reply_id: 1 });
    expect(ok.json.reply).toEqual({ message_id: "<Question@example.com>" });
    const missing = await b.call("POST", "/send-admit", { n: 1, reply_id: 77 });
    expect(missing.status).toBe(404);
    expect((await b.call("GET", "/info")).json.left_hour).toBe(3);
  });
  test("a sent message cannot be the target of a reply", async () => {
    const b = await box();
    await b.call("POST", "/record-out", { to: ["x@example.com"], subject: "s", message_id: "<o@x>" });
    expect((await b.call("POST", "/send-admit", { n: 1, reply_id: 1 })).status).toBe(404);
  });
  test("bad n", async () => {
    const b = await box();
    for (const n of [0, -1, 1.5, "x", 101, undefined]) expect((await b.call("POST", "/send-admit", { n })).status).toBe(400);
    expect((await b.call("POST", "/send-refund", { n: 0 })).status).toBe(400);
  });
});

describe("record-out", () => {
  test("keeps metadata only, no object", async () => {
    const b = await box();
    const r = await b.call("POST", "/record-out", { to: ["a@example.com", 5, "b@example.com"], subject: "Hi\r\nBcc: x", message_id: "<id@x>", size: 12, in_reply_to: "<p@x>" });
    expect(r.json.id).toBe(1);
    expect(b.bucket.puts).toEqual([]);
    const m = (await b.call("GET", "/list?dir=out")).json.messages[0];
    expect(m.to).toBe("a@example.com,b@example.com");
    expect(m.subject).not.toMatch(/[\r\n]/);
    expect(m.size).toBe(12);
  });
});

describe("captureHead", () => {
  test("counts every byte, and says when the source is done", async () => {
    const cap = captureHead(4);
    const piped = streamOf(new TextEncoder().encode("0123456789"), 3).pipeThrough(cap.stream);
    expect(cap.ended()).toBe(false);
    await new Response(piped).text();
    expect(cap.total()).toBe(10);
    expect(cap.ended()).toBe(true);
  });
  test("keeps the first bytes and passes everything on", async () => {
    const cap = captureHead(10);
    const out = new Response(streamOf(new TextEncoder().encode("0123456789abcdefghij"), 4).pipeThrough(cap.stream));
    expect(await out.text()).toBe("0123456789abcdefghij");
    expect(new TextDecoder().decode(cap.head())).toBe("0123456789");
  });
  test("a shorter input", async () => {
    const cap = captureHead(100);
    await new Response(streamOf(new TextEncoder().encode("abc"), 2).pipeThrough(cap.stream)).text();
    expect(new TextDecoder().decode(cap.head())).toBe("abc");
  });
});
