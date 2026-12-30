// Witness Worker: a place the fleet gateway does not control, where fleet
// members leave their newest signed checkpoints so that one member can tell
// that the gateway has shown it an older history than another member saw.
// The wire contract, limits and what clients must do are in ../README.md.
//
//   POST /w/<fleetKey>   store a checkpoint (<= 4 KiB JSON)
//   POST /w/<fleetKey>/remove   an owner-signed roster `remove`, which frees its device's slot
//   GET  /w/<fleetKey>   every stored checkpoint, newest post first (404 for a fleet it does not hold)
//   GET  /status         {fleets, max, unlisted, owners, refused, lastRefusedAt}: what to watch
//   POST /owners         register an owner (admin token): its fleets are then held
//   DELETE /owners/<owner>?confirm=1   unregister it: its fleets go at their next daily alarm
//   GET  /               liveness
//
// Two kinds of Durable Object: one WitnessDO per fleet (SQLite) and one
// WitnessRegistry that knows which fleets exist, so that a read for a fleet
// nobody has posted to answers 404 without waking an object, and the number of
// fleets is bounded.

import {
  ALARM_EVERY_MS, MAX_RETIRED, DEFAULT_CREATES_PER_HOUR, DEFAULT_MAX_FLEETS, DEFAULT_UNLISTED_CREATES_PER_HOUR, FLEET_IDLE_MS, FLEET_KEY_RE, MAX_BODY_BYTES, MAX_CREATE_TRACK,
  MAX_DEVICES, MAX_DEVICE_RECORDS, MAX_OWNERS, MAX_OWNER_LABEL, MAX_ROWS_PROVEN, MAX_ROWS_UNPROVEN, MAX_UNPROVEN, ROWS_PER_PROVEN_SIGNER, ROWS_PER_UNPROVEN_SIGNER, UNPROVEN_IDLE_MS,
  admissionVia, admit, checkProof, checkRemoval, checkpointSigned, forgetKnown, isAdmittedVia, isKnownHere, isOwnerKey, json, limiterKey, parseCheckpoint, readCapped, rememberKnown,
  secretEquals, staticOwner, unlistedMax,
} from "./lib";
import type { AdmittedVia, Checkpoint, Env, ProofResult, Removal } from "./lib";

/** `reason` of the 400 that asks a member to send its owner proof again (the fleet was deleted or is not held here). */
const PROOF_REQUIRED = "proof-required";

type Tier = "proven" | "unproven" | "retired";

const registry = (env: Env) => env.REGISTRY.get(env.REGISTRY.idFromName("fleets"));

/** The registry could not say; never read as "not allowed". */
class RegistryError extends Error {}

/** Whether the owners table lists this owner. Throws RegistryError when the registry does not answer plainly. */
async function registryHasOwner(env: Env, owner: string): Promise<boolean> {
  try {
    const res = await registry(env).fetch(`https://registry/owner?owner=${encodeURIComponent(owner)}`);
    if (!res.ok) throw new RegistryError(`registry answered ${res.status}`);
    const body = (await res.json()) as { registered?: unknown };
    if (typeof body.registered !== "boolean") throw new RegistryError("registry answer is malformed");
    return body.registered;
  } catch (e) {
    throw e instanceof RegistryError ? e : new RegistryError(e instanceof Error ? e.message : String(e));
  }
}

const REGISTRY_DOWN = () => json({ error: "the owner registry is unavailable; try again" }, 503, { "retry-after": "30" });

/** Adds a column an older object's table lacks. The probe throws when it is missing. */
function ensureColumn(sql: SqlStorage, table: string, column: string, ddl: string): void {
  try {
    sql.exec(`SELECT ${column} FROM ${table} LIMIT 0`);
  } catch {
    sql.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  }
}

// ---- /owners: the admin registers the owners whose fleets this witness holds ----

const OWNER_LABEL_RE = /^[\x20-\x7e]*$/;

async function ownersRoute(req: Request, env: Env, url: URL, ownerParam: string | undefined, now: number): Promise<Response> {
  const method = ownerParam === undefined ? "POST" : "DELETE";
  if (req.method !== method) return json({ error: "method not allowed" }, 405, { allow: method });
  if ((await admit(req, env, now)) === "limited") return json({ error: "too many requests" }, 429, { "retry-after": "60" });
  // An unset token matches nothing: the routes are closed until the secret is put.
  const given = /^Bearer (.+)$/.exec(req.headers.get("authorization") ?? "")?.[1] ?? "";
  const token = env.WITNESS_ADMIN_TOKEN ?? "";
  const same = await secretEquals(given, token);
  if (!same || token === "") return json({ error: "unauthorized" }, 401, { "www-authenticate": "Bearer" });

  try {
    if (ownerParam === undefined) {
      const text = await readCapped(req, MAX_BODY_BYTES);
      if (text === null) return json({ error: `body over ${MAX_BODY_BYTES} bytes` }, 413);
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        return json({ error: "body is not JSON" }, 400);
      }
      const b = typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
      if (!isOwnerKey(b.owner)) return json({ error: "owner must be a base64url raw Ed25519 public key (43 characters)" }, 400);
      const label = b.label === undefined ? "" : b.label;
      if (typeof label !== "string" || label.length > MAX_OWNER_LABEL || !OWNER_LABEL_RE.test(label)) return json({ error: `label must be printable text of at most ${MAX_OWNER_LABEL} characters` }, 400);
      return registry(env).fetch(`https://registry/owner-put?owner=${b.owner}&label=${encodeURIComponent(label)}`, { method: "POST" });
    }
    if (!isOwnerKey(ownerParam)) return json({ error: "owner must be a base64url raw Ed25519 public key (43 characters)" }, 400);
    return registry(env).fetch(`https://registry/owner-del?owner=${ownerParam}&confirm=${url.searchParams.get("confirm") === "1" ? "1" : "0"}`, { method: "POST" });
  } catch {
    return REGISTRY_DOWN();
  }
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/" || url.pathname === "/status") {
      if (req.method !== "GET" && req.method !== "HEAD") return json({ error: "method not allowed" }, 405, { allow: "GET, HEAD" });
      if (url.pathname === "/") return json({ service: "prime-witness" });
      return registry(env).fetch("https://registry/status");
    }
    const o = /^\/owners(?:\/([^/]+))?$/.exec(url.pathname);
    if (o) return ownersRoute(req, env, url, o[1], Date.now());
    const m = /^\/w\/([^/]+)(\/remove)?$/.exec(url.pathname);
    if (!m) return json({ error: "not found" }, 404);
    const fleetKey = m[1]!;
    const removing = m[2] !== undefined;
    if (!FLEET_KEY_RE.test(fleetKey)) return json({ error: "fleetKey must be base64url(sha256(genesis entry)), 43 characters" }, 400);
    const allowedMethods = removing ? "POST" : "GET, POST";
    if (!allowedMethods.split(", ").includes(req.method)) return json({ error: "method not allowed" }, 405, { allow: allowedMethods });

    const now = Date.now();
    const admission = await admit(req, env, now);
    if (admission === "limited") return json({ error: "too many requests" }, 429, { "retry-after": "60" });

    const fleet = () => env.WITNESS.get(env.WITNESS.idFromName(fleetKey));
    const known = async (): Promise<boolean> => {
      if (isKnownHere(fleetKey, now)) return true;
      const yes = ((await (await registry(env).fetch(`https://registry/has?key=${fleetKey}`)).json()) as { known: boolean }).known;
      if (yes) rememberKnown(fleetKey, now);
      return yes;
    };

    if (req.method === "GET") {
      if (!(await known())) return json({ error: "no such fleet" }, 404);
      const listed = await fleet().fetch("https://witness/list");
      if (listed.status === 404) forgetKnown(fleetKey); // deleted since this isolate was told of it
      return listed;
    }

    const text = await readCapped(req, MAX_BODY_BYTES);
    if (text === null) return json({ error: `body over ${MAX_BODY_BYTES} bytes` }, 413);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return json({ error: "body is not JSON" }, 400);
    }

    if (removing) {
      const checked = await checkRemoval(body, fleetKey);
      if (!checked.ok) return json({ error: checked.error }, 401);
      if (!(await known())) return json({ error: "no such fleet" }, 404);
      const removed = await fleet().fetch("https://witness/remove", { method: "POST", body: JSON.stringify(checked.removal) });
      if (removed.status === 404) forgetKnown(fleetKey);
      return removed;
    }

    const parsed = parseCheckpoint(body, now);
    if (!parsed.ok) return json({ error: parsed.error }, 400);
    const c = parsed.value;
    if (c.cp[1] !== fleetKey) return json({ error: "checkpoint is signed for another fleetKey" }, 400);
    if (!(await checkpointSigned(c))) return json({ error: "signature does not verify" }, 401);
    let proof: ProofResult | null = null;
    if (c.proof) {
      const checked = await checkProof(c, fleetKey);
      if (!checked.ok) return json({ error: checked.error }, checked.status ?? 401);
      proof = checked.result;
    }

    let admittedVia: AdmittedVia | undefined; // what the registry decided for a fleet it has just let in
    if (!(await known())) {
      if (proof?.kind !== "owner") return json({ error: "a fleet's first checkpoint must carry the owner's roster proof (proof.genesis, proof.entry, proof.sig)", reason: PROOF_REQUIRED }, 400);
      // A fleet costs the witness an object and a registry row: with the limiter binding down, do not make one.
      if (admission === "degraded") return json({ error: "rate limiter unavailable; try again" }, 503, { "retry-after": "30" });
      const ip = limiterKey(req.headers.get("cf-connecting-ip") ?? "unknown");
      // The registry knows all three ways an owner is let in (listed, registered, the unlisted quota) and refuses with 403 when none fits.
      let made: Response;
      try {
        made = await registry(env).fetch(`https://registry/admit?key=${fleetKey}&ip=${encodeURIComponent(ip)}&owner=${proof.owner}`, { method: "POST" });
      } catch {
        return REGISTRY_DOWN();
      }
      if (!made.ok) return made;
      const via = ((await made.json()) as { via?: unknown }).via;
      if (isAdmittedVia(via)) admittedVia = via;
      rememberKnown(fleetKey, now);
    }
    const stored = await fleet().fetch("https://witness/store", { method: "POST", body: JSON.stringify({ checkpoint: { cp: c.cp, sig: c.sig, spub: c.spub }, proof, via: admittedVia }) });
    if (stored.status === 400 || stored.status === 403) forgetKnown(fleetKey); // the fleet is not what this isolate was told
    return stored;
  },
};

// ---- the registry: which fleets exist -----------------------------------

export class WitnessRegistry implements DurableObject {
  private readonly sql: SqlStorage;
  private readonly max: number;
  private readonly createsPerHour: number;

  constructor(state: DurableObjectState, private readonly env: Env) {
    this.sql = state.storage.sql;
    this.max = Math.max(1, Number(env.MAX_FLEETS) || DEFAULT_MAX_FLEETS);
    this.createsPerHour = Math.max(1, Number(env.FLEET_CREATES_PER_HOUR) || DEFAULT_CREATES_PER_HOUR);
    this.sql.exec("CREATE TABLE IF NOT EXISTS fleets (key TEXT PRIMARY KEY, at INTEGER NOT NULL)");
    // How each fleet's owner was let in ("static", "registry", "unlisted") and who it is: what the quotas and DELETE /owners count.
    ensureColumn(this.sql, "fleets", "kind", "TEXT NOT NULL DEFAULT 'static'");
    ensureColumn(this.sql, "fleets", "owner", "TEXT");
    this.sql.exec("CREATE TABLE IF NOT EXISTS owners (owner TEXT PRIMARY KEY, label TEXT NOT NULL, at INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS refusals (id INTEGER PRIMARY KEY CHECK (id = 1), n INTEGER NOT NULL, last INTEGER NOT NULL)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS creations (k TEXT PRIMARY KEY, n INTEGER NOT NULL, since INTEGER NOT NULL)");
    // A counter of its own, so that unlisted owners cannot use up the addresses' allowance of listed ones.
    this.sql.exec("CREATE TABLE IF NOT EXISTS creations_unlisted (k TEXT PRIMARY KEY, n INTEGER NOT NULL, since INTEGER NOT NULL)");
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const key = url.searchParams.get("key") ?? "";
    const owner = url.searchParams.get("owner") ?? "";
    switch (url.pathname) {
      case "/has":
        return json({ known: this.has(key) });
      case "/owner":
        return json({ registered: this.registered(owner) });
      case "/owner-put": {
        const label = url.searchParams.get("label") ?? "";
        const exists = this.registered(owner);
        if (!exists && this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM owners").one().n >= MAX_OWNERS) return json({ error: `the witness registers at most ${MAX_OWNERS} owners` }, 507);
        this.sql.exec("INSERT INTO owners (owner, label, at) VALUES (?, ?, ?) ON CONFLICT (owner) DO UPDATE SET label = excluded.label", owner, label, Date.now());
        return json({ ok: true, owner, created: !exists });
      }
      case "/owner-del": {
        // The fleets that go at their next daily alarm: those admitted through this owner's registration.
        const fleets = this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM fleets WHERE kind = 'registry' AND owner = ?", owner).one().n;
        if (url.searchParams.get("confirm") !== "1") {
          return json({ error: `this deletes ${fleets} fleet(s) of this owner at their next daily alarm; repeat with ?confirm=1 to do it`, fleets }, 400);
        }
        const removed = this.registered(owner);
        this.sql.exec("DELETE FROM owners WHERE owner = ?", owner);
        return json({ ok: true, removed, fleets });
      }
      case "/admit": {
        if (this.has(key)) return json({ ok: true, created: false });
        const now = Date.now();
        // `force` is a fleet object telling the registry about a fleet it already holds: never refused.
        if (url.searchParams.get("force") === "1") {
          const via = url.searchParams.get("via");
          this.sql.exec("INSERT INTO fleets (key, at, kind, owner) VALUES (?, ?, ?, ?)", key, now, isAdmittedVia(via) ? via : "static", owner || null);
          return json({ ok: true, created: true });
        }
        if (!isOwnerKey(owner)) return json({ error: "owner is required" }, 400);
        const via = admissionVia(this.env, owner, this.registered(owner));
        if (!via) return json({ error: "this witness holds only the fleets of the owners it is set up for" }, 403);
        const ip = url.searchParams.get("ip") ?? "unknown";
        if (via === "unlisted") {
          const n = this.countKind(true);
          if (n >= unlistedMax(this.env)) return this.refuse(`${n} unlisted fleets held (limit ${unlistedMax(this.env)})`, "the witness holds the most fleets of unlisted owners it will", 507);
          const perHour = Math.max(1, Number(this.env.UNLISTED_CREATES_PER_HOUR) || DEFAULT_UNLISTED_CREATES_PER_HOUR);
          if (!this.takeCreation("creations_unlisted", ip, now, perHour)) return this.refuse("unlisted-owner creation quota of one address used", "too many fleets created from this address; try again later", 429);
        } else {
          const n = this.countKind(false);
          if (n >= this.max) return this.refuse(`${n} fleets held (limit ${this.max})`, "the witness holds the most fleets it will", 507);
          if (!this.takeCreation("creations", ip, now, this.createsPerHour)) return this.refuse("creation quota of one address used", "too many fleets created from this address; try again later", 429);
        }
        this.sql.exec("INSERT INTO fleets (key, at, kind, owner) VALUES (?, ?, ?, ?)", key, now, via, owner);
        return json({ ok: true, created: true, via });
      }
      case "/drop":
        this.sql.exec("DELETE FROM fleets WHERE key = ?", key);
        return json({ ok: true });
      case "/status": {
        const r = this.sql.exec<{ n: number; last: number }>("SELECT n, last FROM refusals").toArray()[0];
        return json({
          fleets: this.countKind(false),
          max: this.max,
          unlisted: this.countKind(true),
          unlistedMax: unlistedMax(this.env),
          owners: this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM owners").one().n,
          refused: r?.n ?? 0,
          lastRefusedAt: r?.last ?? null,
        });
      }
      default:
        return json({ error: "not found" }, 404);
    }
  }

  private has(key: string): boolean {
    return this.sql.exec("SELECT 1 FROM fleets WHERE key = ?", key).toArray().length > 0;
  }

  private registered(owner: string): boolean {
    return this.sql.exec("SELECT 1 FROM owners WHERE owner = ?", owner).toArray().length > 0;
  }

  /** Fleets of unlisted owners (true) or of every other owner (false). */
  private countKind(unlisted: boolean): number {
    return this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM fleets WHERE kind ${unlisted ? "=" : "!="} 'unlisted'`).one().n;
  }

  private refuse(why: string, message: string, status: number): Response {
    this.sql.exec("INSERT INTO refusals (id, n, last) VALUES (1, 1, ?) ON CONFLICT (id) DO UPDATE SET n = n + 1, last = excluded.last", Date.now());
    // The line to alert on: the witness is turning fleets away.
    console.warn(`prime-witness: refusing a new fleet: ${why}`);
    return json({ error: message }, status, status === 429 ? { "retry-after": "3600" } : {});
  }

  // One address (a /64 for IPv6) may create `perHour` fleets an hour. The table of addresses is
  // bounded: expired rows go first, and a full table of live ones refuses creation (fails closed).
  // `table` is one of this class's own two, never input.
  private takeCreation(table: "creations" | "creations_unlisted", ip: string, now: number, perHour: number): boolean {
    this.sql.exec(`DELETE FROM ${table} WHERE since < ?`, now - 3600_000);
    const row = this.sql.exec<{ n: number }>(`SELECT n FROM ${table} WHERE k = ?`, ip).toArray()[0];
    if (row) {
      if (row.n >= perHour) return false;
      this.sql.exec(`UPDATE ${table} SET n = n + 1 WHERE k = ?`, ip);
      return true;
    }
    if (this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).one().n >= MAX_CREATE_TRACK) return false;
    this.sql.exec(`INSERT INTO ${table} (k, n, since) VALUES (?, 1, ?)`, ip, now);
    return true;
  }
}

// ---- one fleet ----------------------------------------------------------

interface Row extends Record<string, SqlStorageValue> {
  spub: string;
  hash: string;
  seq: number;
  cp: string;
  sig: string;
  tier: Tier;
  at: number;
  touched: number;
}
interface Device extends Record<string, SqlStorageValue> {
  device: string;
  /** The roster position of the entry that set the slot. For a claim record it is the claimer's own choice, so it orders nothing. */
  n: number;
  spub: string | null;
  removed: number;
  /** What made the record: the owner's add/rotate, a claim (form 3: an invite key's, never owner-signed), or a member's rotate-self. */
  kind: "owner" | "claim" | "rotate";
  /** The highest n of any owner-signed entry seen for the device; null while the slot is a claim and no owner entry has been seen. */
  owner_n: number | null;
}

/** The fleet an object holds: its genesis owner, and how that owner was let in. */
interface Held {
  owner: string;
  via: AdmittedVia;
}

/** The n an owner-signed entry must beat to take (or remove) this device's slot. A claim's own n orders nothing. */
const ownerFloor = (d: Device | undefined): number | null => (!d ? null : d.kind === "claim" ? d.owner_n : d.n);

export class WitnessDO implements DurableObject {
  private readonly sql: SqlStorage;

  private migrated = false;

  constructor(private readonly state: DurableObjectState, private readonly env: Env) {
    this.sql = state.storage.sql;
  }

  // Tables are made when something is first stored, so an object that is only asked about (or that a
  // deletion emptied) holds nothing for the alarm to clean up.
  private init(): void {
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS meta (id INTEGER PRIMARY KEY CHECK (id = 1), fleet TEXT NOT NULL, inc TEXT NOT NULL, owner TEXT NOT NULL, key TEXT NOT NULL, admitted_via TEXT NOT NULL DEFAULT 'static')",
    );
    // One row per device the owner's roster named: its current key and the roster position `n` of the entry that set it.
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS devices (device TEXT PRIMARY KEY, n INTEGER NOT NULL, spub TEXT, removed INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT 'owner', owner_n INTEGER)",
    );
    // Each invite key may make one slot here, ever (form 3).
    this.sql.exec("CREATE TABLE IF NOT EXISTS invites (pub TEXT PRIMARY KEY, device TEXT NOT NULL, spub TEXT NOT NULL)");
    this.sql.exec(
      `CREATE TABLE IF NOT EXISTS cps (
         spub TEXT NOT NULL, hash TEXT NOT NULL, seq INTEGER NOT NULL, cp TEXT NOT NULL, sig TEXT NOT NULL,
         tier TEXT NOT NULL, at INTEGER NOT NULL, touched INTEGER NOT NULL,
         PRIMARY KEY (spub, hash)
       )`,
    );
    // Keys the roster replaced or removed: they never post again unless the owner adds them back.
    this.sql.exec("CREATE TABLE IF NOT EXISTS retired (spub TEXT PRIMARY KEY, at INTEGER NOT NULL)");
  }

  // An object made before these columns existed gets them when it is next used.
  private migrate(): void {
    if (this.migrated) return;
    ensureColumn(this.sql, "meta", "admitted_via", "TEXT NOT NULL DEFAULT 'static'");
    ensureColumn(this.sql, "devices", "kind", "TEXT NOT NULL DEFAULT 'owner'");
    ensureColumn(this.sql, "devices", "owner_n", "INTEGER");
    this.sql.exec("CREATE TABLE IF NOT EXISTS invites (pub TEXT PRIMARY KEY, device TEXT NOT NULL, spub TEXT NOT NULL)");
    this.migrated = true;
  }

  /** The genesis owner of a fleet this object holds (and how it was let in), if it holds one. */
  private held(): Held | undefined {
    if (this.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'meta'").toArray().length === 0) return undefined;
    this.migrate();
    const r = this.sql.exec<{ owner: string; via: string }>("SELECT owner, admitted_via AS via FROM meta").toArray()[0];
    return r && { owner: r.owner, via: isAdmittedVia(r.via) ? r.via : "static" };
  }

  /**
   * Whether this witness still holds the fleets of this owner, by the way it let the owner in. One owner set for
   * every site: OWNER_KEYS, the owners table and the unlisted quota, never OWNER_KEYS alone. Fleets let in
   * through the registry or the quota are not asked again on reads and posts (`recheck` is for the daily alarm,
   * which asks the registry about the registered ones); a fleet let in by OWNER_KEYS whose owner left it is
   * kept only if the owners table lists the owner. Throws RegistryError when the registry cannot say: that is not "no".
   */
  private async allowed(h: Held, recheck: boolean): Promise<boolean> {
    if (staticOwner(this.env, h.owner)) return true;
    if (h.via === "unlisted") return true; // the quota's own idle rule (the yearly one) applies
    if (h.via === "registry" && !recheck) return true;
    return registryHasOwner(this.env, h.owner);
  }

  async fetch(req: Request): Promise<Response> {
    const path = new URL(req.url).pathname;
    if (path === "/list" || path === "/remove") {
      // Not held, or held for an owner this witness no longer serves: as if it were not here.
      const h = this.held();
      if (!h) return json({ error: "no such fleet" }, 404);
      try {
        if (!(await this.allowed(h, false))) return json({ error: "no such fleet" }, 404);
      } catch {
        return REGISTRY_DOWN(); // the registry not answering is not "no such fleet"
      }
    }
    if (path === "/list") return this.list();
    if (req.method === "POST" && path === "/store") {
      let raw: unknown;
      try {
        raw = JSON.parse(await req.text());
      } catch {
        return json({ error: "body is not JSON" }, 400);
      }
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return json({ error: "body must be an object" }, 400);
      const { checkpoint, proof, via: hint } = raw as { checkpoint: Checkpoint; proof: ProofResult | null; via?: unknown };
      if (!checkpoint || typeof checkpoint !== "object" || Array.isArray(checkpoint)) return json({ error: "checkpoint is required" }, 400);
      this.init();
      this.migrate();
      // Asked of the registry (if at all) before the decisions below, which must not await.
      // The Worker's hint is the way the registry just let this fleet in, so that the registry's count and the object's record agree.
      let via: AdmittedVia | null = isAdmittedVia(hint) ? hint : null;
      try {
        const h = this.held();
        if (h) {
          if (!(await this.allowed(h, false))) return json({ error: "this witness no longer holds the fleets of this owner" }, 403);
        } else if (proof?.kind === "owner" && !via) {
          via = admissionVia(this.env, proof.owner, staticOwner(this.env, proof.owner) ? false : await registryHasOwner(this.env, proof.owner));
          if (!via) return json({ error: "this witness holds only the fleets of the owners it is set up for" }, 403);
        }
      } catch {
        return REGISTRY_DOWN();
      }
      return this.store(checkpoint, proof, via);
    }
    if (req.method === "POST" && path === "/remove") {
      let raw: unknown;
      try {
        raw = JSON.parse(await req.text());
      } catch {
        return json({ error: "body is not JSON" }, 400);
      }
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return json({ error: "body must be an object" }, 400);
      return this.remove(raw as Removal);
    }
    return json({ error: "not found" }, 404);
  }

  private list(): Response {
    const rows = this.sql.exec<Row>("SELECT * FROM cps ORDER BY touched DESC").toArray();
    return json({
      v: 2,
      now: Date.now(),
      checkpoints: rows.map((r) => ({ cp: JSON.parse(r.cp) as Checkpoint["cp"], sig: r.sig, spub: r.spub, tier: r.tier, at: r.at })),
    });
  }

  private device(device: string): Device | undefined {
    return this.sql.exec<Device>("SELECT * FROM devices WHERE device = ?", device).toArray()[0];
  }
  private liveDeviceOf(spub: string): Device | undefined {
    return this.sql.exec<Device>("SELECT * FROM devices WHERE spub = ? AND removed = 0", spub).toArray()[0];
  }
  private tierOf(spub: string): Tier | undefined {
    return this.sql.exec<{ tier: Tier }>("SELECT tier FROM cps WHERE spub = ? LIMIT 1", spub).toArray()[0]?.tier;
  }

  // A key that no longer holds its device's slot keeps its newest checkpoint as history, outside every count, and posts no more.
  private retire(spub: string): void {
    this.sql.exec("INSERT OR REPLACE INTO retired (spub, at) VALUES (?, ?)", spub, Date.now());
    this.sql.exec("DELETE FROM retired WHERE spub NOT IN (SELECT spub FROM retired ORDER BY at DESC LIMIT ?)", MAX_RETIRED);
    this.sql.exec("UPDATE cps SET tier = 'retired' WHERE spub = ?", spub);
    this.sql.exec("DELETE FROM cps WHERE spub = ? AND touched NOT IN (SELECT MAX(touched) FROM cps WHERE spub = ?)", spub, spub);
  }

  // Everything verifiable without state was verified by the Worker; the decisions below read and write with
  // no await between them (but the one that ends a creation), so they are atomic.
  private async store(c: Checkpoint, proof: ProofResult | null, via: AdmittedVia | null): Promise<Response> {
    const now = Date.now();
    const [, fleetKey, fleet, inc, seq, hash] = c.cp;

    // ---- decide, changing nothing
    const meta = this.sql.exec<{ fleet: string; inc: string; owner: string }>("SELECT fleet, inc, owner FROM meta").toArray()[0];
    if (!meta) {
      if (proof?.kind !== "owner") return json({ error: "a fleet's first checkpoint must carry the owner's roster proof", reason: PROOF_REQUIRED }, 400);
      if (!via) return json({ error: "the fleet changed while this post was checked; try again" }, 503, { "retry-after": "5" }); // it was held a moment ago
    } else if (meta.fleet !== fleet || meta.inc !== inc) {
      return json({ error: "checkpoint is for another fleet or incarnation than this one" }, 400);
    }

    const stored = this.tierOf(c.spub);
    let tier: Tier = stored ?? "unproven";
    let takeDevice: { device: string; n: number; kind: Device["kind"]; ownerN: number | null } | null = null; // the device slot this checkpoint's proof sets to c.spub
    let displaced: string | null = null; // the key that held that slot
    let upgrade: { device: string; n: number } | null = null; // a claim record the owner has now vouched for with the same key
    let useInvite: string | null = null; // the invite this claim spends
    if (proof) {
      const dev = this.device(proof.device);
      const elsewhere = this.liveDeviceOf(c.spub);
      if (elsewhere && elsewhere.device !== proof.device) return json({ error: "this key already holds another device's slot" }, 409);
      if (proof.kind === "rotate") {
        const by = this.liveDeviceOf(proof.by);
        if (!by || by.device !== proof.device) return json({ error: "the key that signed the rotation does not hold this device's slot here" }, 409);
      }
      const current = dev && !dev.removed && dev.spub === c.spub;
      if (proof.kind === "claim") {
        // A claim only ever creates a slot: it never displaces a key, never supersedes a record, and each invite makes one.
        if (this.sql.exec("SELECT 1 FROM invites WHERE pub = ?", proof.invite).toArray().length > 0) return json({ error: "this invite has already been used here" }, 409);
        // A removed device that is invited back may make a slot, when the owner's invite came after the remove; a live record, or a
        // removal after the invite, blocks it. The invite's n is the owner's (signed), the claim's is not, so only the invite counts.
        const removedAt = dev?.removed ? dev.n : null; // a removed record's n is the remove's
        if (dev && removedAt === null) return json({ error: "this device has a slot; a claim only makes one" }, 409);
        if (dev && removedAt !== null && proof.inviteN <= removedAt) return json({ error: "this device was removed after this invite was made; a claim only makes a slot for a device that has none" }, 409);
        if (this.sql.exec("SELECT 1 FROM retired WHERE spub = ?", c.spub).toArray().length > 0) return json({ error: "this key was replaced or removed by a later roster entry; it posts no more" }, 409);
        if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM devices WHERE removed = 0").one().n >= MAX_DEVICES) {
          return json({ error: `this fleet already has the most devices the witness keeps (${MAX_DEVICES})`, tier: "proven" }, 507);
        }
        if (!dev && this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM devices").one().n >= MAX_DEVICE_RECORDS) {
          return json({ error: "this fleet already has the most device records the witness keeps" }, 507);
        }
        // Over a removed record the remove's n stays the floor: an owner entry from before it still cannot take the slot.
        takeDevice = { device: proof.device, n: proof.n, kind: "claim", ownerN: removedAt };
        useInvite = proof.invite;
      } else if (current) {
        // The owner vouches for the key a claim made: the record is the owner's from now on (a claim's n orders nothing).
        if (proof.kind === "owner" && dev.kind === "claim" && (dev.owner_n === null || proof.n > dev.owner_n)) upgrade = { device: dev.device, n: proof.n };
      } else {
        // An owner-signed proof must beat the last owner-signed n; a claim record has none, so it is beaten by any.
        const floor = proof.kind === "owner" ? ownerFloor(dev) : (dev?.n ?? null);
        if (dev && floor !== null && proof.n <= floor) return json({ error: "a later roster entry for this device has been seen; this proof is superseded" }, 409);
        if (!dev || dev.removed) {
          if (this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM devices WHERE removed = 0").one().n >= MAX_DEVICES) {
            return json({ error: `this fleet already has the most devices the witness keeps (${MAX_DEVICES})`, tier: "proven" }, 507);
          }
          if (!dev && this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM devices").one().n >= MAX_DEVICE_RECORDS) {
            return json({ error: "this fleet already has the most device records the witness keeps" }, 507);
          }
        }
        // A member's rotate-self leaves a claim record a claim, so that the owner still beats it with any proof.
        takeDevice = proof.kind === "owner"
          ? { device: proof.device, n: proof.n, kind: "owner", ownerN: proof.n }
          : { device: proof.device, n: proof.n, kind: dev?.kind === "claim" ? "claim" : "rotate", ownerN: dev?.owner_n ?? null };
        displaced = dev && !dev.removed ? dev.spub : null;
      }
      tier = "proven";
    } else if (stored === "retired" || this.sql.exec("SELECT 1 FROM retired WHERE spub = ?", c.spub).toArray().length > 0) {
      return json({ error: "this key was replaced or removed by a later roster entry; it posts no more" }, 409);
    }
    if (tier === "unproven" && stored !== "unproven") {
      if (this.sql.exec<{ n: number }>("SELECT COUNT(DISTINCT spub) AS n FROM cps WHERE tier = 'unproven'").one().n >= MAX_UNPROVEN) {
        return json({ error: `this fleet already has the most unproven signers the witness keeps (${MAX_UNPROVEN})`, tier }, 507);
      }
    }
    const newest = this.sql.exec<Row>("SELECT * FROM cps WHERE spub = ? ORDER BY touched DESC LIMIT 1", c.spub).toArray()[0];
    if (newest && seq < newest.seq) return json({ ok: true, stored: false, tier, reason: "older than this signer's newest" });
    const same = this.sql.exec<{ seq: number }>("SELECT seq FROM cps WHERE spub = ? AND hash = ?", c.spub, hash).toArray()[0];
    if (same && same.seq >= seq) return json({ ok: true, stored: false, tier, reason: "already held" });

    // ---- accepted: change
    if (!meta && proof?.kind === "owner") {
      this.sql.exec("INSERT INTO meta (id, fleet, inc, owner, key, admitted_via) VALUES (1, ?, ?, ?, ?, ?)", fleet, inc, proof.owner, fleetKey, via);
    }
    if (takeDevice) {
      if (displaced) this.retire(displaced);
      this.sql.exec(
        `INSERT INTO devices (device, n, spub, removed, kind, owner_n) VALUES (?, ?, ?, 0, ?, ?)
         ON CONFLICT (device) DO UPDATE SET n = excluded.n, spub = excluded.spub, removed = 0, kind = excluded.kind, owner_n = excluded.owner_n`,
        takeDevice.device, takeDevice.n, c.spub, takeDevice.kind, takeDevice.ownerN,
      );
      if (takeDevice.kind !== "claim") this.sql.exec("DELETE FROM retired WHERE spub = ?", c.spub); // the owner has added it back
    }
    if (upgrade) this.sql.exec("UPDATE devices SET kind = 'owner', n = ?, owner_n = ? WHERE device = ?", upgrade.n, upgrade.n, upgrade.device);
    if (useInvite) this.sql.exec("INSERT INTO invites (pub, device, spub) VALUES (?, ?, ?)", useInvite, proof!.device, c.spub);
    if (stored && stored !== tier) this.sql.exec("UPDATE cps SET tier = ? WHERE spub = ?", tier, c.spub);

    const touched = (this.sql.exec<{ m: number | null }>("SELECT MAX(touched) AS m FROM cps").one().m ?? 0) + 1;
    this.sql.exec(
      `INSERT INTO cps (spub, hash, seq, cp, sig, tier, at, touched) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (spub, hash) DO UPDATE SET seq = excluded.seq, cp = excluded.cp, sig = excluded.sig, tier = excluded.tier,
         at = excluded.at, touched = excluded.touched`,
      c.spub, hash, seq, JSON.stringify(c.cp), c.sig, tier, now, touched,
    );
    // History: a signer keeps its own latest rows, and a tier keeps the latest rows overall; every signer's newest always stays.
    const perSigner = tier === "proven" ? ROWS_PER_PROVEN_SIGNER : ROWS_PER_UNPROVEN_SIGNER;
    this.sql.exec("DELETE FROM cps WHERE spub = ? AND touched NOT IN (SELECT touched FROM cps WHERE spub = ? ORDER BY touched DESC LIMIT ?)", c.spub, c.spub, perSigner);
    const cap = tier === "proven" ? MAX_ROWS_PROVEN : MAX_ROWS_UNPROVEN;
    this.sql.exec(
      `DELETE FROM cps WHERE tier = ?
         AND touched NOT IN (SELECT MAX(touched) FROM cps WHERE tier = ? GROUP BY spub)
         AND touched NOT IN (SELECT touched FROM cps WHERE tier = ? ORDER BY touched DESC LIMIT ?)`,
      tier, tier, tier, cap,
    );
    if (!meta) {
      // a fleet this registry may not know (a stale answer here, or a race with a deletion): say so, never refused
      await this.state.storage.setAlarm(now + ALARM_EVERY_MS);
      await this.register();
    }
    return json({ ok: true, stored: true, tier });
  }

  // An owner-signed `remove` frees its device's slot; its key keeps its newest checkpoint as history and posts no more.
  private remove(r: Removal): Response {
    const dev = this.device(r.device);
    const floor = ownerFloor(dev);
    if (dev && floor !== null && r.n <= floor) return json({ ok: true, applied: false, reason: "a later roster entry for this device has been seen" });
    if (!dev && this.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM devices").one().n >= MAX_DEVICE_RECORDS) {
      return json({ error: "this fleet already has the most device records the witness keeps" }, 507);
    }
    if (dev?.spub) this.retire(dev.spub);
    this.sql.exec(
      "INSERT INTO devices (device, n, spub, removed, kind, owner_n) VALUES (?, ?, ?, 1, 'owner', ?) ON CONFLICT (device) DO UPDATE SET n = excluded.n, removed = 1, owner_n = excluded.owner_n",
      r.device, r.n, dev?.spub ?? null, r.n,
    );
    return json({ ok: true, applied: true });
  }

  private async register(): Promise<void> {
    const m = this.sql.exec<{ key: string; owner: string; via: string }>("SELECT key, owner, admitted_via AS via FROM meta").toArray()[0];
    if (m) await registry(this.env).fetch(`https://registry/admit?key=${m.key}&force=1&owner=${m.owner}&via=${m.via}`, { method: "POST" });
  }

  // Daily: unproven and replaced signers with nothing new for 30 days go; a fleet with nothing new for a year, or
  // none left, is deleted and forgotten by the registry. The registry is told after the delete, and if a post made
  // the fleet again in between, it is told about that fleet again.
  async alarm(): Promise<void> {
    const now = Date.now();
    const h = this.held();
    if (!h) return; // nothing held: nothing to clean, and no alarm to set
    this.sql.exec("DELETE FROM cps WHERE tier IN ('unproven', 'retired') AND at < ?", now - UNPROVEN_IDLE_MS);
    const last = this.sql.exec<{ m: number | null }>("SELECT MAX(at) AS m FROM cps").one().m;
    // Only an explicit "this owner is not listed anywhere" deletes a fleet: a registry that errors, times out or
    // answers oddly leaves it for tomorrow's alarm.
    let allowed = true;
    try {
      allowed = await this.allowed(h, true);
    } catch (e) {
      console.warn(`prime-witness: owner registry unavailable at the daily alarm; keeping the fleet: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!allowed || last === null || last < now - FLEET_IDLE_MS) {
      const key = this.sql.exec<{ key: string }>("SELECT key FROM meta").toArray()[0]?.key;
      await this.state.storage.deleteAll();
      if (key) await this.env.REGISTRY.get(this.env.REGISTRY.idFromName("fleets")).fetch(`https://registry/drop?key=${key}`, { method: "POST" });
      if (this.held() !== undefined) {
        await this.register();
        await this.state.storage.setAlarm(Date.now() + ALARM_EVERY_MS);
      }
      return;
    }
    await this.state.storage.setAlarm(now + ALARM_EVERY_MS);
  }
}
