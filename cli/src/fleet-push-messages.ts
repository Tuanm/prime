// What a person is told when a push does not go through: one plain sentence for each code the gateway or the primary can answer with
// (design §2.8.1, §2.9.1, §7), and whether the caller tries again.

import { PushGatewayError, PushTransportError } from "./push/gateway.ts";
import { UrlRefused } from "./push/urls.ts";

/** A push that stopped. `code` is the word the gateway or the primary used, or one of this caller's own. */
export class PushError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly hint?: string,
    readonly detail?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "PushError";
  }

  /** Set when the push can be carried on (it was cut short, or the primary holds it): the id to resume it with. */
  pushId?: string;
  /** Set when a verified answer of the primary ended the push for good (a refusal, an abort): nothing is left to resume. */
  final = false;
}

const list = (v: unknown, max = 8): string => {
  const items = Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  if (items.length === 0) return "";
  return items.slice(0, max).join(", ") + (items.length > max ? ` and ${items.length - max} more` : "");
};

/** The refusal a primary signed (`status: refused`, or the `code` of another status): the sentence, and the hint, if any. */
export function describeRefusal(code: string, body: Record<string, unknown>, member: string, fleet: string): { message: string; hint?: string } {
  const paths = list(body.paths);
  switch (code) {
    case "push-unavailable":
      return { message: `the fleet agent on ${member} does not support push, or is not running`, hint: `prime update on ${member}` };
    case "busy": {
      const after = typeof body.retryAfterMs === "number" ? Math.ceil(body.retryAfterMs / 1000) : undefined;
      return { message: `${member} is busy with other pushes`, hint: after !== undefined ? `A place frees up in about ${after < 90 ? after + " seconds" : Math.round(after / 60) + " minutes"}: try again then.` : "Try again in a moment." };
    }
    case "not-primary":
      return { message: `${member} is not the fleet's primary any more`, hint: "Run the push again." };
    case "expired":
      return { message: "the push expired before it was applied", hint: `The clocks of this machine and ${member} should agree to within a few minutes.` };
    case "replayed":
      return { message: "this push's id was used before and has expired", hint: "Run the push again." };
    case "bad-signature":
      return { message: `${member} does not accept this push's signature` };
    case "not-a-caller":
      return { message: `this machine's caller key is not a caller of ${fleet} on ${member}`, hint: `The owner adds it: prime fleets roster add-caller ${fleet} --key <this machine's caller key>` };
    case "wrong-fleet":
      return { message: `${member} says this push is for another fleet or another incarnation of it`, hint: "Check the fleet name; if the fleet was recreated, pin its owner again." };
    case "roster-stale":
      return { message: `${member}'s copy of the fleet's roster does not match this machine's`, hint: "Wait half a minute for the members to catch up, and run the push again." };
    case "not-wrapped-for-me":
      return { message: `the push was not sealed for ${member}'s key (a member joined or changed its key)`, hint: "Run the push again." };
    case "conflict":
      return { message: `files on the fleet changed since the plan${paths ? ": " + paths : ""}`, hint: "Run the push again to see them, or pass --force to overwrite them." };
    case "invalid-path":
      return { message: `${member} refused a path of the push as unsafe or not allowed` };
    case "limits": {
      const reason = typeof body.reason === "string" ? body.reason : "the push is over one of the fleet's limits";
      return { message: reason };
    }
    case "snapshot-too-big": {
      const p = body.projected as { wholeBytes?: number; limit?: number } | undefined;
      const sizes = p && typeof p.wholeBytes === "number" && typeof p.limit === "number" ? ` (about ${mib(p.wholeBytes)} of ${mib(p.limit)})` : "";
      return { message: `this push would make the fleet's snapshot too big${sizes}`, hint: "Push less, or leave out what the fleet does not need." };
    }
    case "ignored-after-write":
      return { message: `the fleet's ignore rules would leave out files the push wrote${paths ? ": " + paths : ""}; they were put back`, hint: "Push files the fleet does not ignore." };
    case "secret-kept":
      return { message: `files that look like secrets would be kept out of the fleet${paths ? ": " + paths : ""}; nothing was changed`, hint: `The fleet's operator can allow them: prime fleets secrets allow ${fleet} --space <name> <path>` };
    case "tree-changed-outside-push":
      return { message: `the push would make the fleet newly ignore files outside it${paths ? ": " + paths : ""} (a pushed .gitignore); nothing was changed` };
    case "no-space":
      return { message: `${member} has not enough free disk space for this push` };
    case "chunk-missing":
      return { message: `${member} could not fetch part of the push from the gateway` };
    case "chunk-corrupt":
      return { message: `${member} found part of the push damaged in transit` };
    case "ledger-full":
      return { message: "the fleet has too many recent pushes", hint: "It keeps 256 for a day: try again later." };
    case "ledger-broken":
      return { message: `${member}'s record of recent pushes was lost, so pushes made just before then are refused`, hint: "It clears by itself within a day: try again later." };
    case "pushid-reused":
      return { message: "this push's id was used for different content" };
    case "host-write-anomaly":
      return { message: `${member} found its work directory changing under the push; nothing was purged`, hint: `Look at ${member} before pushing again: prime fleets status ${fleet}` };
    case "unresolved":
      return { message: `${member} cannot tell yet whether the snapshot was published` };
    case "invalid-entry":
      return { message: `${member} found an entry in its record of pushes that it cannot read` };
    case "anomaly":
      return { message: `${member} found its work directory changing under the push; nothing was purged`, hint: `Look at ${member} before pushing again: prime fleets status ${fleet}` };
    case "staging-cross-fs":
      return { message: `${member} cannot stage a push on the disk its work directory is on`, hint: `The push needs its staging on the same filesystem as the work dir: look at the mounts of ${member}'s space` };
    case "clock-skew": {
      // The primary says what its clock reads; this machine says what its own does, so the person can see which is ahead.
      const theirs = typeof body.memberNow === "number" ? new Date(body.memberNow).toISOString() : "unknown";
      const mine = typeof body.createdAt === "number" ? new Date(body.createdAt).toISOString() : new Date().toISOString();
      return { message: `the clocks of this machine and ${member} differ by more than 10 minutes (this machine: ${mine}, ${member}: ${theirs})`, hint: "Set the time of the machine that is ahead (NTP), and push again." };
    }
    case "bad-doc":
      return { message: `${member} could not read the push's documents` };
    case "internal":
      return { message: `${member} failed to apply the push` };
    case "push-waiting":
      return { message: `${member} has another push written that waits to be published, so this one waits`, hint: `If it stays so, ${member} is holding that push: prime fleets status ${fleet}` };
    case "ledger-unknown":
    case "ignore-unavailable":
    case "download-failed":
    case "fenced":
    case "head-moved":
      return { message: `${member} could not finish the push just now (${code})`, hint: "Run the push again." };
    default:
      return { message: `${member} refused the push (${code})` };
  }
}

/** A push the primary has written and holds: not published, and it is not for this machine to undo. */
export function describeHeld(code: string, member: string, fleet: string): { message: string; hint?: string } {
  const why =
    code === "ledger-full"
      ? "its record of recent pushes is full"
      : code === "unresolved"
        ? "it cannot tell yet whether a snapshot was published"
        : code === "invalid-entry"
          ? "an entry in its record of pushes cannot be read"
          : code;
  return { message: `the push is not published: ${member} is holding it (${why})`, hint: `The fleet moves to another member if ${member} stays stuck. See: prime fleets status ${fleet}` };
}

function mib(n: number): string {
  return (n / (1024 * 1024)).toFixed(0) + " MiB";
}

/** A failure of the gateway's push routes, or of the store behind a URL it gave. */
export function describeGateway(err: PushGatewayError, fleet: string): PushError {
  if (err.oldGateway) return new PushError("gateway-no-push", "the gateway does not support push yet", "Ask its operator to deploy a release with fleet push.");
  const detail = (err.detail && typeof err.detail === "object" ? err.detail : {}) as Record<string, unknown>;
  switch (err.code) {
    case "push-off":
      return new PushError(err.code, "push is turned off on this gateway");
    case "members-lack-cap": {
      const members = Array.isArray(detail.members) ? detail.members.filter((m): m is string => typeof m === "string") : [];
      const named = members.length > 0 ? members.map((m) => `${m} does not offer push yet (it may still be starting: wait a minute and run the push again), or it runs a prime without push (prime update on ${m}, or remove it from the fleet)`).join("; ") : "a member does not offer push yet (it may still be starting: wait a minute and run the push again), or it runs a prime without push: upgrade it or remove it from the fleet";
      return new PushError(err.code, named, undefined, { members });
    }
    case "not-a-caller":
      // The key is in the roster but the gateway holds no device of this machine for it (the device was wiped): the owner has nothing to add, a join does.
      if (/does not belong to the device/i.test(err.message)) {
        return new PushError(
          err.code,
          `this machine's caller key is not a live caller of ${fleet}: it is in the roster, but no device of this machine is registered for it any more`,
          `Join again with a new caller code from the owner (prime fleets invite ${fleet} --caller, then here: prime fleets join --code -): the join makes this machine a new caller key and a device for it.`,
        );
      }
      return new PushError(err.code, `this machine's caller key is not a live caller of ${fleet}`, `The owner adds it: prime fleets roster add-caller ${fleet} --key <this machine's caller key>`);
    case "bad-push-sig":
      return new PushError(err.code, "the gateway did not accept this machine's push signature", /skew|clock/i.test(err.message) ? "This machine's clock is off by more than five minutes: set it right and run the push again." : "If this machine's clock is right, the caller key may have been removed from the fleet.");
    case "viewer":
      return new PushError(err.code, "a viewer of the fleet cannot push");
    case "paused":
      return new PushError(err.code, "the fleet is paused", "Resume it in the admin page, then run the push again.");
    case "rate-limited":
      return new PushError(err.code, "the gateway is limiting this machine's requests", err.retryAfterS ? `Try again in ${err.retryAfterS} seconds.` : "Try again in a minute.");
    case "unauthorized":
      return new PushError(err.code, "the gateway does not accept this machine's device credential", "prime devices connect <device-id> --token <token>");
    case "payment-required":
      return new PushError(err.code, "the fleet's monthly budget on the gateway is spent");
    case "budget":
      return new PushError(err.code, "the gateway's storage budget is spent");
    case "blocked":
      return new PushError(err.code, "the gateway has blocked this machine's address");
    case "pepper-missing":
      return new PushError(err.code, "the gateway is misconfigured (no token pepper): tell its operator");
    case "bucket-unavailable":
      return new PushError(err.code, "the gateway's push storage is not available", "Try again later; if it stays, its operator has to bind the bucket.");
    case "fleet-unreachable":
      return new PushError(err.code, "the gateway could not reach the fleet", "Try again in a moment.");
    case "gateway-error":
      return new PushError(err.code, "the gateway failed", "Try again in a moment.");
    case "body-too-big":
    case "too-many-items":
    case "object-too-big":
      return new PushError(err.code, "the gateway refused a request as too big (" + err.code + ")");
    case "body-mismatch":
      return new PushError(err.code, "the gateway received an object that was not the one sent");
    case "invalid-id":
      return new PushError(err.code, "the gateway does not accept that fleet name");
    case "not-found":
      return new PushError(err.code, "the gateway does not have an object that the push needs");
    default:
      return new PushError(err.code, err.message && err.message !== `the gateway answered ${err.status}` ? `the gateway refused the push: ${err.message} (${err.code})` : `the gateway answered ${err.status} (${err.code})`);
  }
}

/** Whether a failure of a gateway route is worth another try (the caller tries at most five times, with a growing pause). */
export function retryableGateway(err: unknown): boolean {
  if (err instanceof PushTransportError) return true;
  if (!(err instanceof PushGatewayError)) return false;
  if (err.oldGateway) return false;
  switch (err.code) {
    case "rate-limited":
    case "gateway-error":
    case "paused":
      return true;
    case "bucket-unavailable":
    case "fleet-unreachable":
      return err.retryAfterS !== undefined;
    case "error":
      return err.status >= 500;
    default:
      return err.status === 502 || err.status === 504 || (err.status >= 500 && !err.coded);
  }
}

/** Any failure as a `PushError` (the ones that already are, as they are). */
export function asPushError(err: unknown, fleet: string): PushError {
  if (err instanceof PushError) return err;
  if (err instanceof PushGatewayError) return describeGateway(err, fleet);
  if (err instanceof PushTransportError) {
    return new PushError(err.timedOut ? "timeout" : "network", err.timedOut ? "the gateway did not answer in time" : "the gateway could not be reached: " + err.message, "Check the network and run the push again; it resumes where it stopped (--resume).");
  }
  if (err instanceof UrlRefused) return new PushError("url-refused", err.message, "The gateway gave an address that this machine does not use for pushes.");
  return new PushError("error", err instanceof Error ? err.message : String(err));
}
