// `prime devices ...` - connect, disconnect, status, list, rotate-code.

import { existsSync } from "node:fs";
import { bool, num, str } from "./args.ts";
import {
  addCaller,
  callerKeyPath,
  callersPath,
  loadOrCreateCallerKey,
  parsePublicKey,
  readCallers,
  removeCaller,
  keyIdOf,
} from "./caller-key.ts";
import { GatewayClient } from "./client.ts";
import { type Ctx, overridesFrom, targetFor } from "./context.ts";
import { saveConfig, updateConfig } from "./config.ts";
import { AuthError, CliError, UsageError, exitCodeOf } from "./errors.ts";
import { bold, dim, green, printJson, red, table, yellow } from "./output.ts";
import { RotateRefusedError, formatDuration, newDeviceCode, rotateAnonymousCode, type RotatedCode } from "./connect.ts";
import { DEFAULT_GATEWAY, ENV, assertDeviceId, entryFromOverrides, normalizeGateway, resolveGateway } from "./target.ts";
import { expectDeviceKey, forgetDeviceKey, PinsFileError, pinnedDeviceKey, type ExpectVerdict } from "./device-pins.ts";
import { dirname, join } from "node:path";
import { requireSpace, spaceCallerStateDir, spaceCallersFile } from "./spaces.ts";

/** Is this error the device answering (as opposed to a transport failure)? */
function isDeviceAnswer(err: unknown): boolean {
  return Boolean(err && typeof err === "object" && (err as { name?: string }).name === "McpError");
}

/**
 * Probe a device with `ping` - the cheapest MCP request.
 *
 * A JSON-RPC error still proves the device is online and answering, which is why
 * only transport-level failures count as "offline".
 */
async function probe(
  ctx: Ctx,
  deviceId: string,
  timeoutMs?: number,
): Promise<{ online: boolean; latencyMs: number; error?: string; unauthorized?: boolean }> {
  const overrides = overridesFrom(ctx.parsed);
  if (timeoutMs !== undefined) overrides.timeoutMs = timeoutMs;
  const target = targetFor(ctx, deviceId, overrides);
  const started = performance.now();
  try {
    await new GatewayClient(target).rpc("ping", {}, { timeoutMs: target.timeoutMs });
    return { online: true, latencyMs: Math.round(performance.now() - started) };
  } catch (err) {
    const latencyMs = Math.round(performance.now() - started);
    if (isDeviceAnswer(err)) return { online: true, latencyMs };
    return { online: false, latencyMs, error: err instanceof Error ? err.message : String(err), ...(err instanceof AuthError ? { unauthorized: true } : {}) };
  }
}

/** `connect --expect-key <keyId>`: name the reply key the device must answer with (see `expectDeviceKey`). A different key already pinned is `key-mismatch`, and nothing is written. */
function expectKeyOf(ctx: Ctx, deviceId: string, gatewayFlag: string | undefined): ExpectVerdict | undefined {
  const keyId = str(ctx.parsed, "expect-key");
  if (keyId === undefined) return undefined;
  const gateway = resolveGateway(ctx.config, gatewayFlag, ctx.config.devices[deviceId]?.gateway);
  let verdict: ExpectVerdict;
  try {
    verdict = expectDeviceKey(gateway, deviceId, keyId);
  } catch (err) {
    if (err instanceof PinsFileError) throw new UsageError(err.message);
    throw err;
  }
  if (verdict.status === "key-mismatch") {
    throw Object.assign(
      new CliError(
        `another key is pinned for ${deviceId} (${verdict.pinnedKeyId}), not ${keyId}; nothing was changed`,
        `If the device really has a new key: prime devices callers --device ${deviceId} --forget, then connect again with --expect-key.`,
      ),
      { jsonFields: { code: "key-mismatch" } },
    );
  }
  return verdict;
}

export async function devicesConnect(ctx: Ctx): Promise<void> {
  const positionals = ctx.parsed.positionals.slice(2); // drop "devices connect"
  if (positionals.length === 0) {
    throw new UsageError("missing <device-id>", "Usage: prime devices connect <device-id> [--token <t>] [--gateway <url>] [--expect-key <keyId>]");
  }
  if (positionals.length > 1) throw new UsageError(`unexpected argument "${positionals[1]}"`);
  const deviceId = assertDeviceId(positionals[0]!);

  // An empty value (a variable that was not set, a file that was not read) is not a token: it would replace the one that is stored.
  for (const name of ["token", "gateway-token"]) {
    if (str(ctx.parsed, name) === "") throw new UsageError(`--${name} needs a value`, `Give the credential itself, e.g. --${name} <value>; nothing was changed.`);
  }
  const overrides = overridesFrom(ctx.parsed);
  const setDefault = bool(ctx.parsed, "set-default");
  const verify = !bool(ctx.parsed, "no-verify");

  const { entry, defaults } = entryFromOverrides(overrides, new Date().toISOString());
  // `--expect-key` is judged first, and written (or refused) before the config is touched: a key that conflicts with the one pinned changes nothing.
  const expected = expectKeyOf(ctx, deviceId, overrides.gateway);
  // Merge rather than replace: re-running connect without --token must keep the
  // credentials already stored for this device.
  ctx.config.devices[deviceId] = { ...(ctx.config.devices[deviceId] ?? {}), ...entry };
  if (setDefault) ctx.config.defaults = { ...ctx.config.defaults, ...defaults };
  saveConfig(ctx.configPath, ctx.config);

  const stored = ctx.config.devices[deviceId]!;
  const gateway = stored.gateway ?? ctx.config.defaults.gateway;
  const token = stored.token ?? ctx.config.defaults.token;
  const result = verify ? await probe(ctx, deviceId) : undefined;
  // The gateway refused the probe and there is no device token to send: the connect did not do what it was asked, so it fails
  // (the entry is saved all the same, as for an offline device).
  // The token the probe used is picked as the client picks it (the flag, the environment, the entry, the defaults; an empty value is none).
  const missingToken = result?.unauthorized === true && !targetFor(ctx, deviceId, overridesFrom(ctx.parsed)).deviceToken
    ? Object.assign(
        new AuthError(
          `no device token is stored for ${deviceId}, and the gateway refused the request (${result?.error ?? "unauthorized"})`,
          `Connect again with the device's code: prime devices connect ${deviceId} --token <code>. The entry was saved without it.`,
        ),
        { jsonFields: { code: "token-missing" } },
      )
    : undefined;

  if (ctx.json) {
    if (missingToken) throw missingToken; // the standard error output and exit code; the entry is saved
    printJson({
      device: deviceId,
      gateway: gateway ?? null,
      token_configured: Boolean(token),
      configured: true,
      config_path: ctx.configPath,
      set_default: setDefault,
      ...(expected ? { expect_key: expected.status } : {}),
      ...(result ? { online: result.online, latency_ms: result.latencyMs, ...(result.error ? { error: result.error } : {}) } : {}),
    });
    return;
  }

  ctx.out(`${green("✓")} configured ${bold(deviceId)}`);
  ctx.out(`  config    ${dim(ctx.configPath)}`);
  if (gateway) ctx.out(`  gateway   ${gateway}`);
  ctx.out(`  token     ${token ? dim("set") : yellow("not set")}`);
  if (expected) ctx.out(`  key       ${expected.status === "already-pinned" ? dim("already pinned") : dim("pinned at its first reply, only if its id is " + str(ctx.parsed, "expect-key"))}`);
  if (!result) return;
  if (result.online) {
    ctx.out(`  status    ${green("online")} ${dim(`${result.latencyMs} ms`)}`);
    return;
  }
  ctx.out(`  status    ${red("offline")}`);
  if (result.error) ctx.note(dim(`  ${result.error}`));
  if (missingToken) throw missingToken;
  ctx.note(dim(`  Saved anyway - start the device, then: prime devices status ${deviceId}`));
}

export async function devicesDisconnect(ctx: Ctx): Promise<void> {
  const positionals = ctx.parsed.positionals.slice(2);
  if (positionals.length === 0) throw new UsageError("missing <device-id>", "Usage: prime devices disconnect <device-id>");
  const deviceId = assertDeviceId(positionals[0]!);
  const existed = deviceId in ctx.config.devices;
  if (existed) {
    delete ctx.config.devices[deviceId];
    saveConfig(ctx.configPath, ctx.config);
  }
  if (ctx.json) {
    printJson({ device: deviceId, removed: existed, config_path: ctx.configPath });
    return;
  }
  ctx.out(existed ? `${green("✓")} removed ${bold(deviceId)} from ${dim(ctx.configPath)}` : dim(`${deviceId} was not configured`));
}

export async function devicesStatus(ctx: Ctx): Promise<void> {
  const positionals = ctx.parsed.positionals.slice(2);
  if (positionals.length === 0) throw new UsageError("missing <device-id>", "Usage: prime devices status <device-id>");
  const deviceId = assertDeviceId(positionals[0]!);
  const target = targetFor(ctx, deviceId, overridesFrom(ctx.parsed));

  const started = performance.now();
  let failure: unknown;
  let answered = false;
  try {
    await new GatewayClient(target).rpc("ping", {});
    answered = true;
  } catch (err) {
    if (isDeviceAnswer(err)) answered = true;
    else failure = err;
  }
  const latencyMs = Math.round(performance.now() - started);

  if (ctx.json) {
    printJson({
      device: deviceId,
      gateway: target.gateway,
      online: answered,
      latency_ms: latencyMs,
      token_configured: Boolean(target.deviceToken),
      gateway_token_configured: Boolean(target.gatewayToken),
      ...(failure ? { error: failure instanceof Error ? failure.message : String(failure) } : {}),
    });
    if (!answered) process.exitCode = exitCodeOf(failure);
    return;
  }
  if (!answered) throw failure; // human mode: the error carries an actionable hint

  ctx.out(`${green("●")} ${bold(deviceId)} ${green("online")} ${dim(`${latencyMs} ms`)}`);
  ctx.out(`  ${target.localUrl ? "local MCP" : "gateway"} ${target.localUrl ?? target.gateway}`);
}

export async function devicesList(ctx: Ctx): Promise<void> {
  const ids = Object.keys(ctx.config.devices).sort();
  const noProbe = bool(ctx.parsed, "no-probe");
  if (ids.length === 0) {
    if (ctx.json) {
      printJson({ devices: [], config_path: ctx.configPath });
      return;
    }
    ctx.out(dim(`No devices configured in ${ctx.configPath}`));
    ctx.out(dim("Add one with: prime devices connect <device-id> --token <token> --gateway <url>"));
    return;
  }

  // A listing must never hang: offline devices answer 503 immediately, so a
  // short probe timeout only caps the pathological "reachable but stuck" case.
  const probeTimeout = num(ctx.parsed, "timeout") ?? 5000;
  const entries = ids.map((id) => ({ id, entry: ctx.config.devices[id]! }));
  const results = noProbe
    ? entries.map((e) => ({ id: e.id, online: undefined as boolean | undefined, latencyMs: 0, error: undefined as string | undefined }))
    : await Promise.all(entries.map(async (e) => ({ id: e.id, ...(await probe(ctx, e.id, probeTimeout)) })));

  const describe = (id: string) => {
    const entry = ctx.config.devices[id]!;
    return {
      gateway: entry.local_url ?? entry.gateway ?? ctx.config.defaults.gateway ?? null,
      token: entry.token ?? ctx.config.defaults.token,
      local: Boolean(entry.local_url),
      ...(entry.space ? { space: entry.space } : {}),
    };
  };

  if (ctx.json) {
    printJson({
      config_path: ctx.configPath,
      devices: results.map((r) => {
        const info = describe(r.id);
        return {
          device: r.id,
          gateway: info.gateway,
          token_configured: Boolean(info.token),
          ...(info.local ? { local: true } : {}),
          ...(info.space ? { space: info.space } : {}),
          ...(noProbe ? {} : { online: r.online, latency_ms: r.latencyMs, ...(r.error ? { error: r.error } : {}) }),
        };
      }),
    });
    return;
  }

  const rows = results.map((r) => {
    const info = describe(r.id);
    const gateway = info.gateway ? (info.local ? green("local ") + info.gateway : info.gateway) : dim("-");
    if (noProbe) return [bold(r.id), dim("unknown"), dim("-"), gateway];
    return [
      bold(r.id),
      r.online ? green("online") : red("offline"),
      r.online ? dim(`${r.latencyMs} ms`) : dim("-"),
      gateway,
    ];
  });
  ctx.out(table(["DEVICE", "STATUS", "LATENCY", "GATEWAY"], rows));
  if (!noProbe) ctx.note(dim(`${results.filter((r) => r.online).length}/${results.length} online`));
}

/**
 * `prime devices rotate-code <device-id>` - give an anonymous device a new 25-character code.
 *
 * A device made when codes were six characters keeps one that can be guessed online by enough
 * addresses. The new code is made HERE and saved as `pending_token` (durably, under the config's lock)
 * before the gateway is asked, and the gateway is shown the code the device has now. The gateway takes
 * it as the device's code and keeps the old one for a day. When it confirms, `pending_token` becomes
 * `token` (and the `remote_token` of each space published as the device). If the call is cut off, or
 * this process dies between the save and the answer, running the command again sends the SAME code
 * and the gateway says it is done: no second code is made, and the old one's day is not shortened.
 *
 * Only the device's current code may ask. The code it replaced works for the day, but cannot ask:
 * a machine that finds this out has been left behind, and the operator makes the code again for it
 * (`--operator`: no code of the device is needed, and a lock on the device does not stop it).
 */
export async function devicesRotateCode(ctx: Ctx): Promise<void> {
  const positionals = ctx.parsed.positionals.slice(2);
  if (positionals.length === 0) {
    throw new UsageError("missing <device-id>", "Usage: prime devices rotate-code <device-id> [--operator] [--gateway <url>]");
  }
  if (positionals.length > 1) throw new UsageError(`unexpected argument "${positionals[1]}"`);
  const deviceId = assertDeviceId(positionals[0]!);
  const operator = bool(ctx.parsed, "operator");
  const revokePrevious = bool(ctx.parsed, "revoke-previous");
  if (revokePrevious && !operator) {
    throw new UsageError("--revoke-previous is for --operator", "A device cannot cut off its own earlier code; the operator can: --operator --revoke-previous.");
  }
  const target = targetFor(ctx, deviceId, overridesFrom(ctx.parsed));

  let operatorToken: string | undefined;
  if (operator) {
    // The same rule as the fleet commands: the operator's credential from the environment or the config goes to
    // this machine's own gateway and to no other; one named on the command line goes where the command goes.
    const own = normalizeGateway(ctx.config.defaults.gateway || process.env[ENV.gateway] || DEFAULT_GATEWAY);
    operatorToken =
      str(ctx.parsed, "operator-token") ??
      (target.gateway === own ? (process.env[ENV.fleetOperatorToken] ?? ctx.config.defaults.fleet_operator_token) : undefined);
    if (!operatorToken) {
      throw new UsageError(
        "--operator needs the gateway's operator credential",
        "Pass --operator-token <token>, or set PRIME_FLEET_OPERATOR_TOKEN (the gateway's FLEET_OPERATOR_TOKEN).",
      );
    }
  }

  // 1. The proposal, saved before anything is asked. What is read here is the file as it is now.
  const first = updateConfig(ctx.configPath, (config) => {
    const entry = config.devices[deviceId];
    if (entry && entry.anonymous === false) {
      throw new UsageError(`"${deviceId}" is a registered device, not an anonymous one`, "Only an anonymous device's code can be made again.");
    }
    const held = Object.values(config.spaces).find((s) => s.gateway_device === deviceId);
    const current = target.deviceToken ?? entry?.token ?? held?.remote_token;
    if (!operator && !current) {
      throw new UsageError(`no token is saved for "${deviceId}"`, "Only a device this machine holds the code of can be given a new one; the operator can: --operator.");
    }
    // An operator that does not hold the device does not keep what it makes: it prints it.
    const keep = !operator || entry !== undefined || held !== undefined;
    const earlier = keep ? entry?.pending_token : undefined;
    const proposed = earlier ?? newDeviceCode();
    if (keep) {
      config.devices[deviceId] = { ...(entry ?? { gateway: target.gateway, anonymous: true }), pending_token: proposed };
    }
    return { current, proposed, retry: earlier !== undefined, keep };
  });

  // 2. The call.
  let made: RotatedCode;
  try {
    made = await rotateAnonymousCode(target.gateway, deviceId, {
      token: first.current,
      proposed: first.proposed,
      gatewayToken: target.gatewayToken,
      ...(operatorToken !== undefined ? { operatorToken, revokePrevious } : {}),
    });
  } catch (err) {
    // A repeat of a call that did succeed, made after the old code's day was over (or from a config that was
    // promoted and then lost): the gateway no longer knows the old code, but the code proposed is its own.
    if (!operator && first.retry && err instanceof RotateRefusedError && first.current !== first.proposed) {
      made = await rotateAnonymousCode(target.gateway, deviceId, {
        token: first.proposed,
        proposed: first.proposed,
        gatewayToken: target.gatewayToken,
      });
    } else {
      throw err;
    }
  }

  // 3. The gateway holds it: it is the device's code here too. The file is read again, so that what another
  // command wrote in the meantime stays.
  const spaces: string[] = [];
  if (first.keep) {
    updateConfig(ctx.configPath, (config) => {
      const entry = config.devices[deviceId] ?? { gateway: target.gateway, anonymous: true };
      const { pending_token: _done, ...rest } = entry;
      config.devices[deviceId] = { ...rest, token: made.token };
      for (const [name, space] of Object.entries(config.spaces)) {
        if (space.gateway_device === deviceId) {
          space.remote_token = made.token;
          spaces.push(name);
        }
      }
    });
  }

  const revoked = operator && revokePrevious;
  const grace = made.previousValidMs !== undefined && made.previousValidMs > 0 ? formatDuration(made.previousValidMs) : "a day";
  if (ctx.json) {
    printJson({
      device: deviceId,
      rotated: true,
      repeated: made.repeated,
      saved: first.keep,
      ...(first.keep ? {} : { token: made.token }),
      previous_valid_ms: revoked ? 0 : (made.previousValidMs ?? null),
      spaces,
      config_path: ctx.configPath,
    });
    return;
  }
  if (first.keep) ctx.out(`${green("✓")} ${bold(deviceId)} has a new 25-character code, saved to ${dim(ctx.configPath)}${made.repeated ? dim(" (the gateway had it already)") : ""}`);
  else {
    ctx.out(`${green("✓")} ${bold(deviceId)} has a new 25-character code: ${bold(made.token)}`);
    ctx.out(yellow("  this machine does not hold the device, so the code is not saved: this is the only time it is shown"));
  }
  if (revoked) {
    ctx.out(yellow("  the old code stops working now: whatever holds it is refused until it is given the new one"));
    if (spaces.length > 0) ctx.out(`  spaces exposed as it: ${spaces.join(", ")} - stop and start each, so that it holds the new code`);
    ctx.out("  anything else that holds the old code (a running buddy, 'prime fleets' agent) - give it the new code and restart it");
    return;
  }
  ctx.out(dim(`  the old code keeps working for ${grace}`));
  if (spaces.length > 0) ctx.out(`  spaces exposed as it: ${spaces.join(", ")} - stop and start each within ${grace}, so that it holds the new code`);
  ctx.out(`  anything else that holds the old code (a running buddy, 'prime fleets' agent) - restart it within ${grace}`);
}

// ---- who may call this device's tools -----------------------------------------

/** The space --space names, with the directory its device keeps its callers file in. */
function spaceOf(ctx: Ctx): { name: string; secretDir: string } | undefined {
  const name = str(ctx.parsed, "space");
  if (name === undefined) return undefined;
  if (str(ctx.parsed, "callers") !== undefined) throw new UsageError("--space and --callers both name a callers file", "Use one of them.");
  const space = requireSpace(ctx.config, name);
  if (!space.secret_dir) {
    throw new UsageError(`space "${name}" has no callers file (it was made before spaces had one)`, "Delete it and create it again to give it one.");
  }
  return { name, secretDir: space.secret_dir };
}

/** The callers file this command works on: that of --space, or --callers, else the one the device on this machine reads. */
function callersFile(ctx: Ctx): string {
  const space = spaceOf(ctx);
  if (space) return spaceCallersFile(space.secretDir);
  return str(ctx.parsed, "callers") ?? callersPath(ctx.configPath);
}

/** Where the device that reads this callers file keeps its reply key: beside the file, or in the state directory of a space. */
function deviceStateDir(ctx: Ctx, callers: string): string {
  const space = spaceOf(ctx);
  return space ? spaceCallerStateDir(space.secretDir) : join(dirname(callers), "caller-auth");
}

/** The file's callers, or a usage error that names the file when it cannot be read. */
function callersOrFail(path: string) {
  try {
    return readCallers(path);
  } catch (err) {
    throw new UsageError(err instanceof Error ? err.message : String(err), "Fix or delete the file, then run the command again.");
  }
}

export async function devicesAllowCaller(ctx: Ctx): Promise<void> {
  const positionals = ctx.parsed.positionals.slice(2);
  const self = bool(ctx.parsed, "self");
  if (positionals.length > 1) throw new UsageError(`unexpected argument "${positionals[1]}"`);
  if (self === (positionals.length === 1)) {
    throw new UsageError(
      "give the public key to allow, or --self for this machine's own",
      "Usage: prime devices allow-caller <public-key> [--label <text>] [--tools a,b | --all-tools]   (the key is what a refused call prints)",
    );
  }
  let pub: Buffer;
  if (self) {
    pub = loadOrCreateCallerKey().publicKey;
  } else {
    const given = parsePublicKey(positionals[0]!);
    if (!given) {
      throw new UsageError(
        "that is not a public key",
        "Pass the caller's public key: 43-44 characters of base64, as printed by a refused call. A key id alone is not enough.",
      );
    }
    pub = given;
  }
  const toolsText = str(ctx.parsed, "tools");
  const tools = toolsText?.split(",").map((t) => t.trim()).filter(Boolean);
  // A restriction that names no tool must not silently mean "all of them".
  if (toolsText !== undefined && (tools?.length ?? 0) === 0) {
    throw new UsageError("--tools names no tool", "Give the tools the key may call, e.g. --tools read,write; to allow every tool use --all-tools.");
  }
  const allTools = bool(ctx.parsed, "all-tools");
  if (tools && allTools) throw new UsageError("--tools and --all-tools cannot be used together");
  const path = callersFile(ctx);
  const before = callersOrFail(path); // a malformed file is reported, not overwritten
  const { entry, added } = addCaller(path, {
    pub,
    ...(str(ctx.parsed, "label") !== undefined ? { label: str(ctx.parsed, "label")! } : {}),
    ...(tools ? { tools } : {}),
    ...(allTools ? { allTools: true } : {}),
  });
  if (ctx.json) {
    printJson({ key_id: entry.keyId, label: entry.label, tools: entry.tools ?? null, added, callers_file: path, first_key: before.length === 0 });
    return;
  }
  ctx.out(`${green("✓")} ${added ? "allowed" : "updated"} ${bold(entry.keyId)}${entry.label ? ` (${entry.label})` : ""}`);
  ctx.out(`  callers file  ${dim(path)}`);
  ctx.out(`  tools         ${entry.tools ? entry.tools.join(", ") : "all"}`);
  if (before.length === 0) {
    ctx.note(
      yellow("  this was the first key: a device that reads this file now refuses a call that is not signed by an allowed key") +
        dim("\n  (unless it was started with --caller-auth warn or off). Allow this machine's own key too, if it calls the device: prime devices allow-caller --self"),
    );
  }
}

/** What the pinned key of a device is, for `callers --device`. */
function pinReport(ctx: Ctx, deviceId: string): { gateway: string; key: string | null; forgotten?: boolean } {
  const gateway = targetFor(ctx, deviceId, overridesFrom(ctx.parsed)).gateway;
  try {
    if (bool(ctx.parsed, "forget")) return { gateway, key: null, forgotten: forgetDeviceKey(gateway, deviceId) };
    return { gateway, key: pinnedDeviceKey(gateway, deviceId) ?? null };
  } catch (err) {
    if (err instanceof PinsFileError) throw new UsageError(err.message);
    throw err;
  }
}

export async function devicesCallers(ctx: Ctx): Promise<void> {
  const deviceFlag = str(ctx.parsed, "device");
  if (bool(ctx.parsed, "forget") && deviceFlag === undefined) throw new UsageError("--forget needs --device <id>");
  const pin = deviceFlag !== undefined ? pinReport(ctx, assertDeviceId(deviceFlag)) : undefined;
  if (pin && bool(ctx.parsed, "forget")) {
    if (ctx.json) printJson({ device: deviceFlag, forgotten: pin.forgotten });
    else ctx.out(pin.forgotten ? `${green("✓")} forgot the key pinned for ${bold(deviceFlag!)}` : dim(`no key was pinned for ${deviceFlag}`));
    return;
  }
  const path = callersFile(ctx);
  const callers = callersOrFail(path);
  const keyPath = callerKeyPath();
  // This machine's own key is shown when it exists; listing must not make one.
  // Listing the callers does not depend on this machine's key being usable.
  let own: ReturnType<typeof loadOrCreateCallerKey> | undefined;
  let ownProblem: string | undefined;
  if (existsSync(keyPath)) {
    try {
      own = loadOrCreateCallerKey(keyPath);
    } catch (err) {
      ownProblem = err instanceof Error ? err.message : String(err);
    }
  }
  // The key this device signs its replies with, if it has made one: it is shown so that it can be compared, out of band,
  // with the key another machine pinned for it.
  let replyKey: { keyId: string; publicKeyB64: string } | undefined;
  const replyKeyFile = join(deviceStateDir(ctx, path), "device-ed25519.pem");
  if (existsSync(replyKeyFile)) {
    try {
      replyKey = loadOrCreateCallerKey(replyKeyFile);
    } catch {}
  }
  if (ctx.json) {
    printJson({
      callers_file: path,
      ...(pin ? { pinned: { device: deviceFlag, gateway: pin.gateway, key: pin.key } } : {}),
      ...(replyKey ? { device_reply_key: { key_id: replyKey.keyId, public_key: replyKey.publicKeyB64 } } : {}),
      this_machine: own ? { key_id: own.keyId, public_key: own.publicKeyB64 } : ownProblem ? { unusable: ownProblem } : null,
      callers: callers.map((c) => ({ key_id: c.keyId, label: c.label, added_at: c.addedAt, tools: c.tools ?? null })),
    });
    return;
  }
  if (callers.length === 0) {
    ctx.out(dim(`No callers allowed in ${path}`));
    ctx.out(dim("A device with no callers runs every call (a host device started with code-mcp's --push-root refuses unsigned calls from the start); allow one with: prime devices allow-caller <public-key>"));
  } else {
    ctx.out(table(["KEY", "LABEL", "ADDED", "TOOLS"], callers.map((c) => [bold(c.keyId), c.label || dim("-"), dim(c.addedAt || "-"), c.tools ? c.tools.join(", ") : dim("all")])));
  }
  if (own) ctx.note(dim(`this machine's caller key: ${own.keyId}  ${own.publicKeyB64}`));
  else if (ownProblem) ctx.note(dim(`this machine's caller key: unusable (${ownProblem})`));
  if (replyKey) ctx.note(dim(`the reply key of the device that uses this file: ${replyKey.keyId}  ${replyKey.publicKeyB64}`));
  if (pin) ctx.out(pin.key ? `pinned key of ${deviceFlag}: ${keyIdOf(Buffer.from(pin.key, "base64"))}  ${pin.key}` : dim(`no key is pinned for ${deviceFlag} yet (it is pinned at its first signed reply)`));
}

export async function devicesRevokeCaller(ctx: Ctx): Promise<void> {
  const positionals = ctx.parsed.positionals.slice(2);
  if (positionals.length === 0) throw new UsageError("missing <key-id>", "Usage: prime devices revoke-caller <key-id | public-key>   (see 'prime devices callers')");
  const given = positionals[0]!;
  // A public key is accepted for its id, so what was passed to allow-caller can be passed back.
  const raw = parsePublicKey(given);
  const keyId = raw ? keyIdOf(raw) : given;
  const path = callersFile(ctx);
  callersOrFail(path);
  const removed = removeCaller(path, keyId);
  const left = removed ? callersOrFail(path).length : undefined;
  if (ctx.json) {
    printJson({ key_id: keyId, removed, callers_file: path, ...(left === 0 ? { no_keys_left: true } : {}) });
    return;
  }
  ctx.out(removed ? `${green("✓")} revoked ${bold(keyId)}` : dim(`${keyId} was not in ${path}`));
  if (left === 0) {
    ctx.note(
      yellow("  no key is allowed now: a device that reads this file runs every call again, and logs the ones that are not signed") +
        dim("\n  (the default for a device with no keys, except a host device started with code-mcp's --push-root, which keeps refusing them). To keep refusing them on any other device, start it with --caller-auth enforce."),
    );
  }
}
