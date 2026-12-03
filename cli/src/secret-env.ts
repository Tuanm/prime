// Which environment variables carry a credential, and how a credential is handed over without an
// environment variable or a command-line argument.
//
// An environment variable is visible to every process of the same user (and to root) through
// /proc/<pid>/environ for as long as the process lives: deleting it from process.env changes this
// process's view only, never the block the kernel shows. A command-line argument is visible to
// everyone through ps. So a credential that must not be readable by what the tool server runs is
// given as a file (read once, in-process) or on a pipe, and every child the tool server starts gets
// an environment without any variable named here.

import { readFileSync } from "node:fs";

/** Credentials and the files that hold them, by exact name. */
export const SECRET_ENV_NAMES: readonly string[] = [
  "PRIME_CHILD_DEVICE_TOKEN", // gateway device token handed to a code-mcp child (before token files)
  "PRIME_SPACE_TOKEN",
  "PRIME_DEVICE_TOKEN",
  "PRIME_GATEWAY_TOKEN",
  "PRIME_FLEET_OPERATOR_TOKEN",
  "PRIME_WITNESS_ADMIN_TOKEN",
  "PRIME_FLEET_WITNESS_ADMIN_FILE",
  "PRIME_VAULT_KEY",
  "PRIME_VAULT_KEY_FILE",
  "PRIME_VAULT_FILE",
  "PRIME_CALLER_KEY",
  "PRIME_FLEET_OWNER_KEY",
];

/** Any other PRIME_ variable that is named like a credential is one, unless it is listed here: a path of public pins, a mode switch. */
const SECRET_ENV_PATTERN = /^PRIME_.*(TOKEN|SECRET|PASSWORD|_KEY)/i;
const NOT_SECRET_ENV_NAMES: readonly string[] = ["PRIME_DEVICE_KEYS", "PRIME_FLEET_SECRET_GATE"];

export function isSecretEnvName(name: string): boolean {
  // Windows variable names are case-insensitive.
  const upper = name.toUpperCase();
  if (NOT_SECRET_ENV_NAMES.includes(upper)) return false;
  return SECRET_ENV_NAMES.includes(upper) || SECRET_ENV_PATTERN.test(name);
}

/** A copy of an environment without the credentials: what any child of the tool server gets. */
export function withoutSecretEnv<V>(env: Record<string, V | undefined>): Record<string, V> {
  const out: Record<string, V> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || isSecretEnvName(key)) continue;
    out[key] = value;
  }
  return out;
}

/** The text of a secret file or stream: one value, its trailing line break removed. Empty is an error, never "no token". */
export function secretFromText(text: string, where: string): string {
  const value = text.replace(/[\r\n]+$/, "");
  if (value.length === 0) throw new Error(`${where} is empty`);
  if (/[\r\n\0]/.test(value)) throw new Error(`${where} must hold a single line`);
  return value;
}

export function readSecretFile(path: string): string {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    throw new Error(`cannot read ${path}: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`);
  }
  return secretFromText(text, path);
}
