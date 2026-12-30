// `prime serve` - every tool of every known device, as ONE MCP server.
//
// Transports:
//   stdio (default)  newline-delimited JSON-RPC 2.0 on stdin/stdout - what
//                    Claude Code / Codex spawn: claude mcp add gateway -- prime serve
//                    Nothing but JSON-RPC is ever written to stdout; notes go to stderr.
//   --port <n>       Streamable HTTP: POST /mcp (JSON responses), GET -> 405.
//
// Devices come from the same place as "prime tools list"/"prime call": the config
// file (or the ids given as arguments), each resolved with the usual
// flag > environment > device entry > defaults precedence. Tool names are
// namespaced "<device>__<tool>" (see namespaceTools) and calls are routed back
// through GatewayClient, returning the device's result verbatim.

import { bool, num, str, strList } from "./args.ts";
import { CALLER_REFUSED_CODE, CallSigner, callerRefusedHint } from "./caller-key.ts";
import { GatewayClient } from "./client.ts";
import { type Ctx, fleetTargetFor, overridesFrom, targetFor } from "./context.ts";
import { McpError, UsageError } from "./errors.ts";
import { DEVICE_PUSH_TOOL_DEF, DEVICE_RUNNER, PUSH_TOOL, PUSH_TOOL_NAME, PushTool, type DevicePushTool } from "./fleet-push-tool.ts";
import { devicePushDisabled, openDevicePushDeps } from "./device-push-cli.ts";
import type { DevicePushDeps, DevicePushResult } from "./device-push.ts";
import { openPushDeps } from "./fleet-push-cli.ts";
import { pushRoots } from "./fleet-push-roots.ts";
import { pool } from "./pool.ts";
import { FLEET_PREFIX, assertDeviceId, isFleetRef, type Target, type TargetOverrides } from "./target.ts";

/** MCP tool name rule shared by Claude and Codex. */
export const TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const MAX_NAME = 64;
const SEPARATOR = "__";

/** Protocol revisions this server speaks (it uses nothing revision-specific). */
const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

/** How long a tools/list snapshot is reused before devices are asked again. */
export const LIST_TTL_MS = 15_000;
/** Background re-list (stdio only) so devices that come online later appear. */
const REFRESH_INTERVAL_MS = 60_000;
/** Listing must stay snappy: an offline device answers 503 at once anyway. */
const LIST_TIMEOUT_MS = 10_000;

export interface DeviceTool {
  deviceId: string;
  tool: Record<string, unknown> & { name: string };
  local?: true;
}

export interface ExposedTool {
  name: string;
  deviceId: string;
  toolName: string;
  definition: Record<string, unknown>;
  /** Answered by this process, not forwarded to the device (the `push` of a fleet). */
  local?: true;
}

/** Replace everything outside [a-zA-Z0-9_-] with "_" (dots included). */
export function sanitizeName(text: string): string {
  const cleaned = text.replace(/[^a-zA-Z0-9_-]/g, "_");
  return cleaned.length > 0 ? cleaned : "_";
}

function shortHash(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex").slice(0, 6);
}

/** What a tool name and a description call a target: a device by its id, a fleet (`fleet:<id>`) by the fleet's id. */
function labelOf(ref: string): string {
  return isFleetRef(ref) ? ref.slice(FLEET_PREFIX.length) : ref;
}

/**
 * Deterministic, collision-free tool names: "<device>__<tool>", sanitized.
 *
 * A name keeps its plain form unless it is too long or two (device, tool)
 * pairs sanitize to the same string; those get a hash suffix of their own
 * original (device, tool) pair, so the suffix does not depend on discovery
 * order - a device coming online later cannot rename another device's tools
 * (only a genuine collision with it can).
 */
export function namespaceTools(items: DeviceTool[]): ExposedTool[] {
  const bases = items.map((item) => `${sanitizeName(labelOf(item.deviceId))}${SEPARATOR}${sanitizeName(item.tool.name)}`);
  const counts = new Map<string, number>();
  for (const base of bases) counts.set(base, (counts.get(base) ?? 0) + 1);

  const used = new Set<string>();
  const out: ExposedTool[] = [];
  items.forEach((item, index) => {
    const base = bases[index]!;
    let name = base;
    if (counts.get(base)! > 1 || base.length > MAX_NAME) {
      const suffix = `_${shortHash(`${item.deviceId}\u0000${item.tool.name}`)}`;
      name = base.slice(0, MAX_NAME - suffix.length) + suffix;
    }
    // Last resort (a hash collision, or an exact duplicate tool on one device).
    for (let n = 2; used.has(name); n++) {
      const suffix = `_${n}`;
      name = name.slice(0, MAX_NAME - suffix.length) + suffix;
    }
    used.add(name);
    const description = typeof item.tool.description === "string" ? item.tool.description : "";
    out.push({
      name,
      deviceId: item.deviceId,
      toolName: item.tool.name,
      ...(item.local ? { local: true as const } : {}),
      definition: {
        ...item.tool,
        name,
        description: description ? `[${labelOf(item.deviceId)}] ${description}` : `[${labelOf(item.deviceId)}] ${item.tool.name}`,
        inputSchema:
          item.tool.inputSchema && typeof item.tool.inputSchema === "object" ? item.tool.inputSchema : { type: "object", properties: {} },
      },
    });
  });
  return out;
}

interface JsonRpcRequest {
  jsonrpc?: unknown;
  id?: unknown;
  method?: unknown;
  params?: unknown;
}

type JsonRpcResponse = Record<string, unknown>;

const rpcResult = (id: unknown, result: unknown): JsonRpcResponse => ({ jsonrpc: "2.0", id, result });
const rpcError = (id: unknown, code: number, message: string, data?: unknown): JsonRpcResponse => ({
  jsonrpc: "2.0",
  id: id ?? null,
  error: { code, message, ...(data !== undefined ? { data } : {}) },
});

export interface ServeOptions {
  deviceIds: string[];
  clientFor: (deviceId: string) => GatewayClient;
  version: string;
  note: (text: string) => void;
  listTtlMs?: number;
  /** Signs the calls; its key is named in the answer to a client whose call a device refused for want of a trusted key. */
  signer?: CallSigner;
  /** The `push` tool of the fleets among the devices: the fleet a device id is, and what answers its calls. */
  push?: { fleetOf: (deviceId: string) => string | undefined; tool: PushTool };
  /** The `push` tool of devices named on the command line, with an explicit `--push-root`: the devices it is listed for, and what answers its calls. */
  devicePush?: { devices: ReadonlySet<string>; tool: DevicePushTool };
}

/** The transport-independent MCP server: tool aggregation and routing. */
export class AggregateServer {
  private readonly opts: ServeOptions;
  private readonly clients = new Map<string, GatewayClient>();
  private snapshot: { at: number; tools: ExposedTool[] } | undefined;
  private inflight: Promise<ExposedTool[]> | undefined;
  private readonly state = new Map<string, "online" | "offline">();
  /** Called when the exposed tool set changes (stdio sends list_changed). */
  onToolsChanged: (() => void) | undefined;
  /** Sends a notification to the client (stdio only). */
  notify: ((message: unknown) => void) | undefined;
  private droppedRemotePush = new Set<string>();

  constructor(opts: ServeOptions) {
    this.opts = opts;
  }

  private client(deviceId: string): GatewayClient {
    let client = this.clients.get(deviceId);
    if (!client) {
      client = this.opts.clientFor(deviceId);
      this.clients.set(deviceId, client);
    }
    return client;
  }

  /** Current tools, re-listing the devices when the snapshot is stale. */
  async tools(force = false): Promise<ExposedTool[]> {
    const ttl = this.opts.listTtlMs ?? LIST_TTL_MS;
    if (!force && this.snapshot && Date.now() - this.snapshot.at < ttl) return this.snapshot.tools;
    if (!this.inflight) {
      this.inflight = this.refresh().finally(() => {
        this.inflight = undefined;
      });
    }
    return this.inflight;
  }

  private async listDevice(deviceId: string): Promise<DeviceTool[]> {
    const client = this.client(deviceId);
    const tools: DeviceTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page++) {
      const params = cursor ? { cursor } : {};
      const result = (await client.withHandshake(() => client.rpc("tools/list", params, { timeoutMs: LIST_TIMEOUT_MS }))) as
        | { tools?: unknown; nextCursor?: unknown }
        | undefined;
      for (const tool of Array.isArray(result?.tools) ? result!.tools : []) {
        if (tool && typeof tool === "object" && typeof (tool as { name?: unknown }).name === "string") {
          tools.push({ deviceId, tool: tool as DeviceTool["tool"] });
        }
      }
      cursor = typeof result?.nextCursor === "string" && result.nextCursor ? result.nextCursor : undefined;
      if (!cursor) break;
    }
    return tools;
  }

  private async refresh(): Promise<ExposedTool[]> {
    const ids = [...this.opts.deviceIds].sort();
    const listed = await pool(ids, 8, async (deviceId) => {
      try {
        const tools = await this.listDevice(deviceId);
        if (this.state.get(deviceId) !== "online") this.opts.note(`prime serve: ${deviceId} online (${tools.length} tools)`);
        this.state.set(deviceId, "online");
        return tools;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const previous = this.state.get(deviceId);
        if (previous === undefined) this.opts.note(`prime serve: skipping ${deviceId}: ${message}`);
        else if (previous === "online") this.opts.note(`prime serve: ${deviceId} went offline: ${message}`);
        this.state.set(deviceId, "offline");
        return [];
      }
    });
    const all = listed.flat();
    const push = this.opts.push;
    if (push) {
      for (const deviceId of ids) {
        if (!push.fleetOf(deviceId) || this.state.get(deviceId) !== "online") continue;
        // A tool of the fleet's own that is called `push` loses to this one: the name is the one a client learns.
        const at = all.findIndex((d) => d.deviceId === deviceId && d.tool.name === PUSH_TOOL_NAME && !d.local);
        if (at >= 0) {
          all.splice(at, 1);
          if (!this.droppedRemotePush.has(deviceId)) {
            this.droppedRemotePush.add(deviceId);
            this.opts.note(`prime serve: ${deviceId} has a tool called push: the local push tool is listed instead`);
          }
        }
        all.push({ deviceId, tool: PUSH_TOOL, local: true });
      }
    }
    const devicePush = this.opts.devicePush;
    if (devicePush) {
      for (const deviceId of ids) {
        if (!devicePush.devices.has(deviceId) || this.state.get(deviceId) !== "online") continue;
        // A tool of the device's own that is called `push` loses to this one: the name is the one a client learns.
        const at = all.findIndex((d) => d.deviceId === deviceId && d.tool.name === PUSH_TOOL_NAME && !d.local);
        if (at >= 0) {
          all.splice(at, 1);
          if (!this.droppedRemotePush.has(deviceId)) {
            this.droppedRemotePush.add(deviceId);
            this.opts.note(`prime serve: ${deviceId} has a tool called push: the local push tool is listed instead`);
          }
        }
        all.push({ deviceId, tool: DEVICE_PUSH_TOOL_DEF, local: true });
      }
    }
    const tools = namespaceTools(all);
    const before = this.snapshot?.tools.map((t) => t.name).join("\n");
    this.snapshot = { at: Date.now(), tools };
    if (before !== undefined && before !== tools.map((t) => t.name).join("\n")) this.onToolsChanged?.();
    return tools;
  }

  /** Handle one parsed JSON-RPC message; undefined = no response (notification). */
  async handle(message: unknown): Promise<JsonRpcResponse | undefined> {
    if (!message || typeof message !== "object" || Array.isArray(message)) {
      return rpcError(null, -32600, "Invalid Request");
    }
    const req = message as JsonRpcRequest;
    const isNotification = !("id" in req) || req.id === undefined;
    if (typeof req.method !== "string") {
      // A response to a server->client request, or garbage: never answer it.
      if (isNotification || "result" in req || "error" in req) return undefined;
      return rpcError(req.id, -32600, "Invalid Request");
    }
    if (isNotification) return undefined; // notifications/initialized, cancelled, ...
    const id = req.id;
    const params = (req.params && typeof req.params === "object" ? req.params : {}) as Record<string, unknown>;

    switch (req.method) {
      case "initialize": {
        const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
        return rpcResult(id, {
          protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: this.onToolsChanged !== undefined } },
          serverInfo: { name: "prime", title: "Prime devices", version: this.opts.version },
          instructions:
            "Tools of every device connected to Prime. Each tool name is <device>__<tool>; the description starts with [<device-id>].",
        });
      }
      case "ping":
        return rpcResult(id, {});
      case "tools/list": {
        const tools = await this.tools();
        return rpcResult(id, { tools: tools.map((t) => t.definition) });
      }
      case "tools/call": {
        const name = typeof params.name === "string" ? params.name : "";
        let target = (await this.tools()).find((t) => t.name === name);
        // The client may know a tool from an older listing that we have not
        // refreshed yet (or a device just came online): look once more.
        if (!target) target = (await this.tools(true)).find((t) => t.name === name);
        if (!target) return rpcError(id, -32602, `Unknown tool: ${name}`);
        if (target.local) {
          const fleet = this.opts.push?.fleetOf(target.deviceId);
          const device = this.opts.devicePush?.devices.has(target.deviceId) === true;
          if ((!fleet || !this.opts.push) && !device) return rpcError(id, -32602, `Unknown tool: ${name}`);
          const meta = params._meta && typeof params._meta === "object" ? (params._meta as Record<string, unknown>) : undefined;
          const token = typeof meta?.progressToken === "string" || typeof meta?.progressToken === "number" ? (meta.progressToken as string | number) : undefined;
          if (fleet && this.opts.push) return rpcResult(id, await this.opts.push.tool.call(fleet, params.arguments, token));
          return rpcResult(id, await this.opts.devicePush!.tool.call(target.deviceId, params.arguments, token));
        }
        try {
          const result = await this.client(target.deviceId).callTool(target.toolName, params.arguments ?? {});
          return rpcResult(id, result ?? { content: [] });
        } catch (err) {
          if (err instanceof McpError) {
            // A device that only runs signed calls says so; the client that reads this can tell its user what to run.
            const hint = err.code === CALLER_REFUSED_CODE ? ` (${callerRefusedHint(this.opts.signer)})` : "";
            return rpcError(id, err.code, err.message + hint, err.data);
          }
          // Transport failure (offline, timeout, auth): a tool-level error the
          // model can read and react to, rather than a protocol failure.
          const message = err instanceof Error ? err.message : String(err);
          return rpcResult(id, { content: [{ type: "text", text: `prime serve: ${target.deviceId}: ${message}` }], isError: true });
        }
      }
      default:
        return rpcError(id, -32601, `Method not found: ${req.method}`);
    }
  }

  /** Handle a raw JSON text (single message or batch); undefined = nothing to send. */
  async handleText(text: string): Promise<unknown> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return rpcError(null, -32700, "Parse error");
    }
    if (Array.isArray(parsed)) {
      if (parsed.length === 0) return rpcError(null, -32600, "Invalid Request");
      const responses = (await Promise.all(parsed.map((m) => this.handle(m)))).filter((r) => r !== undefined);
      return responses.length > 0 ? responses : undefined;
    }
    return this.handle(parsed);
  }
}

// ---- transports --------------------------------------------------------------

async function serveStdio(server: AggregateServer, note: (t: string) => void): Promise<void> {
  const write = (value: unknown) => {
    // JSON.stringify without indentation never emits a raw newline.
    process.stdout.write(`${JSON.stringify(value)}\n`);
  };
  server.onToolsChanged = () => write({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
  server.notify = write;
  const timer = setInterval(() => {
    server.tools(true).catch(() => {});
  }, REFRESH_INTERVAL_MS);
  timer.unref();

  const pending = new Set<Promise<void>>();
  const decoder = new TextDecoder();
  let buffer = "";
  const dispatch = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    // Requests run concurrently: a long tools/call must not block a ping.
    const job = server
      .handleText(trimmed)
      .then((response) => {
        if (response !== undefined) write(response);
      })
      .catch((err) => note(`prime serve: internal error: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => pending.delete(job));
    pending.add(job);
  };
  // process.stdin, not Bun.stdin.stream(): the latter can leave a piped stdin
  // unread on Windows, and a server that exits at once is no server.
  for await (const chunk of process.stdin) {
    buffer += decoder.decode(typeof chunk === "string" ? new TextEncoder().encode(chunk) : (chunk as Uint8Array), { stream: true });
    let index: number;
    while ((index = buffer.indexOf("\n")) !== -1) {
      dispatch(buffer.slice(0, index));
      buffer = buffer.slice(index + 1);
    }
  }
  dispatch(buffer + decoder.decode());
  await Promise.all(pending);
  clearInterval(timer);
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function isLoopback(host: string): boolean {
  return LOOPBACK.has(host.toLowerCase()) || /^127\./.test(host);
}

/** Origin allowed for a loopback server (DNS-rebinding protection, per the MCP spec). */
function originAllowed(origin: string | null): boolean {
  if (!origin) return true;
  try {
    return isLoopback(new URL(origin).hostname);
  } catch {
    return false;
  }
}

export function startHttp(server: AggregateServer, host: string, port: number): ReturnType<typeof Bun.serve> {
  const loopback = isLoopback(host);
  return Bun.serve({
    hostname: host,
    port,
    idleTimeout: 0, // tool calls may run for minutes
    maxRequestBodySize: 8 * 1024 * 1024, // MCP documents are small; keep one request from buffering unbounded text
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname !== "/mcp") return Response.json({ error: "not found", hint: "POST JSON-RPC to /mcp" }, { status: 404 });
      if (loopback && !originAllowed(request.headers.get("origin"))) {
        return Response.json({ error: "forbidden origin" }, { status: 403 });
      }
      if (request.method !== "POST") {
        // No server-initiated stream (GET) and no sessions (DELETE).
        return new Response(null, { status: 405, headers: { allow: "POST" } });
      }
      const response = await server.handleText(await request.text());
      if (response === undefined) return new Response(null, { status: 202 });
      return Response.json(response);
    },
  });
}

/**
 * What the push tool opens for a fleet: a device that is the fleet itself (reached with the fleet's own token) is used as it is, any other is resolved as this
 * machine's caller; and the tool has no `--allow-secret`, whatever the command line or a resume file once said.
 */
export function makePushOpen(
  ctx: Ctx,
  targets: ReadonlyMap<string, Target>,
  open: typeof openPushDeps = openPushDeps,
): (fleet: string, io: Parameters<typeof openPushDeps>[2]) => ReturnType<typeof openPushDeps> {
  return (fleet, io) => {
    // A fleet named on the command line was resolved at the start (its caller device is known): that is used, not asked for again.
    const named = targets.get(FLEET_PREFIX + fleet);
    const buddy = named ?? [...targets.values()].find((t) => t.fleetBuddy === true && t.deviceId === fleet);
    return open(ctx, fleet, { ...io, allowSecret: false }, buddy);
  };
}

/**
 * What the push tool opens for a device: the target resolved at the start (a device named on the command line), and the tool has no `--allow-secret`,
 * whatever the command line or a resume file once said.
 */
export function makeDevicePushOpen(
  ctx: Ctx,
  targets: ReadonlyMap<string, Target>,
  open: typeof openDevicePushDeps = openDevicePushDeps,
): (device: string, io: Parameters<typeof openDevicePushDeps>[2]) => Promise<DevicePushDeps> {
  return (device, io) => open(ctx, device, { ...io, allowSecret: false }, targets.get(device));
}

/**
 * The devices that get a `<device>__push` tool: only devices named on the command line, and only when `--push-root` is given explicitly (the tool reads local
 * files, so it is never derived from the directory `prime serve` started in), and never a fleet, a device reached by a local URL, or when
 * `PRIME_DEVICE_PUSH=off`. Whether a device is online is judged when the tools are listed.
 */
export function devicePushSetup(
  ctx: Ctx,
  o: { cwd: string; http: boolean; named: readonly string[]; targets: ReadonlyMap<string, Target>; note: (t: string) => void },
): { roots: string[]; devices: Set<string> } | undefined {
  const flags = strList(ctx.parsed, "push-root");
  if (o.named.length === 0 || flags.length === 0) return undefined;
  if (devicePushDisabled()) {
    o.note("prime serve: push to a device is off (PRIME_DEVICE_PUSH=off)");
    return undefined;
  }
  const devices = new Set<string>();
  for (const name of o.named) {
    if (isFleetRef(name)) continue;
    const t = o.targets.get(name);
    if (!t || t.fleet || t.fleetBuddy || t.localUrl) continue;
    devices.add(name);
  }
  if (devices.size === 0) return undefined;
  const roots = pushRoots({ cwd: o.cwd, flags, http: o.http });
  if (roots.off !== undefined) {
    o.note(roots.off);
    return undefined;
  }
  return { roots: roots.roots, devices };
}

/** The roots a push reads from, or nothing (with the reason on stderr once) when this server offers no push tool. */
function pushSetup(ctx: Ctx, o: { cwd: string; http: boolean; note: (t: string) => void; fleetOf: (id: string) => string | undefined; deviceIds: string[] }): { roots: string[] } | undefined {
  if (!o.deviceIds.some((id) => o.fleetOf(id) !== undefined)) return undefined;
  const roots = pushRoots({ cwd: o.cwd, flags: strList(ctx.parsed, "push-root"), http: o.http, disabled: (process.env.PRIME_FLEET_PUSH ?? "").trim().toLowerCase() === "off" });
  if (roots.off !== undefined) {
    o.note(roots.off);
    return undefined;
  }
  return { roots: roots.roots };
}

/**
 * The targets `prime serve` aggregates, by the name each is served under: a device by its id, a fleet by `fleet:<id>` (named so, or named as the bare fleet id
 * when no configured device has that name and this machine is a member or a caller of that fleet). A name that is neither is refused with the way to say it.
 */
export async function serveTargets(ctx: Ctx, names: readonly string[], overrides: TargetOverrides): Promise<Map<string, Target>> {
  const targets = new Map<string, Target>();
  for (const given of names) {
    let ref = given;
    if (!isFleetRef(given) && ctx.config.devices[given] === undefined) {
      // Not a device of this config: a fleet, if the fleet knows this machine.
      try {
        targets.set(FLEET_PREFIX + given, await fleetTargetFor(ctx, given, overrides));
        continue;
      } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        throw new UsageError(`"${given}" is not a configured device; for a fleet use ${FLEET_PREFIX}${given}`, `Not a fleet this machine can call either (${why}).`);
      }
    }
    if (isFleetRef(given)) targets.set(ref, await fleetTargetFor(ctx, given.slice(FLEET_PREFIX.length), overrides));
    else {
      ref = assertDeviceId(given);
      targets.set(ref, targetFor(ctx, ref, overrides));
    }
  }
  return targets;
}

/** The fleet a served name is: a `fleet:<id>` name, or a device that is the fleet itself (reached with the fleet's own token). */
export function fleetOfTargets(targets: ReadonlyMap<string, Target>): (id: string) => string | undefined {
  return (id) => {
    if (isFleetRef(id)) return id.slice(FLEET_PREFIX.length);
    const t = targets.get(id);
    return t && (t.fleet || t.fleetBuddy) ? (t.fleet ?? t.deviceId) : undefined;
  };
}

export async function serveCommand(ctx: Ctx, version: string): Promise<void> {
  const positionals = ctx.parsed.positionals.slice(1);
  const overrides = overridesFrom(ctx.parsed);
  const port = num(ctx.parsed, "port");
  const hostFlag = str(ctx.parsed, "host");
  const host = hostFlag ?? "127.0.0.1";
  if (hostFlag !== undefined && port === undefined) throw new UsageError("--host requires --port (stdio is the default transport)");
  if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) throw new UsageError(`invalid --port ${port}`);
  if (!isLoopback(host) && !bool(ctx.parsed, "allow-remote")) {
    throw new UsageError(
      `refusing to listen on non-loopback address ${host}`,
      "prime serve has no authentication and exposes every device's tools (shell included). Add --allow-remote if you really mean it.",
    );
  }

  // stdout belongs to the protocol in stdio mode: route stray logging away.
  const stdio = port === undefined;
  if (stdio) console.log = console.error;
  const note = (text: string) => ctx.note(text);

  // Resolve every target up front so a broken config fails loudly at start.
  const targets = await serveTargets(ctx, positionals.length > 0 ? positionals : Object.keys(ctx.config.devices).sort(), overrides);
  const deviceIds = [...targets.keys()].sort();
  const signer = new CallSigner({ warn: note });
  const e2ee = bool(ctx.parsed, "e2ee");
  const fleetOf = fleetOfTargets(targets);
  const push = pushSetup(ctx, { cwd: process.cwd(), http: !stdio, note, fleetOf, deviceIds });
  const devicePush = devicePushSetup(ctx, { cwd: process.cwd(), http: !stdio, named: positionals, targets, note });
  const server: AggregateServer = new AggregateServer({
    deviceIds,
    clientFor: (id) => new GatewayClient(targets.get(id)!, { signer, ...(e2ee ? { e2ee: {} } : {}) }),
    version,
    note,
    signer,
    ...(push
      ? {
          push: {
            fleetOf,
            tool: new PushTool({
              roots: push.roots,
              cwd: process.cwd(),
              open: makePushOpen(ctx, targets),
              note,
              progress: (token, p) => server.notify?.({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, ...p } }),
            }),
          },
        }
      : {}),
    ...(devicePush
      ? {
          devicePush: {
            devices: devicePush.devices,
            tool: new PushTool<DevicePushDeps, DevicePushResult>(
              {
                roots: devicePush.roots,
                cwd: process.cwd(),
                open: makeDevicePushOpen(ctx, targets),
                note,
                progress: (token, p) => server.notify?.({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, ...p } }),
              },
              DEVICE_RUNNER,
            ),
          },
        }
      : {}),
  });
  if (deviceIds.length === 0) {
    note("prime serve: no devices configured - serving an empty tool list (add one with 'prime connect' or 'prime devices connect').");
  }

  if (stdio) {
    // Warm the tool list without delaying initialize.
    void server.tools().catch(() => {});
    await serveStdio(server, note);
    return;
  }

  const http = startHttp(server, host, port);
  const where = `http://${host.includes(":") && !host.startsWith("[") ? `[${host}]` : host}:${http.port}/mcp`;
  if (!isLoopback(host)) {
    process.stderr.write(`WARNING: prime serve is listening on ${host} WITHOUT authentication - anyone who can reach it can run every device's tools.\n`);
  }
  process.stderr.write(`prime serve: listening on ${where} (${deviceIds.length} device${deviceIds.length === 1 ? "" : "s"}); Ctrl-C to stop\n`);
  void server.tools().catch(() => {});
  await new Promise<void>((resolve) => {
    const stop = () => {
      http.stop(true);
      resolve();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
}
