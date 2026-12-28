// code-mcp's command-line options, as the "code-mcp:" config section and as
// arguments to 'prime code-mcp' / 'prime service install'.
//
// The list mirrors code-mcp's own parseArgs table (src/code-mcp.ts). It is
// validated here so a typo in config.yaml fails with a message about the config
// file, not with code-mcp's usage text from inside a service log.

import { type CodeMcpSection } from "./config.ts";
import { UsageError } from "./errors.ts";
import { CALLER_AUTH_MODES } from "./caller-auth.ts";

export type OptionType = "string" | "boolean";

/** code-mcp's options (help excluded: it is passed straight through). */
export const CODE_MCP_OPTIONS: Readonly<Record<string, OptionType>> = {
  port: "string",
  bind: "string",
  token: "string",
  "token-file": "string",
  "enable-memory": "boolean",
  "disallowed-tools": "string",
  public: "boolean",
  domain: "string",
  mcp: "string",
  gateway: "string",
  id: "string",
  "gateway-token": "string",
  "gateway-token-file": "string",
  "caller-auth": "string",
  callers: "string",
  "caller-state": "string",
  "hosted-auth": "string",
  "hosted-read-only": "boolean",
  "hosted-tools": "string",
  "oauth-jwks": "string",
  "oauth-issuer": "string",
  "oauth-public-key": "string",
  "activity-log": "string",
  "push-in": "string",
  "push-out": "string",
  "push-root": "string",
};

/** Options whose values are credentials: never echoed back in full. */
export const SECRET_OPTIONS = new Set(["token", "gateway-token"]);

/** What a bare --gateway means to code-mcp (it inserts the same default). */
export const CODE_MCP_DEFAULT_GATEWAY = "prime.tuanm.workers.dev";

export type OptionMap = Record<string, string | boolean>;

function unknownOption(name: string, where: string): UsageError {
  const known = Object.keys(CODE_MCP_OPTIONS).join(", ");
  return new UsageError(`unknown code-mcp option "${name}" ${where}`, `Known options: ${known}.`);
}

function checkValue(name: string, value: string, where: string): void {
  if (name === "caller-auth" && !(CALLER_AUTH_MODES as readonly string[]).includes(value)) {
    throw new UsageError(`code-mcp ${name} ${where} must be off, warn or enforce, not "${value}"`, "e.g. caller-auth: warn");
  }
  if (name === "hosted-auth" && !["off", "warn", "enforce"].includes(value)) {
    throw new UsageError(`code-mcp ${name} ${where} must be off, warn or enforce, not "${value}"`, "e.g. hosted-auth: enforce");
  }
}

/** Validate the config section (key names and value types). */
export function optionsFromConfig(section: CodeMcpSection, source: string): OptionMap {
  const out: OptionMap = {};
  for (const [key, value] of Object.entries(section)) {
    const type = CODE_MCP_OPTIONS[key];
    if (!type) throw unknownOption(key, `in the code-mcp section of ${source}`);
    if (type === "boolean") {
      if (typeof value !== "boolean") {
        throw new UsageError(`code-mcp.${key} in ${source} must be true or false`, `e.g. ${key}: true`);
      }
      out[key] = value;
    } else {
      if (typeof value !== "string" || value.length === 0) {
        throw new UsageError(`code-mcp.${key} in ${source} must be a non-empty string`, `e.g. ${key}: "value"`);
      }
      checkValue(key, value, `in ${source}`);
      out[key] = value;
    }
  }
  return out;
}

/**
 * Parse code-mcp style arguments: --name value, --name=value, boolean flags.
 * A bare --gateway means code-mcp's default gateway, exactly as code-mcp reads it.
 * --help/-h is reported separately so it can be passed straight through.
 */
export function parseCodeMcpArgs(args: string[]): { options: OptionMap; help: boolean } {
  const options: OptionMap = {};
  let help = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--help" || arg === "-h") {
      help = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      throw new UsageError(`unexpected argument "${arg}"`, "code-mcp takes only --option flags, e.g. --port 7777");
    }
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    const type = CODE_MCP_OPTIONS[name];
    if (!type) throw unknownOption(name, "on the command line");
    if (type === "boolean") {
      if (eq !== -1) {
        const text = arg.slice(eq + 1);
        if (text !== "true" && text !== "false") throw new UsageError(`--${name} takes no value (or =true / =false)`);
        options[name] = text === "true";
      } else {
        options[name] = true;
      }
      continue;
    }
    if (eq !== -1) {
      checkValue(name, arg.slice(eq + 1), "on the command line");
      options[name] = arg.slice(eq + 1);
      continue;
    }
    const next = args[i + 1];
    if (next === undefined || next.startsWith("--")) {
      if (name === "gateway") {
        options[name] = CODE_MCP_DEFAULT_GATEWAY;
        continue;
      }
      throw new UsageError(`--${name} needs a value`);
    }
    checkValue(name, next, "on the command line");
    options[name] = next;
    i++;
  }
  return { options, help };
}

/** An option that is a credential and the option that gives it as a file: one setting, however it is spelled. */
const PAIRED_OPTIONS: ReadonlyArray<readonly [string, string]> = [
  ["token", "token-file"],
  ["gateway-token", "gateway-token-file"],
];

/**
 * Later layers win: config, then overrides (service install), then the command line. A credential and its file form are one setting, so a
 * layer that sets either replaces both of the layers before it (a token in the config does not stop a --token-file on the command line, and
 * the other way round). Within one layer that has both, the file is the one used (see resolveSecretFlags).
 */
export function mergeOptions(...layers: OptionMap[]): OptionMap {
  const out: OptionMap = {};
  for (const layer of layers) {
    for (const [plain, file] of PAIRED_OPTIONS) {
      if (layer[plain] !== undefined || layer[file] !== undefined) {
        delete out[plain];
        delete out[file];
      }
    }
    Object.assign(out, layer);
  }
  return out;
}

/** The argv code-mcp should see, in a stable order. false booleans are omitted. */
export function toCodeMcpArgv(options: OptionMap): string[] {
  const argv: string[] = [];
  for (const name of Object.keys(CODE_MCP_OPTIONS)) {
    const value = options[name];
    if (value === undefined || value === false) continue;
    if (value === true) argv.push(`--${name}`);
    else argv.push(`--${name}`, value);
  }
  return argv;
}

/** For display: secrets reduced to a hint. */
export function describeOptions(options: OptionMap): string {
  const parts = Object.keys(CODE_MCP_OPTIONS)
    .filter((name) => options[name] !== undefined && options[name] !== false)
    .map((name) => {
      const value = options[name]!;
      if (value === true) return `--${name}`;
      if (SECRET_OPTIONS.has(name)) return `--${name} ***`;
      return `--${name} ${value}`;
    });
  return parts.length > 0 ? parts.join(" ") : "(code-mcp defaults)";
}
