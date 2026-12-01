// The two surfaces of `push` share this wiring: a client of the fleet that certifies every reply, a gateway client for the push store signed by this
// machine's caller key, and the fleet's roster as this machine verifies it. `prime fleets push` is the command; `prime serve` calls `openPushDeps` for
// its `push` tool (see fleet-push-tool.ts).

import { homedir } from "node:os";
import { realpathSync } from "node:fs";
import { bool, str, strList } from "./args.ts";
import { CallSigner } from "./caller-key.ts";
import { GatewayClient } from "./client.ts";
import { fleetsPushClear } from "./fleets.ts";
import { type Ctx, fleetTargetFor, overridesFrom } from "./context.ts";
import { AuthError, CliError, OfflineError, TimeoutError, UsageError } from "./errors.ts";
import { abortPush, pushToFleet, type PushCaller, type PushCallResult, type PushDeps, type PushProgress, type PushResult } from "./fleet-push.ts";
import { PushError } from "./fleet-push-messages.ts";
import { resolveCliSource } from "./fleet-push-roots.ts";
import { pushHome } from "./fleet-push-store.ts";
import { FleetAuthority } from "./fleet-reply-trust.ts";
import { bold, dim, green, printJson, yellow } from "./output.ts";
import { PUSH_TOOL } from "./push/agent-channel.ts";
import { PushGateway } from "./push/gateway.ts";
import { sensitiveDirectories } from "./push/paths.ts";
import type { Target } from "./target.ts";

const FLEET_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

/** `PRIME_FLEET_PUSH=off` turns push off on this machine: the command refuses and `prime serve` does not list the tool. */
export function pushDisabled(env: Record<string, string | undefined> = process.env): boolean {
  return (env.PRIME_FLEET_PUSH ?? "").trim().toLowerCase() === "off";
}

/** The tool call to the primary, through a client that checks the certificate of every reply. */
export class ClientCaller implements PushCaller {
  constructor(private readonly client: GatewayClient) {}

  async call(args: Record<string, unknown>, options: { timeoutMs: number; fresh: boolean }): Promise<PushCallResult> {
    const detailed = await this.client.callToolDetailed(PUSH_TOOL, args, { timeoutMs: options.timeoutMs, requireCertified: { fresh: options.fresh, readOnly: args.op === "hello" || args.op === "status" } });
    const result = detailed.result as { structuredContent?: unknown } | undefined;
    const sc = result?.structuredContent;
    if (typeof sc !== "object" || sc === null || Array.isArray(sc) || detailed.nonce === undefined || detailed.member === undefined) {
      throw new PushError("push-unavailable", "the fleet's primary did not answer with a push answer", "prime update on the members and their spaces");
    }
    return { structured: sc as Record<string, unknown>, nonce: detailed.nonce, member: detailed.member };
  }

  resetMember(): void {
    this.client.resetMember();
  }
}

/** Why the roster could not be used, as something to run. */
function rosterProblem(fleet: string, why: string | undefined): PushError {
  const reason = why ?? "the roster could not be read";
  if (/not pinned/.test(reason)) {
    return new PushError("not-pinned", `the owner of ${fleet} is not pinned on this machine, so nothing the fleet says can be checked`, `prime fleets roster pin-caller ${fleet} --owner <fingerprint>`);
  }
  if (/not signed/.test(reason)) return new PushError("roster-unsigned", `the roster of ${fleet} is not signed`, `The owner signs it: prime fleets secure ${fleet}`);
  return new PushError("roster", `the roster of ${fleet} could not be verified: ${reason}`);
}

export interface PushIo {
  /** The real path a source resolves to (the push-root rules of the surface), or a `PushError`. */
  resolveSrc: (src: string) => string;
  onProgress?: (p: PushProgress) => void;
  /** False for the surface that has no `--allow-secret` (the tool of `prime serve`). */
  allowSecret?: boolean;
  note?: (text: string) => void;
}

function fleetNameOf(target: Target): string {
  return target.fleet ?? target.deviceId;
}

/** Everything a push needs, for one fleet reached as `fleet:<id>` (this machine's caller device) or as a fleet that has its own token. */
export async function openPushDeps(ctx: Ctx, fleetRef: string, io: PushIo, target?: Target): Promise<PushDeps> {
  if (pushDisabled()) throw new PushError("push-off-here", "push is turned off on this machine (PRIME_FLEET_PUSH=off)");
  const fleet = fleetRef.startsWith("fleet:") ? fleetRef.slice("fleet:".length) : fleetRef;
  if (!FLEET_ID_RE.test(fleet)) throw new UsageError(`invalid fleet id "${fleet}"`, "A fleet id is 1 to 32 characters: lower-case letters, digits and dashes.");
  const t = target ?? (await fleetTargetFor(ctx, fleet, overridesFrom(ctx.parsed)));
  const note = io.note ?? ((text: string) => ctx.note(text));
  const signer = new CallSigner({ warn: note });
  const callerKey = signer.callerKey();
  if (!callerKey) throw new CliError("this machine has no caller key to sign a push with" + (signer.problem() ? ": " + signer.problem() : ""));
  const headers: Record<string, string> = { "x-prime-device": t.deviceId, ...(t.deviceToken ? { "x-device-token": t.deviceToken } : {}), ...(t.gatewayToken ? { authorization: `Bearer ${t.gatewayToken}` } : {}) };
  const authority = new FleetAuthority({
    gateway: t.gateway,
    fleet,
    headers: () => ({ "x-prime-device": t.deviceId, ...(t.deviceToken ? { "x-device-token": t.deviceToken } : {}) }),
  });
  const client = new GatewayClient(t, { signer, authority, notice: note });
  const gateway = new PushGateway({
    gateway: t.gateway,
    fleet: fleetNameOf(t),
    signer: { keyId: callerKey.keyId, privateKey: callerKey.privateKey },
    authHeaders: headers,
    // No test hosts and no bucket: the URLs a gateway gives are used only if they are its own push-obj path or an R2 host (push/urls.ts).
  });
  const home = homedir();
  const sensitive = new Set<string>();
  for (const d of sensitiveDirectories(home)) {
    sensitive.add(d);
    try {
      sensitive.add(realpathSync(d));
    } catch {
      // not there
    }
  }
  return {
    fleet,
    gatewayOrigin: t.gateway,
    caller: new ClientCaller(client),
    gateway,
    callerKey,
    roster: async (fresh) => {
      const roster = await authority.roster(fresh);
      if (!roster) throw rosterProblem(fleet, authority.lastFailure());
      return roster;
    },
    storeDir: pushHome(),
    resolveSrc: io.resolveSrc,
    ...(io.allowSecret === false ? { allowSecret: false } : {}),
    sensitive: [...sensitive],
    ...(io.onProgress ? { onProgress: io.onProgress } : {}),
    note,
    ...(process.env.PRIME_PUSH_TRANSPORT ? { transport: process.env.PRIME_PUSH_TRANSPORT } : {}),
  };
}

/** A `PushError` as the CLI's own error kinds, so that the exit code says what kind of failure it was. With `--json` the error also carries `code` and `pushId`. */
export function cliErrorOf(err: unknown): unknown {
  if (!(err instanceof PushError)) return err;
  let out: Error;
  switch (err.code) {
    case "usage":
      out = new UsageError(err.message, err.hint);
      break;
    case "unauthorized":
      out = new AuthError(err.message, err.hint);
      break;
    case "offline":
      out = new OfflineError(err.message, err.hint);
      break;
    case "timeout":
      out = new TimeoutError(err.message, err.hint);
      break;
    default:
      out = new CliError(err.message, err.hint);
  }
  return Object.assign(out, { jsonFields: { code: err.code, ...(err.pushId ? { pushId: err.pushId } : {}) } });
}

const mib = (n: number): string => (n >= 1024 * 1024 ? (n / (1024 * 1024)).toFixed(1) + " MiB" : n >= 1024 ? (n / 1024).toFixed(0) + " KiB" : n + " B");

/** The text of a result for a terminal. */
export function renderResult(fleet: string, r: PushResult): string {
  const lines: string[] = [];
  const f = r.files;
  const counts = `added ${f.added}, changed ${f.changed}, deleted ${f.deleted}, unchanged ${f.unchanged}, skipped ${f.skipped}`;
  if (r.status === "dry-run") {
    lines.push(bold(`dry run on ${fleet}`) + dim(" (nothing was changed)") + `: would ${counts.replace(/^added/, "add").replace(/changed (\d+)/, "change $1").replace(/deleted (\d+)/, "delete $1")}`);
    for (const c of (r.changes ?? []).slice(0, 50)) lines.push("  " + (c.action === "add" ? green("+ ") : c.action === "delete" ? yellow("- ") : "~ ") + c.path);
    if ((r.changes ?? []).length > 50) lines.push(dim(`  ... and ${(r.changes ?? []).length - 50} more`));
  } else if (r.status === "noop") {
    lines.push(bold("nothing to push") + `: everything already matches on ${fleet} (${counts})`);
  } else {
    lines.push(green("pushed") + ` to ${bold(fleet)} as snapshot ${r.seq} ${dim("(" + r.member + ")")}`);
    lines.push("  " + counts);
    lines.push(dim(`  ${mib(r.bytes.changedPlain)} of changes, ${mib(r.bytes.sent)} sent, ${r.chunks.reused} of ${r.chunks.total} chunks reused, ${(r.durationMs / 1000).toFixed(1)} s`));
  }
  if (r.skipped.length > 0) {
    lines.push(dim("  left out:"));
    for (const s of r.skipped.slice(0, 20)) lines.push(`    ${s.path}  ${dim(s.reason)}`);
    if (r.skipped.length > 20) lines.push(dim(`    ... and ${r.skipped.length - 20} more (--json lists all)`));
  }
  if (r.kept.length > 0) {
    const more = r.keptMore ?? 0;
    lines.push(dim(`  kept, because the fleet does not track them (a mirror removes only what it tracks): ${r.kept.length + more}`));
    for (const k of r.kept.slice(0, 20)) lines.push(`    ${k.path}`);
    if (r.kept.length > 20 || more > 0) lines.push(dim(`    ... and ${r.kept.length - Math.min(20, r.kept.length) + more} more${more > 0 ? "" : " (--json lists all)"}`));
  }
  for (const n of r.notes ?? []) lines.push(yellow("  " + n));
  return lines.join("\n");
}

/** `prime fleets push <fleet> <src> <dest> [--delete] [--dry-run] [--exclude <glob>]... [--force] [--allow-secret <glob>]... [--json] [--resume <id>] [--abort <id>]` */
export async function fleetsPush(ctx: Ctx): Promise<void> {
  const usage = "Usage: prime fleets push <fleet> <src> <dest> [--delete] [--dry-run] [--exclude <glob>]... [--force] [--allow-secret <glob>]... [--resume <pushId>] [--abort <pushId>]\n       prime fleets push <fleet-id> --clear <pushId> [--space <name>] [--discard]";
  const p = ctx.parsed.positionals;
  // `--clear <pushId>` is the member's own host putting right a push it holds: no source, no gateway (fleets.ts).
  if (str(ctx.parsed, "clear") !== undefined) {
    if (p.length > 3 || str(ctx.parsed, "resume") !== undefined || str(ctx.parsed, "abort") !== undefined) throw new UsageError("--clear is used alone: prime fleets push <fleet-id> --clear <pushId> [--space <name>] [--discard]");
    return fleetsPushClear(ctx);
  }
  if (str(ctx.parsed, "resume") !== undefined && str(ctx.parsed, "abort") !== undefined) throw new UsageError("--resume and --abort do not go together", usage);
  if (str(ctx.parsed, "resume") !== undefined && bool(ctx.parsed, "dry-run")) throw new UsageError("--dry-run does not go with --resume: a push that is carried on is carried on", usage);
  if (bool(ctx.parsed, "discard")) throw new UsageError("--discard goes with --clear", usage);
  const fleet = p[2] ?? "";
  if (!FLEET_ID_RE.test(fleet)) throw new UsageError(fleet === "" ? "missing <fleet>" : `invalid fleet id "${fleet}"`, usage);
  const resume = str(ctx.parsed, "resume");
  const abort = str(ctx.parsed, "abort");
  if (p.length > 5) throw new UsageError(`unexpected argument "${p[5]}"`, usage);
  const cwd = process.cwd();
  let last = 0;
  let lastPhase = "";
  let announced = "";
  const progress = (pr: PushProgress): void => {
    if (pr.pushId !== announced) {
      announced = pr.pushId;
      ctx.note(dim(`push ${pr.pushId}`));
    }
    const now = Date.now();
    if (pr.phase === lastPhase && now - last < 2000) return;
    lastPhase = pr.phase;
    last = now;
    const of = pr.bytesTotal > 0 && pr.phase === "upload" ? ` ${mib(pr.bytesDone)} of ${mib(pr.bytesTotal)}` : "";
    ctx.note(dim(`${pr.message}${of}`));
  };
  try {
    if (pushDisabled()) throw new PushError("push-off-here", "push is turned off on this machine (PRIME_FLEET_PUSH=off)");
    // What can be refused without asking anyone is refused first.
    if (abort === undefined && resume === undefined) {
      if (p[3] === undefined || p[4] === undefined) throw new UsageError(p[3] === undefined ? "missing <src>" : "missing <dest>", usage);
      resolveCliSource(p[3], cwd);
    }
    const deps = await openPushDeps(ctx, "fleet:" + fleet, { resolveSrc: (s) => resolveCliSource(s, cwd), onProgress: progress });
    if (abort !== undefined) {
      const done = await abortPush(deps, abort);
      if (ctx.json) printJson({ ok: true, ...done });
      else if (done.status === "published") ctx.out(`push ${abort} had been published already (snapshot ${done.seq})`);
      else if (done.status === "running") ctx.out(yellow(`push ${abort} could not be stopped: ${done.member} has written it and is publishing it`) + dim(`  (prime fleets push ${fleet} --resume ${abort} waits for it)`));
      else if (done.status === "held") ctx.out(yellow(`push ${abort} could not be stopped: ${done.member} holds it`) + dim(`  (see prime fleets status ${fleet})`));
      else ctx.out(`push ${abort} aborted`);
      return;
    }
    const result = await pushToFleet(deps, {
      src: p[3] ?? "",
      dest: p[4] ?? "",
      delete: bool(ctx.parsed, "delete"),
      dryRun: bool(ctx.parsed, "dry-run"),
      force: bool(ctx.parsed, "force"),
      exclude: strList(ctx.parsed, "exclude"),
      allowSecret: strList(ctx.parsed, "allow-secret"),
      ...(resume !== undefined ? { resume } : {}),
    });
    if (ctx.json) printJson(result);
    else ctx.out(renderResult(fleet, result));
  } catch (err) {
    if (err instanceof PushError && err.code === "unauthenticated") ctx.note(yellow("the push stopped: " + err.message));
    if (err instanceof PushError && err.pushId) ctx.note(`the push ${err.pushId} can be carried on: prime fleets push ${fleet} --resume ${err.pushId}`);
    throw cliErrorOf(err);
  }
}
