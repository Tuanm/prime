// What `prime fleets status` says of the fleet's lease: who holds it, whether the gateway has a live link to the holder and since when
// it has not, and how the lease came to be where it is (the last change of hands and why). The fleet says it (`lease` in the
// answer of `/me?lease=1`); this only reads it.

/** The lease as the gateway puts it in the member's standing. */
export interface LeaseView {
  /** The holder, by name; null when nobody holds the lease. */
  holder: string | null;
  holderIsYou?: boolean;
  epoch?: number;
  /** When the lease was granted (ms). */
  since?: number;
  /** Whether the gateway has a live link to the holder right now. */
  linkUp?: boolean;
  /** When the gateway first found the holder's link down; null when it is down and no one has stamped when. */
  linkDownSince?: number | null;
  move?: { at: number; reason: string; from?: string; to?: string };
}

/** The reasons the lease moves, as they are said. */
const MOVE_REASONS: Record<string, string> = {
  "holder-offline": "the holder's link to the gateway stayed down",
  released: "the holder gave it up",
  expired: "the holder stopped renewing and it ran out",
  vacated: "the operator or the gateway took it from the holder",
  left: "the holder left the fleet or became a viewer",
};

function clock(ms: number): string {
  return new Date(ms).toISOString().replace("T", " ").replace(/\.\d+Z$/, "Z");
}

function ago(ms: number, now: number): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 90) return s + " s";
  if (s < 5400) return Math.round(s / 60) + " min";
  return Math.round(s / 3600) + " h";
}

/** True for what the gateway sends; anything else is not a lease view and says nothing. */
export function readLeaseView(raw: unknown): LeaseView | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  if (r.holder !== null && typeof r.holder !== "string") return undefined;
  const move = r.move as Record<string, unknown> | undefined;
  return {
    holder: r.holder as string | null,
    ...(typeof r.holderIsYou === "boolean" ? { holderIsYou: r.holderIsYou } : {}),
    ...(typeof r.epoch === "number" ? { epoch: r.epoch } : {}),
    ...(typeof r.since === "number" ? { since: r.since } : {}),
    ...(typeof r.linkUp === "boolean" ? { linkUp: r.linkUp } : {}),
    ...(typeof r.linkDownSince === "number" || r.linkDownSince === null ? { linkDownSince: r.linkDownSince as number | null } : {}),
    ...(move && typeof move.at === "number" && typeof move.reason === "string"
      ? { move: { at: move.at, reason: move.reason, ...(typeof move.from === "string" ? { from: move.from } : {}), ...(typeof move.to === "string" ? { to: move.to } : {}) } }
      : {}),
  };
}

/** The lines `prime fleets status` prints for the lease, the first of them about the holder and its link. */
export function leaseLines(lease: LeaseView, now: number = Date.now()): string[] {
  const out: string[] = [];
  if (lease.holder === null) out.push("lease: nobody holds it right now");
  else {
    const who = lease.holder + (lease.holderIsYou ? " (this device)" : "");
    let link = "";
    if (lease.linkUp === true) link = "link up";
    else if (lease.linkUp === false) {
      link = typeof lease.linkDownSince === "number" ? "LINK DOWN since " + clock(lease.linkDownSince) + " (" + ago(lease.linkDownSince, now) + ")" : "LINK DOWN (not connected to the gateway now)";
    }
    out.push("lease: held by " + who + (link ? ", " + link : "") + (lease.since !== undefined ? ", since " + clock(lease.since) : "") + (lease.epoch !== undefined ? " (epoch " + lease.epoch + ")" : ""));
  }
  if (lease.move) {
    const why = MOVE_REASONS[lease.move.reason] ?? lease.move.reason;
    out.push("  last move: " + clock(lease.move.at) + ", " + lease.move.reason + " (" + why + ")" + (lease.move.from ? ", from " + lease.move.from : "") + (lease.move.to ? " to " + lease.move.to : ""));
  }
  return out;
}
