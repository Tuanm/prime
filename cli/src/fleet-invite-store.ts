// What the owner's machine remembers of the invites it made: `<owner key file>.invites.json` (mode 600).
//
// It never holds S. A held invite is signed only for a key that is written here and is neither used nor closed (a claim for any other
// key is not the owner's to sign, however the gateway presents it), and `invite --list` and `approve` read it. At most 64 are kept;
// an ended one is dropped a week after it ended.

import { existsSync, readFileSync } from "node:fs";

import { writeFileAtomic } from "./atomic-write.ts";

export type InviteMode = "chain" | "held-auto" | "held-approve";

export interface InviteRecord {
  /** The invite key (public): what the owner signed. */
  pub: string;
  role: "member" | "viewer" | "caller";
  /** When it ends (ms). */
  exp: number;
  mode: InviteMode;
  /** The entry of the chain that holds it (chain mode). */
  n?: number;
  label?: string;
  createdAt: number;
  /** The device (or caller key) that used it, and when the owner signed that. */
  used?: { device: string | null; at: number };
  closed?: true;
}

const MAX_RECORDS = 64;
const KEEP_ENDED_MS = 7 * 86_400_000;
const B64URL_32 = /^[A-Za-z0-9_-]{43}$/;

export const invitesFileOf = (ownerKeyFile: string): string => ownerKeyFile + ".invites.json";

function valid(r: unknown): r is InviteRecord {
  const v = r as InviteRecord | null;
  return (
    typeof v === "object" &&
    v !== null &&
    typeof v.pub === "string" &&
    B64URL_32.test(v.pub) &&
    (v.role === "member" || v.role === "viewer" || v.role === "caller") &&
    typeof v.exp === "number" &&
    Number.isSafeInteger(v.exp) &&
    (v.mode === "chain" || v.mode === "held-auto" || v.mode === "held-approve") &&
    typeof v.createdAt === "number"
  );
}

/** The records of this owner key; a file that is not readable is not trusted, and holds nothing. */
export function readInvites(ownerKeyFile: string): InviteRecord[] {
  const file = invitesFileOf(ownerKeyFile);
  if (!existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as { invites?: unknown };
    return Array.isArray(parsed.invites) ? parsed.invites.filter(valid) : [];
  } catch {
    return [];
  }
}

function write(ownerKeyFile: string, records: InviteRecord[], now: number): void {
  const kept = records.filter((r) => r.exp + KEEP_ENDED_MS > now).slice(-MAX_RECORDS);
  writeFileAtomic(invitesFileOf(ownerKeyFile), JSON.stringify({ invites: kept }, null, 2), 0o600);
}

/** Remember an invite (the same key again replaces what was there). */
export function recordInvite(ownerKeyFile: string, record: InviteRecord, now: number = Date.now()): void {
  write(ownerKeyFile, [...readInvites(ownerKeyFile).filter((r) => r.pub !== record.pub), record], now);
}

/** Change one record; false when there is none for the key. */
export function updateInvite(ownerKeyFile: string, pub: string, change: (r: InviteRecord) => void, now: number = Date.now()): boolean {
  const all = readInvites(ownerKeyFile);
  const found = all.find((r) => r.pub === pub);
  if (!found) return false;
  change(found);
  write(ownerKeyFile, all, now);
  return true;
}

/** The held invites that wait for a claim: not used, not closed (the ones an owner may sign an `add` for). Ended ones are left to the caller to judge on its own clock. */
export function heldOpen(ownerKeyFile: string): InviteRecord[] {
  return readInvites(ownerKeyFile).filter((r) => r.mode !== "chain" && r.used === undefined && r.closed !== true);
}

/** An invite no longer open: used, closed or ended. */
export const isOpen = (r: InviteRecord, now: number): boolean => r.used === undefined && r.closed !== true && r.exp > now;
