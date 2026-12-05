// Mailbox addresses: what a recipient address means, and how a device's alias is derived.
//
// A device's address is `<alias>[+<tag>]@<MAIL_DOMAIN>`. The alias is ten characters of base32 derived with a key the
// gateway keeps, so it says nothing about the device id and cannot be guessed from it. Everything here is pure (the
// derivation only needs WebCrypto), so it is unit-tested without a Durable Object.

/** Aliases nobody may hold: the role addresses a mail system is expected to have. */
export const MAIL_RESERVED_ALIASES: ReadonlySet<string> = new Set([
  "postmaster",
  "abuse",
  "hostmaster",
  "webmaster",
  "noreply",
  "mailer-daemon",
  "admin",
  "root",
  "security",
  "support",
]);

export const ALIAS_RE = /^[a-z2-7]{10}$/;
/** A tag a device may send from: stricter than what is accepted inbound. */
export const SEND_TAG_RE = /^[a-z0-9._-]{1,53}$/;
/** RFC 5322 atext and ".", which is everything a sensible sender puts after the "+". */
const INBOUND_TAG_RE = /^[a-z0-9!#$%&'*+/=?^_`{|}~.-]{1,53}$/;
const LOCAL_MAX = 64;

export type RecipientResult =
  | { ok: true; alias: string; tag: string }
  | { ok: false; reason: "domain" | "syntax" };

/**
 * Read the envelope recipient of an inbound message.
 *
 * The domain must be ours; the local part is split at its first "+" into the alias and a tag (the tag may itself contain
 * "+"). A quoted local part, one over 64 characters, or an alias of another shape is refused. Case is folded: the
 * result is always lowercase.
 */
export function parseRecipient(to: string, domain: string): RecipientResult {
  const address = to.trim().toLowerCase();
  const at = address.lastIndexOf("@");
  if (at <= 0 || at === address.length - 1) return { ok: false, reason: "syntax" };
  if (address.slice(at + 1) !== domain.trim().toLowerCase()) return { ok: false, reason: "domain" };
  const local = address.slice(0, at);
  if (local.length > LOCAL_MAX || local.includes('"')) return { ok: false, reason: "syntax" };
  const plus = local.indexOf("+");
  const alias = plus === -1 ? local : local.slice(0, plus);
  const tag = plus === -1 ? "" : local.slice(plus + 1);
  if (!ALIAS_RE.test(alias)) return { ok: false, reason: "syntax" };
  if (plus !== -1 && !INBOUND_TAG_RE.test(tag)) return { ok: false, reason: "syntax" };
  return { ok: true, alias, tag };
}

// ---- temporary addresses ---------------------------------------------------------

/**
 * The local part of a temporary address, before any "+tag": `tmp.<id>`, `tmp_<id>`, `temp.<id>` or `temp_<id>`. These replace an old
 * forwarder that matched the same names; nothing is forwarded now, the mail is kept for the operator to read.
 *
 * Precedence with device aliases is by construction, not by order: an alias is ten characters of `a-z2-7` and a temporary address
 * has a "." or "_" in its fourth or fifth place, so no string is both. `classifyLocal` still tests the alias first.
 */
export const TEMP_LOCAL_RE = /^te?mp[._][a-z0-9][a-z0-9._-]*$/;
const TEMP_PREFIX_RE = /^te?mp[._]/;
/** The key of a temporary mailbox: the box and its R2 prefix are named `tmp:<id>`. A ":" cannot be in an alias, so the two cannot meet. */
export const TEMP_BOX_RE = /^tmp:[a-z0-9][a-z0-9._-]{0,59}$/;

/** Whether a mailbox name (the Durable Object's name, the R2 prefix) is a temporary one. */
export function isTempBox(name: string): boolean {
  return TEMP_BOX_RE.test(name);
}

/** The id of a temporary box (`tmp:<id>`), or null. */
export function tempIdOf(box: string): string | null {
  return isTempBox(box) ? box.slice(4) : null;
}

export type MailTarget =
  | { kind: "device"; alias: string; tag: string }
  | { kind: "temp"; id: string; box: string; tag: string };

export type TargetResult = MailTarget | { kind: "none"; reason: "domain" | "syntax" };

/**
 * Read the envelope recipient of an inbound message and say whose it is: a device's address, or a temporary one. The four
 * spellings of a temporary address (`tmp.x`, `tmp_x`, `temp.x`, `temp_x`) share one box, named by the part after the prefix.
 */
export function classifyRecipient(to: string, domain: string): TargetResult {
  const device = parseRecipient(to, domain);
  if (device.ok) return { kind: "device", alias: device.alias, tag: device.tag };
  if (device.reason === "domain") return { kind: "none", reason: "domain" };
  const at = to.trim().lastIndexOf("@");
  if (at <= 0 || at === to.trim().length - 1) return { kind: "none", reason: "syntax" };
  // The domain is ours here (parseRecipient said so), so there is an "@" and a local part.
  const address = to.trim().toLowerCase();
  const local = address.slice(0, address.lastIndexOf("@"));
  if (local.length === 0 || local.length > LOCAL_MAX) return { kind: "none", reason: "syntax" };
  const plus = local.indexOf("+");
  const base = plus === -1 ? local : local.slice(0, plus);
  const tag = plus === -1 ? "" : local.slice(plus + 1);
  if (!TEMP_LOCAL_RE.test(base) || (plus !== -1 && !INBOUND_TAG_RE.test(tag))) return { kind: "none", reason: "syntax" };
  const id = base.replace(TEMP_PREFIX_RE, "");
  const box = "tmp:" + id;
  if (!TEMP_BOX_RE.test(box)) return { kind: "none", reason: "syntax" };
  return { kind: "temp", id, box, tag };
}

/** The address of a mailbox, with the tag when there is one. */
export function formatAddress(alias: string, domain: string, tag = ""): string {
  return alias + (tag ? "+" + tag : "") + "@" + domain.trim().toLowerCase();
}

const B32 = "abcdefghijklmnopqrstuvwxyz234567";

/** RFC 4648 base32, lowercase, no padding. */
export function base32lower(bytes: Uint8Array): string {
  let out = "";
  let bits = 0;
  let acc = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) out += B32[(acc << (5 - bits)) & 31];
  return out;
}

const encoder = new TextEncoder();

async function hmac(key: BufferSource, message: string): Promise<Uint8Array<ArrayBuffer>> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, encoder.encode(message)));
}

/**
 * The key aliases are derived with: MAIL_ALIAS_KEY when it is set, otherwise a key derived from the pepper (so a
 * deployment needs no secret of its own). Null when neither exists.
 */
export async function aliasKey(env: { MAIL_ALIAS_KEY?: string; TOKEN_PEPPER?: string }): Promise<Uint8Array<ArrayBuffer> | null> {
  const own = env.MAIL_ALIAS_KEY;
  if (typeof own === "string" && own.length >= 16) return encoder.encode(own);
  const pepper = env.TOKEN_PEPPER;
  if (typeof pepper === "string" && pepper.length >= 32) return hmac(encoder.encode(pepper), "prime/mail-alias-key/v1");
  return null;
}

/** The n-th candidate alias of a device: 50 bits of an HMAC, as ten base32 characters. */
export async function deriveAlias(key: BufferSource, deviceId: string, n: number): Promise<string> {
  const mac = await hmac(key, "prime/mail-alias/v1\0" + deviceId + "\0" + n);
  return base32lower(mac.subarray(0, 7)).slice(0, 10);
}

/**
 * The first candidate no one has had: not held, not retired, not a reserved name. `taken` answers for the first two. A
 * retired alias is never given out again, so the mail of a removed device cannot reach a device that later takes its id.
 */
export async function pickAlias(key: BufferSource, deviceId: string, taken: (alias: string) => boolean): Promise<string> {
  for (let n = 0; n < 1000; n++) {
    const alias = await deriveAlias(key, deviceId, n);
    if (!taken(alias) && !MAIL_RESERVED_ALIASES.has(alias)) return alias;
  }
  throw new Error("no free mail alias");
}

// ---- recipients of an outgoing message --------------------------------------

const DOMAIN_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const SEND_LOCAL_RE = /^[a-z0-9!#$%&'*+/=?^_`{|}~.-]{1,64}$/;

/**
 * An address a device may send to, lowercased, or null. Plain addr-spec only: no display name, quotes, comments or
 * brackets, no control characters (so nothing can add a header line), an ASCII domain with a dot in it.
 */
export function validSendAddress(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const address = raw.trim().toLowerCase();
  if (address.length < 3 || address.length > 254) return null;
  const at = address.lastIndexOf("@");
  if (at <= 0) return null;
  const local = address.slice(0, at);
  const domain = address.slice(at + 1);
  if (!SEND_LOCAL_RE.test(local) || local.startsWith(".") || local.endsWith(".") || local.includes("..")) return null;
  const labels = domain.split(".");
  if (labels.length < 2 || domain.length > 253) return null;
  if (!labels.every((l) => DOMAIN_LABEL_RE.test(l))) return null;
  // A numeric last label would make the domain read as an IP address.
  if (/^[0-9]+$/.test(labels[labels.length - 1]!)) return null;
  return address;
}
