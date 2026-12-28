#!/usr/bin/env bun
// prime - command line client for the Prime gateway.
//
// Command surface:
//   prime connect [--gateway <url>]     this machine as an anonymous device (runs code-mcp)
//   prime serve [--port <n>]           all devices' tools as one MCP server
//   prime devices connect|disconnect|status|list|rotate-code
//   prime tools   list|view|call
//   prime files   list|upload|download
//   prime mails   address|list|view|send|rm|wait
//   prime code-mcp [flags]             (advanced) the bundled device buddy
//   prime service install|uninstall|status   code-mcp as a user service
//   prime help [topic]
//
// Aliases: `prime` (bare) shows help; `prime call ...` === `prime tools call ...`.

import { bool, flag, parseArgs, str, type FlagSpec } from "./args.ts";
import { fleetFlagsFor } from "./fleet-flags.ts";
import { SHOW_SECRETS_FLAG, SPACE_CREATE_FLAGS } from "./space-flags.ts";
import { runCodeMcp } from "./code-mcp-host.ts";
import { serviceInstall, serviceStatusCommand, serviceUninstall } from "./service-command.ts";
import { connectCommand } from "./connect.ts";
import { vaultsCommand } from "./vaults.ts";
import { serveCommand } from "./serve.ts";
import { type Ctx, makeCtx } from "./context.ts";
import { defaultConfigPath } from "./config.ts";
import {
  devicesAllowCaller,
  devicesCallers,
  devicesConnect,
  devicesDisconnect,
  devicesList,
  devicesRevokeCaller,
  devicesRotateCode,
  devicesStatus,
} from "./devices.ts";
import { devicesPush } from "./device-push-cli.ts";
import { DEVICE_PUSH_FLAGS, EXPECT_KEY_FLAG, SERVE_PUSH_ROOT_FLAG, SPACE_UPGRADE_FLAGS } from "./device-push-flags.ts";
import { filesDownload, filesList, filesUpload } from "./files.ts";
import { mailFlagsFor } from "./mail-flags.ts";
import { mailsAddress, mailsE2ee, mailsList, mailsRm, mailsSend, mailsView, mailsWait } from "./mails.ts";
import { EXIT, exitCodeOf, hintOf, UsageError } from "./errors.ts";
import { TOPIC_HINT, helpFor, rootHelp, usageLine } from "./help.ts";
import { dim, initColor, red } from "./output.ts";
import { toolsCall, toolsList, toolsView } from "./tools.ts";
import { fleetSpaceNames, isSpaceCommand, spacesCreate, spacesRefreshFleet, spacesShow, spacesDelete, spacesDoctor, spacesEnter, spacesList, spacesLogs, spacesPruneImages, spacesStart, spacesStop, spacesTop, spacesUpgrade } from "./spaces.ts";
import {
  fleetsAgent,
  fleetsApprove,
  fleetsCreate,
  fleetsInvite,
  fleetsJoin,
  fleetsList,
  fleetsLeave,
  fleetsMembers,
  fleetsPending,
  fleetsRemove,
  fleetsReap,
  fleetsRotateKey,
  fleetsSecure,
  fleetsWitness,
  prepareFleetCredentials,
  fleetsRevoke,
  fleetsRevokeDevice,
  fleetsSet,
  fleetsDelete,
  fleetsStatus,
  fleetsSync,
  fleetsRoster,
  fleetsLog,
  fleetsSecrets,
  fleetsSnapshots,
  fleetsTrust,
} from "./fleets.ts";
import { fleetsPush } from "./fleet-push-cli.ts";
import { refreshCommandAfterUpdate, removeStaleWindowsBinary, renderUpdate, runUpdate } from "./update.ts";
import type { AgentRestart } from "./fleet-daemon.ts";
import { agentRestartJson } from "./fleet-agent-handover.ts";

// Replaced at build time by scripts/build.ts (--define). The fallback keeps
// `bun run src/index.ts` working during development.
const VERSION = process.env.MCP_CLI_VERSION ?? "26.12.28+3-dev";

// ---- per-command flag sets -------------------------------------------------

/** The most that the hidden worker route reads from stdin as its job. */
const MAX_WORKER_JOB_BYTES = 64 * 1024;

const GATEWAY_FLAGS: FlagSpec[] = [
  flag("gateway", "string", "Gateway origin, e.g. https://gw.example.dev", { placeholder: "<url>" }),
  flag("gateway-token", "string", "Gateway credential (Authorization: Bearer)", { placeholder: "<token>" }),
  flag("oauth-token", "string", "OAuth access token (Authorization: Bearer; same as PRIME_OAUTH_TOKEN)", { placeholder: "<token>" }),
  flag("token", "string", "Device token (X-Device-Token)", { placeholder: "<token>" }),
  flag("timeout", "number", "Per-request timeout in milliseconds", { placeholder: "<ms>" }),
];

const ROTATE_FLAGS: FlagSpec[] = [
  ...GATEWAY_FLAGS,
  flag("operator", "boolean", "Ask as the gateway's operator: no code of the device is needed, and a lock on it does not stop this"),
  flag("operator-token", "string", "The gateway's fleet operator credential (FLEET_OPERATOR_TOKEN), for --operator", { placeholder: "<token>" }),
  flag("revoke-previous", "boolean", "With --operator: the device's old code stops working now, not after a day (for a code that has leaked)"),
];

const CONNECT_FLAGS: FlagSpec[] = [
  ...GATEWAY_FLAGS,
  flag("no-verify", "boolean", "Skip the reachability probe after saving"),
  flag("set-default", "boolean", "Also store the given values as defaults"),
  flag("fleet", "boolean", "The id is a fleet, reached with its fleet token (calls are signed for the fleet)"),
  EXPECT_KEY_FLAG,
];

const LIST_FLAGS: FlagSpec[] = [
  flag("no-probe", "boolean", "Do not probe devices (instant, offline listing)"),
  flag("timeout", "number", "Probe timeout in milliseconds", { placeholder: "<ms>" }),
];

const CALLERS_FLAGS: FlagSpec[] = [
  flag("callers", "string", "The callers file to use (default: callers.json beside the config)", { placeholder: "<path>" }),
  flag("space", "string", "Work on the callers of this space (the file its device reads)", { placeholder: "<name>" }),
];

const CALLERS_LIST_FLAGS: FlagSpec[] = [
  ...CALLERS_FLAGS,
  flag("device", "string", "Show the key pinned for this device's replies (compare it with the one the device shows)", { placeholder: "<id>" }),
  flag("forget", "boolean", "With --device: forget the pinned key; the next signed reply pins again"),
  flag("gateway", "string", "Gateway origin of that device", { placeholder: "<url>" }),
];

const ALLOW_CALLER_FLAGS: FlagSpec[] = [
  ...CALLERS_FLAGS,
  flag("label", "string", "A name for the key, to tell it apart in 'prime devices callers'", { placeholder: "<text>" }),
  flag("tools", "string", "Allow only these tools, comma separated (default: all)", { placeholder: "<a,b>" }),
  flag("self", "boolean", "Allow this machine's own caller key"),
  flag("all-tools", "boolean", "Lift a restriction to some tools: the key may call every tool"),
];

const TOOL_FLAGS: FlagSpec[] = [
  ...GATEWAY_FLAGS,
  flag("handshake", "string", "When to send the MCP initialize handshake: auto|always|never", { placeholder: "<mode>" }),
  flag("fleet", "boolean", "The device id is a fleet, reached with its fleet token (calls are signed for the fleet)"),
  flag("e2ee", "boolean", "Seal calls end-to-end to the device (HPKE); the gateway sees only ciphertext"),
];

const CALL_FLAGS: FlagSpec[] = [
  ...TOOL_FLAGS,
  flag("file", "string", "Read the call specification from a JSON file ('-' = stdin); repeatable", { short: "f", placeholder: "<path>", repeatable: true }),
  flag("stdin", "boolean", "Read the call specification from stdin"),
  flag("arg", "string", "Set one argument as name=value, no JSON quoting needed; repeatable", { placeholder: "<name=value>", repeatable: true }),
  flag("parallel", "boolean", "Run multiple calls concurrently (default: sequential)"),
  flag("concurrency", "number", "Max calls in flight with --parallel (default 8)", { placeholder: "<n>" }),
  flag("device", "string", "Force the device id for an ambiguous label", { placeholder: "<id>" }),
  flag("tool", "string", "Force the tool name for an ambiguous label", { placeholder: "<name>" }),
  flag("no-sign", "boolean", "Do not sign the calls with this machine's caller key (debugging)"),
];

const VIEW_FLAGS: FlagSpec[] = [...TOOL_FLAGS, flag("device", "string", "Force the device id", { placeholder: "<id>" }), flag("tool", "string", "Force the tool name", { placeholder: "<name>" })];

const VAULTS_FLAGS: FlagSpec[] = [
  flag("value", "string", "Value for a non-secret entry", { placeholder: "<value>" }),
  flag("stdin", "boolean", "Read the value (or otpauth URI) from stdin"),
  flag("uri", "string", "otpauth:// URI for a code entry", { placeholder: "<uri>" }),
  flag("reveal", "boolean", "Print the raw value instead of masking it"),
  flag("all", "boolean", "Select every company (assign)"),
  flag("clear", "boolean", "Clear the vault assignment"),
  flag("keychain", "boolean", "Store the vault key in the OS keychain (may ask for authorization)"),
  flag("allow-host", "string", "Host the broker may use this secret/code with (repeatable)", { placeholder: "<host>", repeatable: true }),
  flag("vault-kind", "string", "Limit the assignment to values, secrets or codes (repeatable)", { placeholder: "<kind>", repeatable: true }),
  flag("trusted", "boolean", "Allow secrets/codes into this space (only for trusted clients)"),
];

const SPACE_TOP_FLAGS: FlagSpec[] = [
  flag("interval", "number", "Refresh interval in seconds (default 2)", { placeholder: "<s>" }),
  flag("limit", "number", "Process rows to show (default 15)", { placeholder: "<n>" }),
  flag("once", "boolean", "Print one snapshot and exit"),
  flag("allow-rootful", "boolean", "Permit rootful docker (not recommended)"),
];

const SPACE_LIFECYCLE_FLAGS: FlagSpec[] = [
  SHOW_SECRETS_FLAG,
  flag("allow-rootful", "boolean", "Permit rootful docker (not recommended)"),
  flag("allow-no-limits", "boolean", "Start even if cpu/memory limits cannot be enforced"),
  flag("gateway-token", "string", "Gateway credential, only if the gateway needs one", { placeholder: "<token>" }),
];

const SPACE_ENTER_FLAGS: FlagSpec[] = [
  flag("allow-rootful", "boolean", "Permit rootful docker (not recommended)"),
  flag("shell", "string", "Shell to open (default: /bin/bash)", { placeholder: "<path>" }),
];

const SPACE_PRUNE_FLAGS: FlagSpec[] = [
  flag("yes", "boolean", "Delete the images (without it nothing is deleted: it lists what would be)"),
];

const SPACE_LIST_FLAGS: FlagSpec[] = [
  SHOW_SECRETS_FLAG,
  flag("allow-rootful", "boolean", "Permit rootful docker (not recommended)"),
];

const FILES_TARGET_FLAGS: FlagSpec[] = [
  flag("device", "string", "Device id whose files to use (default: the code-mcp section's id)", { placeholder: "<id>" }),
  flag("gateway", "string", "Gateway origin", { placeholder: "<url>" }),
  flag("token", "string", "Device token", { placeholder: "<token>" }),
  flag("timeout", "number", "Per-request timeout in milliseconds", { placeholder: "<ms>" }),
  flag("e2ee-key-file", "string", "Local key for files --e2ee (default: file-e2ee.key beside the config, or PRIME_FILE_E2EE_KEY)", { placeholder: "<path>" }),
];

const FILES_LIST_FLAGS: FlagSpec[] = [
  ...FILES_TARGET_FLAGS,
  flag("show-keys", "boolean", "Print each protected file's key (owner only)"),
];

const FILES_UPLOAD_FLAGS: FlagSpec[] = [
  ...FILES_TARGET_FLAGS,
  flag("e2ee", "boolean", "Encrypt the file and its metadata on this machine before upload; the gateway stores ciphertext only"),
  flag("name", "string", "Stored file name (default: the path's basename)", { placeholder: "<name>" }),
  flag("key", "string", "Protect the file with this key; downloads then need --key", { placeholder: "<key>" }),
  flag("content-type", "string", "MIME type (default: from the file)", { placeholder: "<type>" }),
  flag("expires-in", "number", "Lifetime in seconds (default: the server maximum)", { placeholder: "<seconds>" }),
  flag("expiry-days", "number", "Lifetime in days", { placeholder: "<days>" }),
];

const FILES_DOWNLOAD_FLAGS: FlagSpec[] = [
  ...FILES_TARGET_FLAGS,
  flag("output", "string", "Write to this path (- for stdout; default: the stored name)", { short: "o", placeholder: "<path>" }),
  flag("key", "string", "File key for a protected file", { placeholder: "<key>" }),
  flag("resume", "boolean", "Continue a partial download (needs -o <path>)"),
  flag("force", "boolean", "Overwrite an existing output file"),
];

const ANON_CONNECT_FLAGS: FlagSpec[] = [
  flag("gateway", "string", "Gateway origin (default: saved default, else https://prime.tuanm.workers.dev)", { placeholder: "<url>" }),
  flag("gateway-token", "string", "Gateway credential, only for gateways that require one", { placeholder: "<token>" }),
  flag("new", "boolean", "Register a fresh anonymous device instead of reusing the saved one"),
  flag("no-start", "boolean", "Register/reuse and print the credentials, but do not run code-mcp"),
  flag("port", "number", "Local port for code-mcp's own HTTP listener (default: a free port)", { placeholder: "<n>" }),
];

const SERVE_FLAGS: FlagSpec[] = [
  ...GATEWAY_FLAGS,
  flag("port", "number", "Serve Streamable HTTP on this port instead of stdio", { placeholder: "<n>" }),
  flag("host", "string", "Address for --port (default 127.0.0.1)", { placeholder: "<addr>" }),
  flag("allow-remote", "boolean", "Permit a non-loopback --host (no authentication!)"),
  flag("e2ee", "boolean", "Seal every call end-to-end to its device (HPKE); the gateway sees only ciphertext"),
  SERVE_PUSH_ROOT_FLAG,
];

const UPDATE_FLAGS: FlagSpec[] = [
  flag("check", "boolean", "Only report whether a newer release exists"),
  flag("force", "boolean", "Reinstall even when the version is already current"),
  flag("no-spaces", "boolean", "Leave the spaces on the image they have"),
  flag("allow-rootful", "boolean", "Permit rootful docker when the fleet's spaces are moved"),
  flag("allow-no-limits", "boolean", "Start the fleet's spaces even if cpu/memory limits cannot be enforced"),
  flag("to", "string", "Install to this path instead of replacing the running binary", { placeholder: "<path>" }),
  flag("release-version", "string", "Install this specific version instead of the newest", { placeholder: "<version>" }),
];

// ---- help ------------------------------------------------------------------

function showHelp(text: string | undefined, topic: string, sub?: string): void {
  if (text) {
    process.stdout.write(`${text.trimEnd()}\n`);
    return;
  }
  process.stderr.write(`${red("prime:")} unknown command "${[topic, sub].filter(Boolean).join(" ")}"\n`);
  process.stderr.write(`${TOPIC_HINT}\n`);
  process.exitCode = EXIT.USAGE;
}

// ---- main ------------------------------------------------------------------

async function main(argv: string[]): Promise<void> {
  if (argv.length === 0) {
    process.stdout.write(rootHelp().trimEnd() + "\n");
    return;
  }
  // Hidden: the host-side vault broker. Started on demand by prime spaces.
  if (argv[0] === "__vault-broker") {
    const { brokerMain } = await import("./vault-broker.ts");
    await brokerMain();
    return;
  }
  // Hidden: the host-side fleet agent. Started on demand by prime spaces.
  if (argv[0] === "__fleet-agent") {
    const { runFleetAgent } = await import("./fleet-daemon.ts");
    const configPath = str(parseArgs(argv.slice(1), []), "config") ?? defaultConfigPath();
    await runFleetAgent(configPath);
    return;
  }
  // Hidden: the JavaScript child used by the run tool. It shares stdin/stdout
  // with the parent over a small JSON protocol and must not parse normal CLI args.
  if (argv[0] === "__run-sandbox") {
    const { runSandboxChild } = await import("./run-tool.ts");
    await runSandboxChild();
    return;
  }
  // Hidden: the child of a device's push: it reads one job from stdin, writes JSON lines to stdout, and
  // is started by code-mcp (`[...selfCommand(), "__device-push-worker"]`). Nothing to do for a person at a
  // terminal, so that is refused rather than waited on.
  if (argv[0] === "__device-push-worker") {
    if (process.stdin.isTTY) {
      process.stderr.write("prime: __device-push-worker is started by prime's device push and reads its job from stdin\n");
      process.exitCode = EXIT.USAGE;
      return;
    }
    const { deviceWorkerMain } = await import("./device-push-worker.ts");
    // A host device's worker outlives code-mcp, and must still release the root lock and write its result when that has gone: the handlers above, which
    // end the process quietly on a closed pipe (right for `prime tools list | head`), are replaced by ones that do nothing.
    for (const stream of [process.stdout, process.stderr]) {
      stream.removeAllListeners("error");
      stream.on("error", () => undefined);
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of process.stdin) {
      size += (chunk as Buffer).length;
      // a job is under 1 KiB
      if (size > MAX_WORKER_JOB_BYTES) {
        process.stderr.write("device push worker: the job is too large\n");
        process.exitCode = EXIT.USAGE;
        return;
      }
      chunks.push(chunk as Buffer);
    }
    process.exitCode = await deviceWorkerMain(Buffer.concat(chunks).toString("utf8"));
    return;
  }
  // Hidden/advanced: run the bundled device buddy. Every argument
  // belongs to code-mcp (including --help), so mcp's parser must not see them.
  if (argv[0] === "code-mcp") {
    await runCodeMcp(argv.slice(1));
    return;
  }
  // 'service install' takes code-mcp's options, which mcp's own parser does not
  // know - so it is routed before that parser, like code-mcp itself.
  if (argv[0] === "service") {
    const sub = argv[1];
    const rest = argv.slice(2);
    if (sub === undefined || sub === "--help" || sub === "-h" || rest.includes("--help") || rest.includes("-h")) {
      showHelp(helpFor("service", undefined), "service");
      return;
    }
    // prime's own flags here: --json, and the global --config (the config file
    // the service will read). Everything else belongs to code-mcp.
    const json = rest.includes("--json");
    let config: string | undefined;
    const args: string[] = [];
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!;
      if (arg === "--json") continue;
      if (arg === "--config") {
        config = rest[++i];
        if (!config) throw new UsageError("--config needs a path");
        continue;
      }
      if (arg.startsWith("--config=")) {
        config = arg.slice("--config=".length);
        continue;
      }
      args.push(arg);
    }
    const line = (t: string) => (t.endsWith("\n") ? t : t + "\n");
    const opts = { json, config, out: (t: string) => void process.stdout.write(line(t)), note: (t: string) => void process.stderr.write(line(t)) };
    if (sub === "install") return serviceInstall(args, opts);
    if (sub === "uninstall") return serviceUninstall(args, opts);
    if (sub === "status") return serviceStatusCommand(args, opts);
    throw new UsageError(`unknown service command "${sub}"`, "Valid: install, uninstall, status.");
  }
  if (argv[0] === "--version" || argv[0] === "version") {
    process.stdout.write(`prime ${VERSION}\n`);
    return;
  }

  // Aliases: `prime call ...` === `prime tools call ...`, `prime upgrade` === `prime update`,
  // `prime upload`/`prime download` === `prime files upload`/`prime files download`.
  if (argv[0] === "call") argv = ["tools", "call", ...argv.slice(1)];
  if (argv[0] === "upgrade") argv = ["update", ...argv.slice(1)];
  if (argv[0] === "upload") argv = ["files", "upload", ...argv.slice(1)];
  if (argv[0] === "download") argv = ["files", "download", ...argv.slice(1)];
  if (argv[0] === "mail") argv = ["mails", ...argv.slice(1)];

  const topic = argv[0]!;
  const rest = argv.slice(1);

  if (topic === "--help" || topic === "-h" || topic === "help") {
    const wanted = topic === "help" ? rest : [];
    showHelp(helpFor(wanted[0], wanted[1]), wanted[0] ?? "help", wanted[1]);
    return;
  }

  const sub = rest[0];
  const wantHelp = rest.includes("--help") || rest.includes("-h") || sub === undefined;

  if (topic === "connect" || topic === "serve") {
    // Only mcp's own flags count: "prime connect -- --help" is code-mcp's.
    const own = rest.includes("--") ? rest.slice(0, rest.indexOf("--")) : rest;
    if (own.includes("--help") || own.includes("-h")) {
      showHelp(helpFor(topic, undefined), topic);
      return;
    }
  }

  if (topic === "devices" || topic === "tools" || topic === "files" || topic === "mails" || topic === "spaces" || topic === "vaults" || topic === "fleets") {
    if (wantHelp) {
      showHelp(helpFor(topic, sub), topic, sub);
      return;
    }
  }
  // update has no subcommands: a bare "prime update" is the install itself (it
  // used to print help, while its own hint says to run exactly that).
  if (topic === "update" && (rest.includes("--help") || rest.includes("-h"))) {
    showHelp(helpFor(topic, undefined), topic);
    return;
  }

  // revoke-caller takes a key id, and one in 64 of them starts with "-".
  const ctx: Ctx = makeCtx(parseArgs(argv, flagsFor(topic, sub), { keyIdWords: topic === "devices" && sub === "revoke-caller" }));

  switch (topic) {
    case "devices":
      switch (sub) {
        case "connect":
          return devicesConnect(ctx);
        case "disconnect":
          return devicesDisconnect(ctx);
        case "status":
          return devicesStatus(ctx);
        case "list":
          return devicesList(ctx);
        case "rotate-code":
          return devicesRotateCode(ctx);
        case "allow-caller":
          return devicesAllowCaller(ctx);
        case "callers":
          return devicesCallers(ctx);
        case "revoke-caller":
          return devicesRevokeCaller(ctx);
        case "push":
          return devicesPush(ctx);
        default:
          throw new UsageError(
            `unknown devices command "${sub}"`,
            `Valid: connect, disconnect, status, list, rotate-code, allow-caller, callers, revoke-caller, push. ${usageLine("devices")}`,
          );
      }
    case "fleets":
      // `--operator-token -` takes the token from stdin before any command looks for a credential.
      await prepareFleetCredentials(ctx);
      switch (sub) {
        case "list":
          return fleetsList(ctx);
        case "create":
          return fleetsCreate(ctx);
        case "secure":
          return fleetsSecure(ctx);
        case "invite":
          return fleetsInvite(ctx);
        case "join":
          return fleetsJoin(ctx);
        case "approve":
          return fleetsApprove(ctx);
        case "pending":
          return fleetsPending(ctx);
        case "members":
          return fleetsMembers(ctx);
        case "remove":
          return fleetsRemove(ctx);
        case "leave":
          return fleetsLeave(ctx);
        case "revoke":
          return fleetsRevoke(ctx);
        case "revoke-device":
          return fleetsRevokeDevice(ctx);
        case "status":
          return fleetsStatus(ctx);
        case "sync":
          return fleetsSync(ctx);
        case "delete":
          return fleetsDelete(ctx);
        case "agent":
          return fleetsAgent(ctx);
        case "log":
          return fleetsLog(ctx);
        case "trust":
          return fleetsTrust(ctx);
        case "roster":
          return fleetsRoster(ctx);
        case "snapshots":
          return fleetsSnapshots(ctx);
        case "secrets":
          return fleetsSecrets(ctx);
        case "reap":
          return fleetsReap(ctx);
        case "set":
          return fleetsSet(ctx);
        case "rotate-key":
          return fleetsRotateKey(ctx);
        case "witness":
          return fleetsWitness(ctx);
        case "push":
          return fleetsPush(ctx);
        default:
          throw new UsageError(`unknown fleets command "${sub}"`, "Usage: prime fleets <create|secure|invite|join|approve|pending|members|remove|leave|revoke|revoke-device|rotate-key|set|roster|witness|push|log|secrets|snapshots|status> [args]");
      }
    case "vaults":
      return vaultsCommand(ctx);
    case "spaces":
      switch (sub) {
        case "create":
          return spacesCreate(ctx, VERSION);
        case "start":
          return spacesStart(ctx);
        case "stop":
          return spacesStop(ctx);
        case "delete":
          return spacesDelete(ctx);
        case "list":
          return spacesList(ctx);
        case "logs":
          return spacesLogs(ctx);
        case "enter":
          return spacesEnter(ctx);
        case "doctor":
          return spacesDoctor(ctx);
        case "top":
          return spacesTop(ctx);
        case "show":
          return spacesShow(ctx);
        case "refresh-fleet":
          return spacesRefreshFleet(ctx, VERSION);
        case "upgrade":
          return spacesUpgrade(ctx, VERSION);
        case "prune-images":
          return spacesPruneImages(ctx, VERSION);
        default:
          throw new UsageError(`unknown spaces command "${sub}"`, `Valid: create, start, stop, delete, list, show, logs, enter, doctor, prune-images, top, upgrade. ${usageLine("spaces")}`);
      }
    case "files":
      switch (sub) {
        case "list":
          return filesList(ctx);
        case "upload":
          return filesUpload(ctx);
        case "download":
          return filesDownload(ctx);
        default:
          throw new UsageError(`unknown files command "${sub}"`, `Valid: list, upload, download. ${usageLine("files")}`);
      }
    case "mails":
      switch (sub) {
        case "address":
          return mailsAddress(ctx);
        case "list":
          return mailsList(ctx);
        case "view":
          return mailsView(ctx);
        case "send":
          return mailsSend(ctx);
        case "rm":
          return mailsRm(ctx);
        case "wait":
          return mailsWait(ctx);
        case "e2ee":
          return mailsE2ee(ctx);
        default:
          throw new UsageError(`unknown mails command "${sub}"`, `Valid: address, list, view, send, rm, wait, e2ee. ${usageLine("mails")}`);
      }
    case "tools":
      switch (sub) {
        case "list":
          return toolsList(ctx);
        case "view":
          return toolsView(ctx);
        case "call":
          return toolsCall(ctx);
        default:
          throw new UsageError(`unknown tools command "${sub}"`, `Valid: list, view, call. ${usageLine("tools")}`);
      }
    case "connect": {
      const dashdash = argv.indexOf("--");
      return connectCommand(ctx, dashdash === -1 ? [] : argv.slice(dashdash + 1));
    }
    case "serve":
      return serveCommand(ctx, VERSION);
    case "update": {
      const outcome = await runUpdate(VERSION, {
        note: (text) => ctx.note(text),
        check: bool(ctx.parsed, "check"),
        force: bool(ctx.parsed, "force"),
        version: str(ctx.parsed, "release-version"),
        to: str(ctx.parsed, "to"),
      });
      // The fleet agent that is running keeps the build it started from: it is restarted so that it, and the
      // commands that work beside it, are of one build. Only this configuration's agent is touched.
      let agentRestart: AgentRestart | { error: string } = { restarted: false };
      if (outcome.updated) {
        const { restartFleetAgentAfterUpdate } = await import("./fleet-daemon.ts");
        agentRestart = await restartFleetAgentAfterUpdate(ctx.configPath, undefined, { target: outcome.target }).catch((err: unknown) => ({ error: err instanceof Error ? err.message + ((err as { hint?: string }).hint ? " (" + (err as { hint?: string }).hint + ")" : "") : String(err) }));
      }
      if (ctx.json) process.stdout.write(`${JSON.stringify({ ...outcome, ...agentRestartJson(agentRestart) }, null, 2)}\n`);
      else process.stdout.write(`${renderUpdate(outcome)}\n`);
      if (!ctx.json) {
        if ("error" in agentRestart) {
          ctx.note(`could not restart the fleet agent of ${ctx.configPath}: ${agentRestart.error}`);
        } else if (agentRestart.restarted && agentRestart.inProgress) {
          ctx.note(`an update of the fleet agent of ${ctx.configPath} is already in progress: its new build waits for the running agent to finish its round; this update left the agent alone`);
        } else if (agentRestart.restarted && agentRestart.pending) {
          ctx.note(`asked the fleet agent of ${ctx.configPath} to restart${agentRestart.via === "service" ? " (through its service)" : ""}: it is finishing its round, and the new build starts when it has; no other agent was touched`);
        } else if (agentRestart.restarted) {
          ctx.note(`restarted the fleet agent of ${ctx.configPath} (pid ${agentRestart.pid}, ${agentRestart.via === "service" ? "through its service" : "started again with its saved settings"}) so that it runs the new build; no other agent was touched`);
        } else if (agentRestart.reason) {
          ctx.note(`the fleet agent of ${ctx.configPath}: ${agentRestart.reason}`);
        }
      }
      // The spaces run their image inside a container, which `prime update` did
      // not touch, and an
      // update that says "already up to date" still has spaces to move: they
      // are a version behind whenever the CLI was updated before this rule
      // existed, or by a binary that predates it. So the spaces converge on
      // every run, not only on the run that installed something.
      if (!bool(ctx.parsed, "check") && !bool(ctx.parsed, "no-spaces")) {
        // The build that has just been installed does this, not this process: the containers are made with the entrypoint
        // of the build that makes them, and this one is the old one.
        if (outcome.updated) {
          const command =
            fleetSpaceNames(ctx.config).length === 0
              ? undefined
              : refreshCommandAfterUpdate(outcome, ctx.configPath, process.execPath, {
                  compiled: Bun.main.startsWith("/$bunfs/") || /^[A-Za-z]:[\\/]~BUN[\\/]/.test(Bun.main),
                  flags: [...(bool(ctx.parsed, "allow-rootful") ? ["--allow-rootful"] : []), ...(bool(ctx.parsed, "allow-no-limits") ? ["--allow-no-limits"] : [])],
                });
          if (fleetSpaceNames(ctx.config).length > 0 && !command) ctx.note("the fleet's spaces were not moved: run 'prime spaces refresh-fleet' with the new build");
          else if (command) {
            try {
              const done = Bun.spawnSync(command.argv, { env: { ...process.env, ...command.env }, stdin: "ignore", stdout: ctx.json ? "pipe" : "inherit", stderr: "inherit", timeout: 30 * 60_000 });
              if (ctx.json && done.stdout && done.stdout.length > 0) process.stderr.write(done.stdout);
              if (done.exitCode !== 0) ctx.note("the new build could not move the fleet's spaces (exit " + String(done.exitCode) + "): run 'prime spaces refresh-fleet'; the next 'prime update' also does it");
            } catch (err) {
              ctx.note("the new build could not be run to move the fleet's spaces (" + (err instanceof Error ? err.message : String(err)) + "): run 'prime spaces refresh-fleet'; the next 'prime update' also does it");
            }
          }
        } else {
          await spacesRefreshFleet(ctx, outcome.latest);
        }
      }
      return;
    }
    default:
      throw new UsageError(`unknown command "${topic}"`, TOPIC_HINT);
  }
}

function flagsFor(topic: string, sub: string | undefined): FlagSpec[] {
  if (topic === "devices") {
    if (sub === "connect") return CONNECT_FLAGS;
    if (sub === "list") return LIST_FLAGS;
    if (sub === "status" || sub === "disconnect") return GATEWAY_FLAGS;
    if (sub === "rotate-code") return ROTATE_FLAGS;
    if (sub === "push") return [...GATEWAY_FLAGS, ...DEVICE_PUSH_FLAGS];
    if (sub === "allow-caller") return ALLOW_CALLER_FLAGS;
    if (sub === "callers") return CALLERS_LIST_FLAGS;
    if (sub === "revoke-caller") return CALLERS_FLAGS;
    return [];
  }
  if (topic === "tools") {
    if (sub === "list") return TOOL_FLAGS;
    if (sub === "view") return VIEW_FLAGS;
    if (sub === "call") return CALL_FLAGS;
    return [];
  }
  if (topic === "spaces") {
    if (sub === "create") return SPACE_CREATE_FLAGS;
    if (sub === "list") return SPACE_LIST_FLAGS;
    if (sub === "top") return SPACE_TOP_FLAGS;
    if (sub === "enter") return SPACE_ENTER_FLAGS;
    if (sub === "show") return [];
    if (sub === "upgrade") return SPACE_UPGRADE_FLAGS;
    if (sub === "prune-images") return SPACE_PRUNE_FLAGS;
    if (isSpaceCommand(sub) || sub === "refresh-fleet") return SPACE_LIFECYCLE_FLAGS;
    return [];
  }
  if (topic === "files") {
    if (sub === "list") return FILES_LIST_FLAGS;
    if (sub === "upload") return FILES_UPLOAD_FLAGS;
    if (sub === "download") return FILES_DOWNLOAD_FLAGS;
    return [];
  }
  if (topic === "mails") return mailFlagsFor(sub);
  if (topic === "fleets") {
    return fleetFlagsFor(sub);
  }
  if (topic === "vaults") return VAULTS_FLAGS;
  if (topic === "update") return UPDATE_FLAGS;
  if (topic === "connect") return ANON_CONNECT_FLAGS;
  if (topic === "serve") return SERVE_FLAGS;
  return [];
}

function reportError(err: unknown, jsonWanted: boolean): void {
  const code = exitCodeOf(err);
  const message = err instanceof Error ? err.message : String(err);
  const hint = hintOf(err);
  if (jsonWanted) {
    const extra = (err as { jsonFields?: Record<string, unknown> } | null)?.jsonFields;
    process.stdout.write(`${JSON.stringify({ error: { message, ...(hint ? { hint } : {}), ...(extra ?? {}), exit_code: code } }, null, 2)}\n`);
  } else {
    process.stderr.write(`${red("prime:")} ${message}\n`);
    if (hint) process.stderr.write(`${dim(`  ${hint}`)}\n`);
  }
  process.exitCode = code;
}

// `prime tools list | head` closes the pipe early; that is not an error.
for (const stream of [process.stdout, process.stderr]) {
  stream.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EPIPE") process.exit(0);
  });
}

const argv = process.argv.slice(2);
removeStaleWindowsBinary();
initColor(argv.includes("--no-color") ? false : undefined);

// Deliberately not top-level `await`: `bun build --compile --bytecode` (CommonJS
// output) rejects a module with top-level await - the build now uses ESM bytecode
// because the bundled code-mcp needs it, but keeping the entry TLA-free costs
// nothing, and bytecode cuts cold start by ~30-40%. A
// floating async IIFE keeps the same semantics - the pending request (or the
// microtask chain itself) keeps the process alive, and `process.exitCode` set
// in reportError is honoured on exit.
let settled = false;
void (async () => {
  try {
    await main(argv);
  } catch (err) {
    reportError(err, argv.includes("--json"));
  } finally {
    settled = true;
  }
})();

// If the event loop empties while a command is still awaiting something that
// can never settle, Bun exits 0 with nothing printed - a silent "success" for a
// command that never ran (seen with stdin on Windows). Make that loud instead.
process.on("beforeExit", () => {
  if (settled) return;
  settled = true;
  reportError(new Error("internal error: the command stopped before finishing (an input it was waiting for never arrived)"), argv.includes("--json"));
  process.exitCode = 1;
});
