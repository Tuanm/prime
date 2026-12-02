// The owner cuts a fleet's devices off at the gateway: `fleets remove --member <id> --revoke`, `fleets delete --revoke-members`, `fleets revoke-device`.
import { afterEach, describe, expect, test } from "bun:test";
import { createPublicKey, verify as cryptoVerify } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { fleetsDelete, fleetsRemove, fleetsRevokeDevice } from "../src/fleets";
import { revokeDeviceBytes } from "../src/fleet-invite";
import { createOwnerKeyFile } from "../src/fleet-roster";
import type { Config } from "../src/config";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

const real = globalThis.fetch;
const dirs: string[] = [];
afterEach(() => {
  (globalThis as { fetch: unknown }).fetch = real;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const config = (operator: boolean): Config => ({ defaults: operator ? { gateway: "https://g.example", fleet_operator_token: "op" } : { gateway: "https://g.example" }, devices: {}, spaces: {}, codeMcp: {} }) as Config;

interface Sent {
  method: string;
  path: string;
  body: Record<string, unknown>;
  headers: Headers;
}

/** A gateway that answers each call with what `answer` says, and keeps what it was sent. */
function gateway(answer: (s: Sent) => Response | Record<string, unknown>): Sent[] {
  const sent: Sent[] = [];
  (globalThis as { fetch: unknown }).fetch = async (url: string, init: { method?: string; body?: string; headers: Record<string, string> }) => {
    const s: Sent = { method: init.method ?? "GET", path: new URL(url).pathname, body: init.body ? JSON.parse(init.body) : {}, headers: new Headers(init.headers) };
    sent.push(s);
    const said = answer(s);
    return said instanceof Response ? said : Response.json(said);
  };
  return sent;
}

function run(sub: string, positionals: string[], flags: Record<string, string | boolean>, o: { operator?: boolean; json?: boolean } = {}) {
  const out: string[] = [];
  const operator = o.operator ?? true;
  const merged = operator ? flags : { device: "owner", token: "owner-token", ...flags };
  const ctx = { config: config(operator), configPath: "/nowhere", json: o.json ?? false, out: (l: string) => out.push(l), parsed: { positionals: ["fleets", sub, ...positionals], flags: new Map<string, string | boolean>(Object.entries(merged)) } } as never;
  return { ctx, out };
}

/** What a command prints as JSON (to standard output). */
async function printed(go: () => Promise<void>): Promise<string> {
  let text = "";
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => ((text += String(chunk)), true)) as typeof process.stdout.write;
  try {
    await go();
  } finally {
    process.stdout.write = write;
  }
  return text;
}

const ownerKeyFile = (): { file: string; pub: string } => {
  const dir = mkdtempSync(join(tmpdir(), "fleet-revoke-"));
  dirs.push(dir);
  const file = join(dir, "acme.pem");
  return { file, pub: createOwnerKeyFile(file).publicKey };
};

describe("the bytes the owner key signs", () => {
  test("are the same as the gateway's: a fixed form, in JSON", () => {
    expect(revokeDeviceBytes("acme", "anon-0123456789abcdef", 1_700_000_000_000).toString()).toBe('["prime-revoke-device-v1","acme","anon-0123456789abcdef",1700000000000]');
  });
});

describe("prime fleets remove --revoke", () => {
  test("removes the member, then cuts its device off; the operator's call carries no signature", async () => {
    const sent = gateway((s) => (s.path.endsWith("/revoke-device") ? { ok: true, revoked: "dev-2", tunnelDropped: true } : { ok: true, removed: "member" }));
    const { ctx, out } = run("remove", ["acme"], { member: "dev-2", revoke: true });
    await fleetsRemove(ctx);
    expect(sent.map((s) => s.path)).toEqual(["/fleets/acme/remove", "/fleets/acme/revoke-device"]);
    expect(sent[1]!.body).toEqual({ deviceId: "dev-2" });
    expect(out.join("\n")).toContain("removed");
    expect(out.join("\n")).toContain("revoked");
    expect(out.join("\n")).toContain("token no longer works");
  });

  test("without the flag the device is left as it is", async () => {
    const sent = gateway(() => ({ ok: true, removed: "member" }));
    await fleetsRemove(run("remove", ["acme"], { member: "dev-2" }).ctx);
    expect(sent.map((s) => s.path)).toEqual(["/fleets/acme/remove"]);
  });

  test("the owner's device signs the revocation with the owner key, over this fleet, device and time", async () => {
    const key = ownerKeyFile();
    const sent = gateway((s) => (s.path.endsWith("/revoke-device") ? { ok: true } : { ok: true, removed: "member" }));
    await fleetsRemove(run("remove", ["acme"], { member: "dev-2", revoke: true, "owner-key": key.file }, { operator: false }).ctx);
    const body = sent[1]!.body as { deviceId: string; ts: number; sig: string };
    expect(body.deviceId).toBe("dev-2");
    expect(Math.abs(Date.now() - body.ts)).toBeLessThan(60_000);
    const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(key.pub, "base64url")]);
    expect(cryptoVerify(null, revokeDeviceBytes("acme", "dev-2", body.ts), createPublicKey({ key: spki, format: "der", type: "spki" }), Buffer.from(body.sig, "base64url"))).toBe(true);
    // The device token that speaks is the owner device's.
    expect(sent[1]!.headers.get("x-device-token")).toBe("owner-token");
  });

  test("a revocation the gateway refuses is said, after the removal that was done", async () => {
    gateway((s) => (s.path.endsWith("/revoke-device") ? Response.json({ error: "that device is also a member of another fleet: only the operator revokes it" }, { status: 409 }) : { ok: true, removed: "member" }));
    const { ctx, out } = run("remove", ["acme"], { member: "dev-2", revoke: true });
    await expect(fleetsRemove(ctx)).rejects.toThrow(/removed, but its device was not revoked: that device is also a member of another fleet/);
    expect(out.join("\n")).toContain("removed");
    expect(out.join("\n")).toContain("not revoked");
  });

  test("it cannot be asked with --key-change, which keeps the member", async () => {
    const sent = gateway(() => ({ ok: true }));
    await expect(fleetsRemove(run("remove", ["acme"], { member: "dev-2", revoke: true, "key-change": true }).ctx)).rejects.toThrow(/do not go together/);
    expect(sent).toEqual([]);
  });
});

describe("prime fleets revoke-device", () => {
  test("names the device, and says what the gateway did", async () => {
    const sent = gateway(() => ({ ok: true, revoked: "dev-2", tunnelDropped: false }));
    const { ctx, out } = run("revoke-device", ["acme", "dev-2"], {});
    await fleetsRevokeDevice(ctx);
    expect(sent.map((s) => [s.method, s.path, s.body])).toEqual([["POST", "/fleets/acme/revoke-device", { deviceId: "dev-2" }]]);
    expect(out.join("\n")).toContain("revoked");
  });

  test("needs the device", async () => {
    gateway(() => ({ ok: true }));
    await expect(fleetsRevokeDevice(run("revoke-device", ["acme"], {}).ctx)).rejects.toThrow(/missing the device/);
  });

  test("a fleet whose roster is signed, asked without the owner key: the refusal says where the key is wanted", async () => {
    gateway(() => Response.json({ error: "this fleet's roster is signed by its owner key: the revocation must be signed with it", signed: true }, { status: 401 }));
    const dir = mkdtempSync(join(tmpdir(), "fleet-revoke-"));
    dirs.push(dir);
    const { ctx } = run("revoke-device", ["acme", "dev-2"], { "owner-key": join(dir, "none.pem") }, { operator: false });
    await expect(fleetsRevokeDevice(ctx)).rejects.toThrow(/no owner key for acme/);
  });

  test("--list says what was revoked, when and by whom, and of a deleted fleet the devices that still hold tokens", async () => {
    const sent = gateway(() => ({ ok: true, deleted: true, deletedAt: 1_700_000_000_000, revoked: [{ deviceId: "dev-2", at: 1_700_000_100_000, by: { kind: "device", id: "owner" } }], devices: ["dev-3"] }));
    const { ctx, out } = run("revoke-device", ["acme"], { list: true });
    await fleetsRevokeDevice(ctx);
    expect(sent.map((s) => [s.method, s.path])).toEqual([["GET", "/fleets/acme/revoke-device"]]);
    const text = out.join("\n");
    expect(text).toContain("was deleted at 2023-11-14");
    expect(text).toContain("revoked dev-2");
    expect(text).toContain("by device owner");
    expect(text).toContain("still holds its token");
    expect(text).toContain("dev-3");
  });

  test("with --json the answer is a document", async () => {
    gateway(() => ({ ok: true }));
    const { ctx, out } = run("revoke-device", ["acme", "dev-2"], {}, { json: true });
    expect(JSON.parse(await printed(() => fleetsRevokeDevice(ctx)))).toEqual({ fleet: "acme", revoked: ["dev-2"] });
    expect(out).toEqual([]);
  });
});

describe("prime fleets delete", () => {
  const members = { members: [{ deviceId: "owner", role: "owner" }, { deviceId: "dev-2", role: "member" }, { deviceId: "dev-3", role: "viewer" }] };

  test("without a flag deletes as it did, and names the devices that still hold tokens", async () => {
    const sent = gateway(() => ({ ok: true, deleted: "acme", devices: ["dev-2", "dev-3"] }));
    const { ctx, out } = run("delete", ["acme"], {});
    await fleetsDelete(ctx);
    expect(sent.map((s) => [s.method, s.path, s.body])).toEqual([["POST", "/fleets/acme/delete", {}]]);
    const text = out.join("\n");
    expect(text).toContain("deleted fleet");
    expect(text).toContain("2 device(s) of the fleet still hold their tokens");
    expect(text).toContain("dev-2, dev-3");
    expect(text).toContain("prime fleets revoke-device acme <device-id>");
    expect(text).toContain("--revoke-members");
  });

  test("a fleet with no devices left says nothing of tokens", async () => {
    gateway(() => ({ ok: true, deleted: "acme" }));
    const { ctx, out } = run("delete", ["acme"], {});
    await fleetsDelete(ctx);
    expect(out.join("\n")).not.toContain("token");
  });

  test("--revoke-members names every member but the owner and itself, and says what was revoked", async () => {
    const sent = gateway((s) => {
      if (s.method === "GET" && s.path.endsWith("/members")) return members;
      if (s.method === "GET") return { mode: "open", entries: [] };
      return { ok: true, deleted: "acme", devices: ["dev-2", "dev-3"], revoked: ["dev-2"], refused: [{ deviceId: "dev-3", error: "that device is also a member of another fleet: only the operator revokes it" }] };
    });
    const { ctx, out } = run("delete", ["acme"], { "revoke-members": true });
    await expect(fleetsDelete(ctx)).rejects.toThrow(/deleted, but 1 device\(s\) were not revoked: dev-3 \(that device is also a member of another fleet/);
    const del = sent.find((s) => s.method === "POST")!;
    expect(del.path).toBe("/fleets/acme/delete");
    expect(del.body).toEqual({ revoke: [{ deviceId: "dev-2" }, { deviceId: "dev-3" }] });
    expect(out.join("\n")).toContain("revoked");
    expect(out.join("\n")).toContain("dev-2");
    expect(out.join("\n")).toContain("not revoked");
  });

  test("--revoke-members says which devices it will revoke, and which are this machine's own spaces, before it deletes anything", async () => {
    const sent = gateway((s) => {
      if (s.method === "GET" && s.path.endsWith("/members")) return members;
      if (s.method === "GET") return { mode: "open", entries: [] };
      return { ok: true, deleted: "acme", revoked: ["dev-2", "dev-3"] };
    });
    const { ctx, out } = run("delete", ["acme"], { "revoke-members": true });
    (ctx as { config: Config }).config.spaces = { buddy: { id: "s", runtime: "apple", image: "i", mode: "ephemeral", container: "c", token: "t", gateway: "https://g.example", gateway_device: "dev-3", remote_token: "r" } } as never;
    const seen: number[] = [];
    const print = (ctx as { out: (l: string) => void }).out;
    (ctx as { out: (l: string) => void }).out = (l: string) => {
      if (l.includes("revoking the devices")) seen.push(sent.filter((x) => x.method === "POST").length);
      print(l);
    };
    await fleetsDelete(ctx);
    const line = out.find((l) => l.includes("revoking the devices"))!;
    expect(line).toContain("2 member(s)");
    expect(line).toContain("dev-2");
    expect(line).toContain("dev-3 (this machine's space buddy)");
    // Not the owner's own device, and said before the delete was sent.
    expect(line).not.toContain("owner");
    expect(seen).toEqual([0]);
  });

  test("--revoke-members by an owner device signs each device with the owner key", async () => {
    const key = ownerKeyFile();
    const sent = gateway((s) => {
      if (s.method === "GET" && s.path.endsWith("/members")) return members;
      if (s.method === "GET") return { mode: "open", entries: [] };
      return { ok: true, deleted: "acme", revoked: ["dev-2", "dev-3"] };
    });
    const { ctx } = run("delete", ["acme"], { "revoke-members": true, "owner-key": key.file }, { operator: false });
    await fleetsDelete(ctx);
    const list = sent.find((s) => s.method === "POST")!.body.revoke as Array<{ deviceId: string; ts: number; sig: string }>;
    expect(list.map((r) => r.deviceId)).toEqual(["dev-2", "dev-3"]);
    const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(key.pub, "base64url")]);
    for (const r of list) expect(cryptoVerify(null, revokeDeviceBytes("acme", r.deviceId, r.ts), createPublicKey({ key: spki, format: "der", type: "spki" }), Buffer.from(r.sig, "base64url"))).toBe(true);
  });

  test("a fleet whose roster is signed is not deleted when the owner key to revoke its devices is not here", async () => {
    const sent = gateway((s) => {
      if (s.method === "GET" && s.path.endsWith("/members")) return members;
      if (s.method === "GET") return { mode: "signed", entries: [] };
      return { ok: true, deleted: "acme" };
    });
    const dir = mkdtempSync(join(tmpdir(), "fleet-revoke-"));
    dirs.push(dir);
    const { ctx } = run("delete", ["acme"], { "revoke-members": true, "owner-key": join(dir, "none.pem") }, { operator: false });
    await expect(fleetsDelete(ctx)).rejects.toThrow(/this machine has none for acme/);
    expect(sent.some((s) => s.method === "POST")).toBe(false);
  });

  test("--json carries what was revoked, and the devices that still hold tokens when none was asked", async () => {
    gateway(() => ({ ok: true, deleted: "acme", devices: ["dev-2"] }));
    expect(JSON.parse(await printed(() => fleetsDelete(run("delete", ["acme"], {}, { json: true }).ctx)))).toEqual({ fleet: "acme", deleted: true, identitiesDropped: 0, devicesWithTokens: ["dev-2"] });
  });
});
