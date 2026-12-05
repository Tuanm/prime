// Temporary mailboxes: which addresses they are, how mail to them is kept and bounded, and that only the admin routes read them.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { DOMAIN, makeWorld, tick, installWorld, restoreWorld } from "./mail-world";
import { rfc822 } from "./mail-fakes";
import { ALIAS_RE, TEMP_LOCAL_RE, classifyRecipient, isTempBox } from "../src/mail-address";
import { SWEEP_BATCH } from "../src/mail-temp";

const mail = (subject: string, body = "hello", extra: Record<string, string> = {}) =>
  rfc822({ "Authentication-Results": "mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass", From: "Sender <sender@example.org>", Subject: subject, ...extra }, body);

beforeAll(installWorld);
afterAll(restoreWorld);

describe("which addresses are temporary", () => {
  test("the four spellings, in any case, with a +tag, share one box named by the id", () => {
    for (const local of ["tmp.abc", "tmp_abc", "temp.abc", "temp_abc", "TMP.ABC", "Temp_Abc"]) {
      expect(classifyRecipient(`${local}@${DOMAIN}`, DOMAIN)).toEqual({ kind: "temp", id: "abc", box: "tmp:abc", tag: "" });
    }
    expect(classifyRecipient(`tmp.abc+Shop@${DOMAIN.toUpperCase()}`, DOMAIN)).toEqual({ kind: "temp", id: "abc", box: "tmp:abc", tag: "shop" });
    // surrounding blanks, as the device addresses allow
    expect(classifyRecipient(` tmp.a-b_c.d@${DOMAIN} `, DOMAIN)).toMatchObject({ kind: "temp", id: "a-b_c.d" });
  });
  test("what is not temporary: no id, a bad first character, another word, a quote, too long, a bad tag, another domain", () => {
    for (const local of ["tmp.", "tmp_", "tmp", "temp", "tmp.-x", "tmp._x", "tmp..x", "tmpx", "temporary.x", "tmp x", "tmp.é", "xtmp.abc", "tmp.a/b", "tmp.a:b", '"tmp.abc"', "tmp.abc+", "tmp.a" + "b".repeat(60)]) {
      expect(classifyRecipient(`${local}@${DOMAIN}`, DOMAIN).kind).toBe("none");
    }
    expect(classifyRecipient(`tmp.abc@other.example.net`, DOMAIN)).toEqual({ kind: "none", reason: "domain" });
    expect(classifyRecipient(`tmp.abc`, DOMAIN)).toEqual({ kind: "none", reason: "syntax" });
    expect(classifyRecipient(`tmp.abc+a b@${DOMAIN}`, DOMAIN).kind).toBe("none");
  });
  test("the longest local part (64 characters) is accepted, one more is not", () => {
    const id = "a".repeat(60);
    expect(classifyRecipient(`tmp.${id}@${DOMAIN}`, DOMAIN)).toMatchObject({ kind: "temp", id });
    expect(classifyRecipient(`tmp.${id}a@${DOMAIN}`, DOMAIN).kind).toBe("none");
    expect(classifyRecipient(`temp.${"a".repeat(59)}@${DOMAIN}`, DOMAIN)).toMatchObject({ kind: "temp", id: "a".repeat(59) });
    expect(classifyRecipient(`temp.${id}@${DOMAIN}`, DOMAIN).kind).toBe("none");
  });
  test("precedence: a device alias is never temporary, and a temporary address is never an alias", () => {
    // An alias is ten of a-z2-7; a temporary local part has "." or "_" at its fourth or fifth place.
    const b32 = "abcdefghijklmnopqrstuvwxyz234567";
    for (let i = 0; i < 2000; i++) {
      let alias = "";
      for (let j = 0; j < 10; j++) alias += b32[Math.floor(Math.random() * 32)];
      expect(ALIAS_RE.test(alias)).toBe(true);
      expect(TEMP_LOCAL_RE.test(alias)).toBe(false);
    }
    // The alias that spells "tmp" and then seven more letters is still a device alias.
    expect(classifyRecipient(`tmpabcdefg@${DOMAIN}`, DOMAIN)).toEqual({ kind: "device", alias: "tmpabcdefg", tag: "" });
    expect(classifyRecipient(`tempabcdef@${DOMAIN}`, DOMAIN)).toEqual({ kind: "device", alias: "tempabcdef", tag: "" });
    for (const local of ["tmp.abc", "tmp_abc", "temp.abc", "temp_abc", "tmp.abcdefgh", "temp_abcde"]) expect(ALIAS_RE.test(local)).toBe(false);
  });
  test("a box name is temporary only in the reserved namespace, which no alias can be in", () => {
    expect(isTempBox("tmp:abc")).toBe(true);
    for (const name of ["abcdefghij", "tmp", "tmp:", "tmp:/x", "tmp:a/b", "tmp:A", "tmp:abc\n", "TMP:abc"]) expect(isTempBox(name)).toBe(false);
    expect(ALIAS_RE.test("tmp:abc")).toBe(false);
  });
});

describe("inbound to a temporary address", () => {
  test("is stored in a box of its own, streamed to the bucket under the reserved prefix, and listed", async () => {
    const w = await makeWorld();
    const res = await w.deliver(`Tmp_Signup+Shop@${DOMAIN}`, mail("Your code is 123456"));
    expect(res).toEqual({ rejects: [], thrown: null });
    expect([...w.bucket.objects.keys()].every((k) => k.startsWith("tmp:signup/"))).toBe(true);
    expect(w.bucket.objects.size).toBe(1);
    const listed = await w.admin("GET", "/admin/api/mail/temp");
    expect(listed.status).toBe(200);
    expect(listed.json.addresses).toHaveLength(1);
    expect(listed.json.addresses[0]).toMatchObject({ id: "signup", address: `tmp.signup@${DOMAIN}`, count: 1 });
    expect(listed.json.addresses[0].bytes).toBeGreaterThan(0);
    expect(listed.json.addresses[0].last_received).toBeGreaterThan(0);
    const messages = await w.admin("GET", "/admin/api/mail/temp/signup/messages");
    expect(messages.json.messages[0]).toMatchObject({ subject: "Your code is 123456", tag: "shop", to: `tmp_signup+shop@${DOMAIN}`, from_addr: "sender@example.org" });
  });
  test("the four spellings land in the same box", async () => {
    const w = await makeWorld();
    for (const local of ["tmp.x1", "tmp_x1", "temp.x1", "temp_x1"]) expect((await w.deliver(`${local}@${DOMAIN}`, mail(local))).rejects).toEqual([]);
    const listed = await w.admin("GET", "/admin/api/mail/temp");
    expect(listed.json.addresses).toHaveLength(1);
    expect(listed.json.addresses[0].count).toBe(4);
    expect(w.temp.instances.size).toBe(1);
  });
  test("a device alias still goes to its device, and is not looked up as a temporary address", async () => {
    const w = await makeWorld();
    const a = await w.register("acme-a");
    const alias = await w.aliasOf(a);
    expect((await w.deliver(`${alias}@${DOMAIN}`, mail("device"))).rejects).toEqual([]);
    expect(w.temp.calls).toEqual([]);
    expect((await w.api("GET", "/api/mail/messages", { as: a })).json.messages).toHaveLength(1);
  });
  test("an alias-shaped name nobody holds is refused as before, and makes no temporary box", async () => {
    const w = await makeWorld();
    expect((await w.deliver(`abcdefghij@${DOMAIN}`, mail("x"))).rejects).toEqual(["550 5.1.1 no such mailbox"]);
    expect((await w.deliver(`tmpabcdefg@${DOMAIN}`, mail("x"))).rejects).toEqual(["550 5.1.1 no such mailbox"]);
    expect(w.temp.instances.size).toBe(0);
  });
  test("the box is kept for the retention: its alarm is armed, and when it fires old mail and objects go and the list follows", async () => {
    const w = await makeWorld();
    await w.deliver(`tmp.keep@${DOMAIN}`, mail("old"));
    expect(w.box("tmp:keep").state.alarm).toBeGreaterThanOrEqual(Date.now() + 6 * 86_400_000);
    tick(8 * 86_400_000);
    await w.boxAlarm("tmp:keep");
    expect(w.bucket.objects.size).toBe(0);
    expect((await w.admin("GET", "/admin/api/mail/temp")).json.addresses[0]).toMatchObject({ id: "keep", count: 0, bytes: 0 });
  });
  test("an empty temporary address that has had no mail for the retention leaves the list; one with mail stays", async () => {
    const w = await makeWorld();
    await w.deliver(`tmp.gone@${DOMAIN}`, mail("a"));
    await w.deliver(`tmp.stays@${DOMAIN}`, mail("b"));
    tick(6 * 86_400_000);
    await w.deliver(`tmp.stays@${DOMAIN}`, mail("fresh"));
    tick(2 * 86_400_000);
    await w.boxAlarm("tmp:gone");
    await w.boxAlarm("tmp:stays");
    const report = await w.sweep();
    expect(report.temp).toEqual({ removed: 1, failed: 0, remaining: 0 });
    const ids = (await w.admin("GET", "/admin/api/mail/temp")).json.addresses.map((x: { id: string }) => x.id);
    expect(ids).toEqual(["stays"]);
    expect(w.mailboxes.peek("tmp:gone")).toBeDefined();
  });
  test("a row that says empty while its box holds mail is not closed: the box has the last word, and the row learns the truth", async () => {
    const w = await makeWorld();
    await w.deliver(`tmp.live@${DOMAIN}`, mail("kept"));
    // The index missed an update (a failed report): it says 0 although the box holds one.
    await w.temp.get("global").fetch("https://index/stat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "live", count: 0, bytes: 0, last_received: null }) });
    tick(8 * 86_400_000);
    const report = await w.sweep();
    expect(report.temp).toEqual({ removed: 0, failed: 0, remaining: 0 });
    expect((await w.admin("GET", "/admin/api/mail/temp")).json.addresses[0]).toMatchObject({ id: "live", count: 1 });
    expect((await w.admin("GET", "/admin/api/mail/temp/live/messages")).json.messages).toHaveLength(1);
  });
  test("the daily pass looks after a few boxes and its alarm carries on, so the cron spends one call on temporary boxes", async () => {
    const w = await makeWorld();
    const names = Array.from({ length: SWEEP_BATCH + 5 }, (_, i) => "n" + i);
    for (const n of names) await w.deliver(`tmp.${n}@${DOMAIN}`, mail(n));
    tick(8 * 86_400_000);
    for (const n of names) await w.boxAlarm("tmp:" + n);
    const before = w.mailboxes.calls.length;
    const report = await w.sweep();
    expect(report.temp).toEqual({ removed: SWEEP_BATCH, failed: 0, remaining: 5 });
    expect(w.mailboxes.calls.length - before).toBeLessThanOrEqual(SWEEP_BATCH + 1);
    expect(w.tempState().alarm).not.toBeNull();
    await w.indexAlarm();
    expect((await w.admin("GET", "/admin/api/mail/temp")).json.addresses).toEqual([]);
    expect(w.tempState().alarm).toBeNull();
  });
  test("the list is one call to the index, whatever the number of addresses, and follows deletes", async () => {
    const w = await makeWorld();
    for (const n of ["a", "b", "c"]) await w.deliver(`tmp.${n}@${DOMAIN}`, mail(n));
    const before = w.mailboxes.calls.length;
    const listed = await w.admin("GET", "/admin/api/mail/temp");
    expect(w.mailboxes.calls.length).toBe(before);
    expect(listed.json.addresses.map((x: { id: string; count: number }) => [x.id, x.count]).sort()).toEqual([["a", 1], ["b", 1], ["c", 1]]);
    const id = (await w.admin("GET", "/admin/api/mail/temp/a/messages")).json.messages[0].id;
    await w.admin("DELETE", `/admin/api/mail/temp/a/messages/${id}`);
    await w.deliver(`tmp.b@${DOMAIN}`, mail("b2"));
    const again = (await w.admin("GET", "/admin/api/mail/temp")).json.addresses;
    expect(again.find((x: { id: string }) => x.id === "a")).toMatchObject({ count: 0, bytes: 0 });
    expect(again.find((x: { id: string }) => x.id === "b")).toMatchObject({ count: 2 });
  });
});

describe("what bounds a name anyone can make up", () => {
  test("the number of addresses: at the cap a new name pushes out the one that has gone longest without mail, and its mail goes", async () => {
    const w = await makeWorld({ MAIL_TEMP_MAX_ADDRESSES: "2" });
    expect((await w.deliver(`tmp.a@${DOMAIN}`, mail("1"))).rejects).toEqual([]);
    tick(1000);
    expect((await w.deliver(`tmp.b@${DOMAIN}`, mail("2"))).rejects).toEqual([]);
    tick(1000);
    const logged: string[] = [];
    const realWarn = console.warn;
    console.warn = (...x: unknown[]) => void logged.push(x.join(" "));
    try {
      const over = await w.deliver(`tmp.c@${DOMAIN}`, mail("3"));
      expect(over).toEqual({ rejects: [], thrown: null });
    } finally {
      console.warn = realWarn;
    }
    const ids = () => w.admin("GET", "/admin/api/mail/temp").then((r) => r.json.addresses.map((x: { id: string }) => x.id).sort());
    expect(await ids()).toEqual(["b", "c"]);
    // a's mail and objects are gone, and the log says it happened without saying whose
    expect([...w.bucket.objects.keys()].some((k) => k.startsWith("tmp:a/"))).toBe(false);
    expect(logged.join("\n")).toContain('"evicted":1');
    expect(logged.join("\n")).not.toMatch(/tmp[:.]a|"a"/);
    // a known name goes on, and a name that was pushed out starts again (pushing out the oldest, b)
    tick(1000);
    expect((await w.deliver(`temp_c@${DOMAIN}`, mail("4"))).rejects).toEqual([]);
    tick(1000);
    expect((await w.deliver(`tmp.a@${DOMAIN}`, mail("again"))).rejects).toEqual([]);
    expect(await ids()).toEqual(["a", "c"]);
    expect((await w.admin("GET", "/admin/api/mail/temp/a/messages")).json.messages.map((m: { subject: string }) => m.subject)).toEqual(["again"]);
  });
  test("an empty address goes first, even if it is newer than one that holds mail", async () => {
    const w = await makeWorld({ MAIL_TEMP_MAX_ADDRESSES: "2" });
    await w.deliver(`tmp.old@${DOMAIN}`, mail("1"));
    tick(1000);
    await w.deliver(`tmp.fresh@${DOMAIN}`, mail("2"));
    const id = (await w.admin("GET", "/admin/api/mail/temp/fresh/messages")).json.messages[0].id;
    await w.admin("DELETE", `/admin/api/mail/temp/fresh/messages/${id}`);
    tick(1000);
    await w.deliver(`tmp.new@${DOMAIN}`, mail("3"));
    const ids = (await w.admin("GET", "/admin/api/mail/temp")).json.addresses.map((x: { id: string }) => x.id).sort();
    expect(ids).toEqual(["new", "old"]);
  });
  test("how often addresses may be pushed out is limited: past it a new name is refused with a 550, until the hour turns", async () => {
    const w = await makeWorld({ MAIL_TEMP_MAX_ADDRESSES: "1", MAIL_TEMP_EVICT_PER_HOUR: "2" });
    await w.deliver(`tmp.a@${DOMAIN}`, mail("1"));
    expect((await w.deliver(`tmp.b@${DOMAIN}`, mail("2"))).rejects).toEqual([]);
    expect((await w.deliver(`tmp.c@${DOMAIN}`, mail("3"))).rejects).toEqual([]);
    const over = await w.deliver(`tmp.d@${DOMAIN}`, mail("4"));
    expect(over.rejects).toEqual(["550 5.4.5 too many temporary mailboxes, try later"]);
    expect(over.thrown).toBeNull();
    expect(w.mailboxes.instances.has("tmp:d")).toBe(false); // no box was made for the refused name
    expect((await w.deliver(`temp_c@${DOMAIN}`, mail("known"))).rejects).toEqual([]);
    tick(3_600_000);
    expect((await w.deliver(`tmp.d@${DOMAIN}`, mail("4"))).rejects).toEqual([]);
  });
  test("new names arriving together never take the list past its cap", async () => {
    const w = await makeWorld({ MAIL_TEMP_MAX_ADDRESSES: "3" });
    const names = Array.from({ length: 12 }, (_, i) => "p" + i);
    const results = await Promise.all(names.map((n) => w.deliver(`tmp.${n}@${DOMAIN}`, mail(n))));
    expect(results.every((r) => r.thrown === null)).toBe(true);
    const listed = (await w.admin("GET", "/admin/api/mail/temp")).json.addresses;
    expect(listed.length).toBeLessThanOrEqual(3);
    // what is left to empty is emptied by the pass, and nothing is held for a name that is not listed
    await w.sweep();
    const keys = new Set([...w.bucket.objects.keys()].map((k) => k.split("/")[0]));
    for (const k of keys) expect(listed.map((x: { id: string }) => "tmp:" + x.id)).toContain(k);
  });
  test("a name that was pushed out and used again before its box was emptied is not emptied", async () => {
    const w = await makeWorld({ MAIL_TEMP_MAX_ADDRESSES: "1" });
    await w.deliver(`tmp.a@${DOMAIN}`, mail("1"));
    // b pushes a out but its box is unreachable for the moment: a stays queued to be emptied
    const realGet = w.mailboxes.get;
    const dead = { fetch: () => Promise.reject(new Error("down")) };
    (w.mailboxes as { get: unknown }).get = (id: string) => (id === "tmp:a" ? dead : realGet(id));
    await w.deliver(`tmp.b@${DOMAIN}`, mail("2"));
    (w.mailboxes as { get: unknown }).get = realGet;
    // a comes back: it is a live address again, so the pending emptying must not touch it
    await w.deliver(`tmp.a@${DOMAIN}`, mail("fresh"));
    await w.sweep();
    expect((await w.admin("GET", "/admin/api/mail/temp/a/messages")).json.messages.map((m: { subject: string }) => m.subject)).toContain("fresh");
  });
  const purgeBox = (w: Awaited<ReturnType<typeof makeWorld>>, id: string, body: Record<string, unknown>) =>
    w.mailboxes.get("tmp:" + id).fetch("https://mailbox/purge", { method: "POST", headers: { "x-mail-alias": "tmp:" + id, "content-type": "application/json" }, body: JSON.stringify(body) });
  test("a pushed-out name is emptied only of the mail it held then: what came after is kept, in the box and in the bucket", async () => {
    const w = await makeWorld();
    await w.deliver(`tmp.a@${DOMAIN}`, mail("before"));
    tick(1000);
    const evictedAt = Date.now();
    tick(1000);
    await w.deliver(`tmp.a@${DOMAIN}`, mail("after"));
    const res = await purgeBox(w, "a", { reuse: true, before: evictedAt });
    expect(((await res.json()) as { deleted: number }).deleted).toBe(1);
    const subjects = (await w.admin("GET", "/admin/api/mail/temp/a/messages")).json.messages.map((m: { subject: string }) => m.subject);
    expect(subjects).toEqual(["after"]);
    expect(w.bucket.objects.size).toBe(1);
    expect((await w.admin("GET", "/admin/api/mail/temp")).json.addresses[0]).toMatchObject({ id: "a", count: 1 });
    // "before" needs a temporary box and a time
    expect(((await (await purgeBox(w, "a", { reuse: true, before: "x" })).json()) as { deleted: number }).deleted).toBe(0);
    expect((await w.admin("GET", "/admin/api/mail/temp/a/messages")).json.messages).toHaveLength(1);
  });
  test("while names are being emptied one that came back is skipped: it is looked at again right before its box is asked", async () => {
    const w = await makeWorld({ MAIL_TEMP_MAX_ADDRESSES: "1", MAIL_TEMP_EVICT_PER_HOUR: "100" });
    const realGet = w.mailboxes.get;
    const down = { fetch: () => Promise.reject(new Error("down")) };
    const setDown = (on: boolean) => ((w.mailboxes as { get: unknown }).get = on ? () => down : realGet);
    await w.deliver(`tmp.p@${DOMAIN}`, mail("p"));
    setDown(true);
    await w.deliver(`tmp.a@${DOMAIN}`, mail("a")).catch(() => {}); // evicts p, whose box cannot be reached
    setDown(false);
    await w.deliver(`tmp.a@${DOMAIN}`, mail("a")).catch(() => {});
    setDown(true);
    await w.deliver(`tmp.b@${DOMAIN}`, mail("b")).catch(() => {}); // evicts a: two names are waiting, p then a
    setDown(false);
    // p's box is asked first; while it answers, a comes back (a message to it is admitted)
    (w.mailboxes as { get: unknown }).get = (id: string) => {
      const real = realGet(id);
      if (id !== "tmp:p") return real;
      return { fetch: async (input: string | Request, init?: RequestInit) => { await w.temp.get("global").fetch("https://index/admit", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "a" }) }); return real.fetch(input, init); } };
    };
    const calls: string[] = [];
    const watched = w.mailboxes.get;
    (w.mailboxes as { get: unknown }).get = (id: string) => { calls.push(id); return watched(id); };
    await w.sweep();
    expect(calls).toContain("tmp:p");
    expect(calls).not.toContain("tmp:a");
  });
  test("emptying a box that stays in use does not wipe what a message stored a moment ago, and leaves objects that may belong to one", async () => {
    const w = await makeWorld();
    await w.deliver(`tmp.z@${DOMAIN}`, mail("old"));
    const oldKey = [...w.bucket.objects.keys()][0]!;
    tick(120_000);
    // an object whose message is arriving: stored, its row not written yet
    await w.bucket.put("tmp:z/arriving", new Uint8Array([1]));
    // and one that nothing names and that is old
    w.bucket.uploaded.set("tmp:z/orphan", Date.now() - 300_000);
    w.bucket.objects.set("tmp:z/orphan", new Uint8Array([2]));
    const res = await purgeBox(w, "z", { reuse: true });
    expect(res.status).toBe(200);
    expect(w.bucket.objects.has(oldKey)).toBe(false);
    expect(w.bucket.objects.has("tmp:z/orphan")).toBe(false);
    expect(w.bucket.objects.has("tmp:z/arriving")).toBe(true);
    // the box was not wiped: it still takes mail, and its alias is still pinned
    expect((await w.deliver(`tmp.z@${DOMAIN}`, mail("again"))).rejects).toEqual([]);
    expect((await w.admin("GET", "/admin/api/mail/temp/z/messages")).json.messages).toHaveLength(1);
  });
  test("a deleted address frees its place, and mail that arrives while it is being deleted keeps it listed", async () => {
    const w = await makeWorld({ MAIL_TEMP_MAX_ADDRESSES: "1", MAIL_TEMP_EVICT_PER_HOUR: "1" });
    await w.deliver(`tmp.a@${DOMAIN}`, mail("1"));
    expect((await w.admin("DELETE", "/admin/api/mail/temp/a")).json).toMatchObject({ ok: true, removed: true });
    expect((await w.admin("GET", "/admin/api/mail/temp")).json.addresses).toEqual([]);
    tick();
    expect((await w.deliver(`tmp.b@${DOMAIN}`, mail("2"))).rejects).toEqual([]);
    // the index is asked to close the row only if the box is empty: with mail in it, it stays
    const index = w.temp.get("global");
    await index.fetch("https://index/stat", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "b", count: 1, bytes: 10, last_received: Date.now() }) });
    const kept = await index.fetch("https://index/remove", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "b", if_empty: true }) });
    expect((await kept.json()) as { removed: boolean }).toMatchObject({ removed: false });
  });
  test("a box that is full refuses with a 552, by messages and by bytes", async () => {
    const w = await makeWorld({ MAIL_TEMP_MAX_BOX_MESSAGES: "2" });
    expect((await w.deliver(`tmp.a@${DOMAIN}`, mail("1"))).rejects).toEqual([]);
    expect((await w.deliver(`tmp.a@${DOMAIN}`, mail("2"))).rejects).toEqual([]);
    expect((await w.deliver(`tmp.a@${DOMAIN}`, mail("3"))).rejects).toEqual(["552 5.2.2 mailbox full"]);
    const small = await makeWorld({ MAIL_TEMP_MAX_BOX_BYTES: "400" });
    expect((await small.deliver(`tmp.a@${DOMAIN}`, mail("1", "x".repeat(250)))).rejects).toEqual([]);
    expect((await small.deliver(`tmp.a@${DOMAIN}`, mail("2", "x".repeat(250)))).rejects).toEqual(["552 5.2.2 mailbox full"]);
  });
  test("the hourly limit is per address, and a new hour starts again", async () => {
    const w = await makeWorld({ MAIL_TEMP_IN_PER_HOUR: "2" });
    for (const n of [1, 2]) expect((await w.deliver(`tmp.a@${DOMAIN}`, mail("m" + n))).rejects).toEqual([]);
    expect((await w.deliver(`tmp.a@${DOMAIN}`, mail("3"))).rejects).toEqual(["550 5.7.1 too many messages, try later"]);
    expect((await w.deliver(`tmp.b@${DOMAIN}`, mail("other address"))).rejects).toEqual([]);
    tick(3_600_000);
    expect((await w.deliver(`tmp.a@${DOMAIN}`, mail("4"))).rejects).toEqual([]);
  });
  test("a message over the temporary size limit is refused with a 552 before any byte is stored; the device limit is the ceiling", async () => {
    const w = await makeWorld({ MAIL_TEMP_MAX_MESSAGE_BYTES: "500" });
    const res = await w.deliver(`tmp.a@${DOMAIN}`, mail("big", "x".repeat(600)));
    expect(res.rejects).toEqual(["552 5.3.4 message too large"]);
    expect(w.bucket.puts).toEqual([]);
    expect(w.mailboxes.instances.has("tmp:a")).toBe(false);
    const dflt = await makeWorld();
    expect((await dflt.deliver(`tmp.a@${DOMAIN}`, mail("ok", "x".repeat(600)))).rejects).toEqual([]);
    // Asked for more than a device's box takes: the device ceiling holds.
    const high = await makeWorld({ MAIL_TEMP_MAX_MESSAGE_BYTES: "999999999", MAIL_MAX_MESSAGE_BYTES: "500" });
    expect((await high.deliver(`tmp.a@${DOMAIN}`, mail("big", "x".repeat(600)))).rejects).toEqual(["552 5.3.4 message too large"]);
  });
  test("a lying size is refused, not stored", async () => {
    const w = await makeWorld();
    const res = await w.deliver(`tmp.a@${DOMAIN}`, mail("x"), { rawSize: -1 });
    expect(res.rejects).toEqual(["552 5.3.4 message too large"]);
  });
  test("MAIL_TEMP off, or no index bound: refused like an unknown address, nothing is made", async () => {
    for (const vars of [{ MAIL_TEMP: "off" }, { MAIL_TEMP: "0" }, { MAIL_TEMP_INDEX: undefined }]) {
      const w = await makeWorld(vars);
      expect((await w.deliver(`tmp.a@${DOMAIN}`, mail("x"))).rejects).toEqual(["550 5.1.1 no such mailbox"]);
      expect(w.mailboxes.instances.size).toBe(0);
      expect(w.bucket.puts).toEqual([]);
    }
  });
  test("MAIL_DOMAIN unset: everything is refused, temporary addresses included", async () => {
    const w = await makeWorld({ MAIL_DOMAIN: undefined });
    expect((await w.deliver(`tmp.a@${DOMAIN}`, mail("x"))).rejects).toEqual(["550 5.7.1 mail is not accepted here"]);
  });
  test("a store that fails throws (and logs no address), as for a device", async () => {
    const w = await makeWorld();
    w.bucket.failPut = true;
    const logged: string[] = [];
    const real = console.error;
    console.error = (...a: unknown[]) => void logged.push(a.join(" "));
    try {
      const res = await w.deliver(`tmp.secretname@${DOMAIN}`, mail("x"));
      expect(res.thrown).toBeInstanceOf(Error);
    } finally {
      console.error = real;
    }
    expect(logged.join("\n")).toContain("mail ingest failed");
    expect(logged.join("\n")).not.toContain("secretname");
  });
});

describe("a temporary mailbox never sends", () => {
  test("its box refuses send admission, a refund and a sent record", async () => {
    const w = await makeWorld();
    await w.deliver(`tmp.a@${DOMAIN}`, mail("x"));
    const stub = w.mailboxes.get("tmp:a");
    for (const path of ["/send-admit", "/send-refund", "/record-out"]) {
      const r = await stub.fetch("https://mailbox" + path, { method: "POST", headers: { "x-mail-alias": "tmp:a", "content-type": "application/json" }, body: JSON.stringify({ n: 1, to: ["a@example.org"] }) });
      expect(r.status).toBe(403);
    }
    expect(w.sent).toEqual([]);
  });
  test("a request that names a temporary box under an alias that is not it is refused, and one that names the wrong box is a mismatch", async () => {
    const w = await makeWorld();
    await w.deliver(`tmp.a@${DOMAIN}`, mail("x"));
    const stub = w.mailboxes.get("tmp:a");
    const r = await stub.fetch("https://mailbox/list", { headers: { "x-mail-alias": "tmp:b" } });
    expect(r.status).toBe(409);
    const bad = await stub.fetch("https://mailbox/list", { headers: { "x-mail-alias": "tmp:../a" } });
    expect(bad.status).toBe(400);
  });
});

describe("device credentials never reach a temporary mailbox", () => {
  test("a device sees only its own mail through every route, however the id is chosen", async () => {
    const w = await makeWorld();
    const a = await w.register("acme-a");
    await w.aliasOf(a);
    await w.deliver(`tmp.secret@${DOMAIN}`, mail("operator only", "private"));
    for (const path of ["/api/mail/messages", "/api/mail/messages?dir=out", "/api/mail/messages?from=sender@example.org", "/api/mail/messages?subject=operator"]) {
      const res = await w.api("GET", path, { as: a });
      expect(res.status).toBe(200);
      expect(res.json.messages).toEqual([]);
    }
    // The temporary box's first message has id 1: so would the device's. The device's id 1 does not exist, so it is not that one.
    for (const path of ["/api/mail/messages/1", "/api/mail/messages/1?format=text", "/api/mail/messages/1?format=full", "/api/mail/messages/1/raw", "/api/mail/messages/1/html", "/api/mail/messages/1/attachments/0"]) {
      expect((await w.api("GET", path, { as: a })).status).toBe(404);
    }
    expect((await w.api("DELETE", "/api/mail/messages/1", { as: a })).status).toBe(404);
    expect((await w.api("DELETE", "/api/mail/messages?all=1", { as: a })).json.deleted).toBe(0);
    expect((await w.admin("GET", "/admin/api/mail/temp/secret/messages")).json.messages).toHaveLength(1);
  });
  test("the device routes do not take a mailbox from the request: the alias header and the temp paths are ignored", async () => {
    const w = await makeWorld();
    const a = await w.register("acme-a");
    await w.deliver(`tmp.secret@${DOMAIN}`, mail("operator only"));
    const hdr = { "x-mail-alias": "tmp:secret", "x-mail-box": "tmp:secret" };
    expect((await w.api("GET", "/api/mail/messages?alias=tmp:secret&box=tmp:secret", { as: a, headers: hdr })).json.messages).toEqual([]);
    expect((await w.api("GET", "/api/mail/temp", { as: a })).status).toBe(404);
    expect((await w.api("GET", "/api/mail/temp/secret/messages", { as: a })).status).toBe(404);
  });
  test("the registry does not resolve a temporary name to a device", async () => {
    const w = await makeWorld();
    await w.register("acme-a");
    expect((await w.registry("/mail/resolve?alias=tmp:secret")).status).toBe(404);
    expect((await w.registry("/mail/aliases")).json.aliases.some((x: string) => x.startsWith("tmp:"))).toBe(false);
  });
  test("a device's mail is not on the temporary list, and a device's alias is not a temporary address to the admin routes", async () => {
    const w = await makeWorld();
    const a = await w.register("acme-a");
    const alias = await w.aliasOf(a);
    await w.deliver(`${alias}@${DOMAIN}`, mail("mine"));
    expect((await w.admin("GET", "/admin/api/mail/temp")).json.addresses).toEqual([]);
    expect((await w.admin("GET", `/admin/api/mail/temp/${alias}/messages`)).status).toBe(404);
    expect(w.mailboxes.instances.has("tmp:" + alias)).toBe(false);
  });
});
