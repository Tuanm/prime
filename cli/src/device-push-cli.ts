// The two surfaces of `push` to a device share this wiring: a client of the device that requires every reply to be signed by its pinned reply key, and this
// machine's caller key. `prime devices push` is the command; `prime serve` calls `openDevicePushDeps` for its `<device>__push` tool (see serve.ts).
// The command is exported as a function; `index.ts` routes to it.

import { realpathSync } from "node:fs";
import { homedir } from "node:os";

import { bool, str, strList } from "./args.ts";
import { CallSigner } from "./caller-key.ts";
import { expectDeviceKey, expectedDeviceKey, pinnedDeviceKey, PinsFileError } from "./device-pins.ts";
import { GatewayClient } from "./client.ts";
import { type Ctx, overridesFrom, targetFor } from "./context.ts";
import { CliError, UsageError } from "./errors.ts";
import { abortDevicePush, devicePushDisabled, holdsBackups, DEVICE_PUSH_TOOL, pushToDevice, type DeviceCallResult, type DevicePushCaller, type DevicePushDeps, type DevicePushResult } from "./device-push.ts";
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
      // No reply key or nonce: the gateway answered without the device (a 204, a local target). Nothing it says is the device's.
      if (typeof sc === "object" && sc !== null && !Array.isArray(sc) && (detailed.nonce === undefined || detailed.replyKey === undefined)) {
        throw new PushError("unauthenticated", "the answer was not signed by the device", "Nothing was acted on by this answer. Push to the device through a gateway.");
      }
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
  /** `--expect-key`: the reply key id the device must answer with, which names the device's key when none is pinned yet. */
  expectKey?: string;
}

/**
 * A device whose reply key is not pinned (and not named with `--expect-key`) is not pushed to: the plan and every chunk are sealed to the push key the first
 * answer names, and the first answer is the one a gateway that stands in for the device would make. Nothing is asked of the device before this.
 */
export function requirePinnedDevice(gateway: string, device: string, expectKey: string | undefined): void {
  try {
    if (expectKey !== undefined) {
      const verdict = expectDeviceKey(gateway, device, expectKey);
      if (verdict.status === "key-mismatch") {
        throw new PushError("key-mismatch", `another key is pinned for ${device} (${verdict.pinnedKeyId}), not ${expectKey}`, `If the device really has a new key: prime devices callers --device ${device} --forget, then push again with --expect-key.`);
      }
      return;
    }
    if (pinnedDeviceKey(gateway, device) !== undefined || expectedDeviceKey(gateway, device) !== undefined) return;
  } catch (err) {
    if (err instanceof PushError) throw err;
    if (err instanceof PinsFileError) {
      // A key id that is not one is a mistake of the person; a pins file that cannot be read is refused by the client before any answer is believed.
      if (expectKey !== undefined && /is not a key id/.test(err.message)) throw new UsageError(err.message);
      return;
    }
    throw err;
  }
  throw new PushError(
    "unpinned-device",
    `the reply key of ${device} is not pinned yet, so this machine cannot tell it from a gateway that answers for it`,
    `On the device's host run \`prime devices callers --space <name>\` to get its key id, then push with --expect-key <keyId> (or \`prime devices connect ${device} --expect-key <keyId>\`).`,
  );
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
  requirePinnedDevice(t.gateway, device, io.expectKey);
  const note = io.note ?? ((text: string) => ctx.note(text));
  const signer = new CallSigner({ warn: note });
  const callerKey = signer.callerKey();
  if (!callerKey) throw new CliError("this machine has no caller key to sign a push with" + (signer.problem() ? ": " + signer.problem() : ""));
  const client = new GatewayClient(t, { signer, notice: note, ...(bool(ctx.parsed, "e2ee") ? { e2ee: {} } : {}) });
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
    lines.push(dim(`  ${mib(r.bytes.changedPlain)} of changes, ${mib(r.bytes.sent)} sent, ${r.objects.total} objects (${r.objects.resumed} resumed), ${(r.durationMs / 1000).toFixed(1)} s` + (r.timing.puts > 0 ? `, ${r.timing.mibPerMin.toFixed(1)} MiB/min, slowest put ${r.timing.slowestPutMs} ms` + (r.timing.failedAttempts > 0 ? `, ${r.timing.failedAttempts} failed attempts (slowest ${r.timing.slowestFailureMs} ms)` : "") : "")));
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

/** What is said of a push that was cut short and can be carried on; nothing for one the device holds backups of (that one is cleared with `--abort`). */
export function resumeHintOf(err: PushError, device: string): string | undefined {
  if (!err.pushId || holdsBackups(err)) return undefined;
  return `the push ${err.pushId} can be carried on: prime devices push ${device} --resume ${err.pushId}`;
}

/** What `--abort` says of what became of the push. */
export function renderAbort(device: string, pushId: string, done: { status: string; backups?: string; pruneAfter?: string | number }): string {
  switch (done.status) {
    case "applied":
      return `push ${pushId} had been applied already`;
    case "running":
      return yellow(`push ${pushId} could not be stopped: ${device} is applying it`) + dim(`  (prime devices push ${device} --resume ${pushId} waits for it)`);
    case "acknowledged":
      return (
        yellow(`push ${pushId} acknowledged, backups kept at ${done.backups ?? "the push's backups directory"} under the push root`) +
        dim(`  (${device} takes pushes again${done.pruneAfter !== undefined ? `; it removes them after ${typeof done.pruneAfter === "number" ? new Date(done.pruneAfter).toISOString().slice(0, 10) : String(done.pruneAfter)}` : ""})`)
      );
    case "anomaly":
      return (
        yellow(`push ${pushId} was stopped part way: ${device} found its root changing under it`) +
        (done.backups ? dim(`  (the files it overwrote are in ${done.backups} under the push root)`) : "") +
        dim(`  (prime devices push ${device} --abort ${pushId} again, once you have looked)`)
      );
    case "rolled-back":
      return `push ${pushId} was rolled back`;
    default:
      return `push ${pushId} aborted`;
  }
}

const USAGE =
  "Usage: prime devices push <device> <src> <dest> [--delete] [--dry-run] [--exclude <glob>]... [--allow-secret <glob>]... [--force] [--expect-key <keyId>] [--json]\n       prime devices push <device> --resume <pushId> | --abort <pushId>";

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
    const deps = await openDevicePushDeps(ctx, device, { resolveSrc: (s) => resolveCliSource(s, cwd), onProgress: progress, ...(str(ctx.parsed, "expect-key") !== undefined ? { expectKey: str(ctx.parsed, "expect-key")! } : {}) });
    if (abort !== undefined) {
      const done = await abortDevicePush(deps, abort);
      if (ctx.json) printJson({ ok: true, ...done });
      else ctx.out(renderAbort(device, abort, done));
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
    const hint = err instanceof PushError ? resumeHintOf(err, given) : undefined;
    if (hint) ctx.note(hint);
    throw cliErrorOf(err);
  }
}
