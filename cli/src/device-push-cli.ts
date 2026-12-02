// The two surfaces of `push` to a device share this wiring: a client of the device that requires every reply to be signed by its pinned reply key, and this
// machine's caller key. `prime devices push` is the command; `prime serve` calls `openDevicePushDeps` for its `<device>__push` tool (see serve.ts).
// The command is exported as a function; `index.ts` routes to it.

import { realpathSync } from "node:fs";
import { homedir } from "node:os";

import { bool, str, strList } from "./args.ts";
import { CallSigner } from "./caller-key.ts";
import { GatewayClient } from "./client.ts";
import { type Ctx, overridesFrom, targetFor } from "./context.ts";
import { CliError, UsageError } from "./errors.ts";
import { abortDevicePush, devicePushDisabled, DEVICE_PUSH_TOOL, pushToDevice, type DeviceCallResult, type DevicePushCaller, type DevicePushDeps, type DevicePushResult } from "./device-push.ts";
import { PushError } from "./fleet-push-messages.ts";
import { cliErrorOf } from "./fleet-push-cli.ts";
import type { PushProgress } from "./fleet-push.ts";
import { resolveCliSource } from "./fleet-push-roots.ts";
import { pushHome } from "./fleet-push-store.ts";
import { bold, dim, green, printJson, yellow } from "./output.ts";
import { sensitiveDirectories } from "./push/paths.ts";
import { FLEET_PREFIX, assertDeviceId, isFleetRef, type Target } from "./target.ts";

export { devicePushDisabled } from "./device-push.ts";

/** The tool call to the device, through a client that checks the signature of every reply against the pinned reply key. */
export class ClientDeviceCaller implements DevicePushCaller {
  constructor(private readonly client: GatewayClient) {}

  async call(args: Record<string, unknown>, options: { timeoutMs: number }): Promise<DeviceCallResult> {
    const detailed = await this.client.callToolDetailed(DEVICE_PUSH_TOOL, args, { timeoutMs: options.timeoutMs, requireSignedReply: true, rateLimit: "throw" });
    const result = detailed.result as { structuredContent?: unknown } | undefined;
    const sc = result?.structuredContent;
    if (typeof sc !== "object" || sc === null || Array.isArray(sc) || detailed.nonce === undefined || detailed.replyKey === undefined) {
      throw new PushError("device-too-old", "the device did not answer with a push answer", "For a space: `prime update`, then `prime spaces upgrade <name>` on its host. For a host device: `prime update`, and start it with --push-root <dir>.");
    }
    return { structured: sc as Record<string, unknown>, nonce: detailed.nonce, replyKey: detailed.replyKey };
  }
}

export interface DevicePushIo {
  /** The real path a source resolves to (the push-root rules of the surface), or a `PushError`. */
  resolveSrc: (src: string) => string;
  onProgress?: (p: PushProgress) => void;
  /** False for the surface that has no `--allow-secret` (the tool of `prime serve`). */
  allowSecret?: boolean;
  note?: (text: string) => void;
}

/** Why a target cannot be pushed to as a device, or undefined. */
export function deviceTargetProblem(deviceRef: string, target: Target | undefined): PushError | undefined {
  if (isFleetRef(deviceRef) || target?.fleet || target?.fleetBuddy) {
    return new PushError("use-fleet-push", `${deviceRef} is a fleet: it is pushed to as the fleet`, "prime fleets push <fleet> <src> <dest>");
  }
  if (target?.localUrl) {
    return new PushError("push-needs-gateway", `${deviceRef} is reached directly (a local URL), not through a gateway`, "Push goes through the gateway: connect the device with --gateway, as its exposed id.");
  }
  return undefined;
}

/** Everything a push needs, for one device reached through the gateway. */
export async function openDevicePushDeps(ctx: Ctx, deviceRef: string, io: DevicePushIo, target?: Target): Promise<DevicePushDeps> {
  if (devicePushDisabled()) throw new PushError("push-off-here", "push to a device is turned off on this machine (PRIME_DEVICE_PUSH=off)");
  if (isFleetRef(deviceRef)) throw deviceTargetProblem(deviceRef, undefined)!;
  const device = assertDeviceId(deviceRef);
  const t = target ?? targetFor(ctx, device, overridesFrom(ctx.parsed));
  const problem = deviceTargetProblem(device, t);
  if (problem) throw problem;
  const note = io.note ?? ((text: string) => ctx.note(text));
  const signer = new CallSigner({ warn: note });
  const callerKey = signer.callerKey();
  if (!callerKey) throw new CliError("this machine has no caller key to sign a push with" + (signer.problem() ? ": " + signer.problem() : ""));
  const client = new GatewayClient(t, { signer, notice: note });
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
    deviceId: device,
    gatewayOrigin: t.gateway,
    caller: new ClientDeviceCaller(client),
    callerKey,
    storeDir: pushHome(),
    resolveSrc: io.resolveSrc,
    ...(io.allowSecret === false ? { allowSecret: false } : {}),
    sensitive: [...sensitive],
    ...(io.onProgress ? { onProgress: io.onProgress } : {}),
    note,
  };
}

const mib = (n: number): string => (n >= 1024 * 1024 ? (n / (1024 * 1024)).toFixed(1) + " MiB" : n >= 1024 ? (n / 1024).toFixed(0) + " KiB" : n + " B");
const short = (id: string): string => (id.length > 8 ? id.slice(0, 3) + "…" + id.slice(-2) : id);

/** The text of a result for a terminal. */
export function renderDeviceResult(r: DevicePushResult): string {
  const lines: string[] = [];
  const f = r.files;
  const counts = `added ${f.added}, changed ${f.changed}, deleted ${f.deleted}, unchanged ${f.unchanged}, skipped ${f.skipped}`;
  const where = `${r.device}:${r.dest}`;
  if (r.status === "dry-run") {
    lines.push(bold(`dry run on ${where}`) + dim(" (nothing was changed)") + `: would ${counts.replace(/^added/, "add").replace(/changed (\d+)/, "change $1").replace(/deleted (\d+)/, "delete $1")}`);
    for (const c of (r.changes ?? []).slice(0, 50)) lines.push("  " + (c.action === "add" ? green("+ ") : c.action === "delete" ? yellow("- ") : "~ ") + c.path);
    if ((r.changes ?? []).length > 50) lines.push(dim(`  ... and ${(r.changes ?? []).length - 50} more`));
  } else if (r.status === "noop") {
    lines.push(bold("nothing to push") + `: everything already matches on ${where} (${counts})`);
  } else {
    lines.push(green("pushed") + ` to ${bold(where)}   ${dim("(push " + short(r.pushId) + ")")}`);
    lines.push("  " + counts);
    lines.push(dim(`  ${mib(r.bytes.changedPlain)} of changes, ${mib(r.bytes.sent)} sent, ${r.objects.total} objects (${r.objects.resumed} resumed), ${(r.durationMs / 1000).toFixed(1)} s`));
  }
  if (r.skipped.length > 0) {
    lines.push(dim("  left out:"));
    for (const s of r.skipped.slice(0, 20)) lines.push(`    ${s.path}  ${dim(s.reason)}`);
    if (r.skipped.length > 20) lines.push(dim(`    ... and ${r.skipped.length - 20} more (--json lists all)`));
  }
  const kept = r.kept.protected + r.kept.secret + r.kept.tooLarge;
  if (kept > 0) lines.push(dim(`  kept (not deleted: left out of this push, secret-named, or too large to check): ${kept}`));
  for (const n of r.notes ?? []) lines.push(yellow("  " + n));
  for (const u of r.unfinished) lines.push(yellow(`  ${r.device} holds an unfinished push ${u.pushId} (${u.phase}): the files it overwrote are in ${u.backups} under the push root`) + (!u.acknowledged && (u.phase === "anomaly" || u.phase === "rolled-back-kept") ? dim(`  (prime devices push ${r.device} --abort ${u.pushId})`) : ""));
  return lines.join("\n");
}

const USAGE =
  "Usage: prime devices push <device> <src> <dest> [--delete] [--dry-run] [--exclude <glob>]... [--allow-secret <glob>]... [--force] [--json]\n       prime devices push <device> --resume <pushId> | --abort <pushId>";

/** `prime devices push <device> <src> <dest> [--delete] [--dry-run] [--exclude <glob>]... [--allow-secret <glob>]... [--force] [--json] [--resume <id>] [--abort <id>]` */
export async function devicesPush(ctx: Ctx): Promise<void> {
  const p = ctx.parsed.positionals;
  const resume = str(ctx.parsed, "resume");
  const abort = str(ctx.parsed, "abort");
  if (resume !== undefined && abort !== undefined) throw new UsageError("--resume and --abort do not go together", USAGE);
  if (resume !== undefined && bool(ctx.parsed, "dry-run")) throw new UsageError("--dry-run does not go with --resume: a push that is carried on is carried on", USAGE);
  const given = p[2] ?? "";
  if (given === "") throw new UsageError("missing <device>", USAGE);
  if (p.length > 5) throw new UsageError(`unexpected argument "${p[5]}"`, USAGE);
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
    if (devicePushDisabled()) throw new PushError("push-off-here", "push to a device is turned off on this machine (PRIME_DEVICE_PUSH=off)");
    if (isFleetRef(given)) throw new PushError("use-fleet-push", `${given} is a fleet: it is pushed to as the fleet`, `prime fleets push ${given.slice(FLEET_PREFIX.length)} <src> <dest>`);
    const device = assertDeviceId(given);
    // What can be refused without asking anyone is refused first.
    if (abort === undefined && resume === undefined) {
      if (p[3] === undefined || p[3] === "" || p[4] === undefined) throw new UsageError(p[3] === undefined || p[3] === "" ? "missing <src>" : "missing <dest>", USAGE);
      resolveCliSource(p[3], cwd);
    }
    const deps = await openDevicePushDeps(ctx, device, { resolveSrc: (s) => resolveCliSource(s, cwd), onProgress: progress });
    if (abort !== undefined) {
      const done = await abortDevicePush(deps, abort);
      if (ctx.json) printJson({ ok: true, ...done });
      else if (done.status === "applied") ctx.out(`push ${abort} had been applied already`);
      else if (done.status === "running") ctx.out(yellow(`push ${abort} could not be stopped: ${device} is applying it`) + dim(`  (prime devices push ${device} --resume ${abort} waits for it)`));
      else if (done.status === "acknowledged") ctx.out(yellow(`push ${abort} acknowledged, backups kept at ${done.backups ?? "the push's backups directory"} under the push root`) + dim(`  (${device} takes pushes again${done.pruneAfter !== undefined ? `; it removes them after ${String(done.pruneAfter)}` : ""})`));
      else if (done.status === "anomaly") ctx.out(yellow(`push ${abort} was stopped part way: ${device} found its root changing under it`) + (done.backups ? dim(`  (the files it overwrote are in ${done.backups} under the push root)`) : "") + dim(`  (prime devices push ${device} --abort ${abort} again, once you have looked)`));
      else if (done.status === "rolled-back") ctx.out(`push ${abort} was rolled back`);
      else ctx.out(`push ${abort} aborted`);
      return;
    }
    const result = await pushToDevice(deps, {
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
    else ctx.out(renderDeviceResult(result));
  } catch (err) {
    if (err instanceof PushError && err.code === "unauthenticated") ctx.note(yellow("the push stopped: " + err.message));
    if (err instanceof PushError && err.pushId) ctx.note(`the push ${err.pushId} can be carried on: prime devices push ${given} --resume ${err.pushId}`);
    throw cliErrorOf(err);
  }
}
