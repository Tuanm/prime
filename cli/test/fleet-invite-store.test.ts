import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type InviteRecord, heldOpen, invitesFileOf, isOpen, readInvites, recordInvite, updateInvite } from "../src/fleet-invite-store";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});
const keyFile = (): string => {
  const d = mkdtempSync(join(tmpdir(), "invite-store-"));
  dirs.push(d);
  return join(d, "owner.pem");
};
const pubOf = (n: number): string => (String(n).padStart(2, "0") + "A".repeat(41)).slice(0, 43);
const rec = (n: number, extra: Partial<InviteRecord> = {}): InviteRecord => ({ pub: pubOf(n), role: "member", exp: 10_000_000 + n, mode: "held-auto", createdAt: 1, ...extra });

describe("what the owner's machine remembers of its invites", () => {
  test("a record is kept in a file that only its owner reads, and the same key again replaces it", () => {
    const f = keyFile();
    recordInvite(f, rec(1), 1);
    recordInvite(f, rec(1, { label: "ci" }), 1);
    expect(readInvites(f)).toEqual([rec(1, { label: "ci" })]);
    // Windows has no POSIX modes (its files are protected by the profile directory's ACL).
    if (process.platform !== "win32") expect(statSync(invitesFileOf(f)).mode & 0o777).toBe(0o600);
  });

  test("at most 64 are kept (the oldest go), and an ended one goes a week after it ended", () => {
    const f = keyFile();
    for (let i = 0; i < 70; i++) recordInvite(f, rec(i), 1);
    const kept = readInvites(f);
    expect(kept.length).toBe(64);
    expect(kept[0]!.pub).toBe(pubOf(6));
    expect(kept.at(-1)!.pub).toBe(pubOf(69));
    const g = keyFile();
    recordInvite(g, rec(1, { exp: 1000 }), 1);
    recordInvite(g, rec(2, { exp: 1000 }), 1000 + 7 * 86_400_000 - 1);
    expect(readInvites(g).map((r) => r.pub)).toEqual([pubOf(1), pubOf(2)]);
    recordInvite(g, rec(3, { exp: 1000 + 7 * 86_400_000 + 500 }), 1000 + 7 * 86_400_000 + 1);
    expect(readInvites(g).map((r) => r.pub)).toEqual([pubOf(3)]);
  });

  test("a held invite waits for its claim only while it is not used and not closed; a chain invite is not held", () => {
    const f = keyFile();
    recordInvite(f, rec(1), 1);
    recordInvite(f, rec(2, { mode: "chain", n: 3 }), 1);
    recordInvite(f, rec(3, { mode: "held-approve" }), 1);
    recordInvite(f, rec(4), 1);
    recordInvite(f, rec(5), 1);
    expect(updateInvite(f, pubOf(4), (r) => void (r.used = { device: "d", at: 5 }), 1)).toBe(true);
    expect(updateInvite(f, pubOf(5), (r) => void (r.closed = true), 1)).toBe(true);
    expect(updateInvite(f, pubOf(9), () => undefined, 1)).toBe(false);
    expect(heldOpen(f).map((r) => r.pub)).toEqual([pubOf(1), pubOf(3)]);
    expect(isOpen(rec(1), 5)).toBe(true);
    expect(isOpen(rec(1), 20_000_000)).toBe(false);
    expect(isOpen(rec(1, { closed: true }), 5)).toBe(false);
  });

  test("a file that is not what it should be holds nothing, and a record that is not valid is not read", () => {
    const f = keyFile();
    writeFileSync(invitesFileOf(f), "{not json");
    expect(readInvites(f)).toEqual([]);
    writeFileSync(invitesFileOf(f), JSON.stringify({ invites: [rec(1), { pub: "short", role: "member", exp: 1, mode: "chain", createdAt: 1 }, { ...rec(2), role: "owner" }, { ...rec(3), mode: "open" }] }));
    expect(readInvites(f).map((r) => r.pub)).toEqual([pubOf(1)]);
  });
});
