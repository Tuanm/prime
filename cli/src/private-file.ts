// Private key files this machine creates are mode 0600. Like the caller key, a file another user
// can read is not used (POSIX only: on Windows the profile's ACL protects it instead).

import { statSync } from "node:fs";

/** The octal mode when `path` is group- or world-accessible, otherwise undefined. */
export function openKeyMode(path: string): string | undefined {
  if (process.platform === "win32") return undefined;
  try {
    const mode = statSync(path).mode & 0o777;
    return (mode & 0o077) !== 0 ? mode.toString(8).padStart(3, "0") : undefined;
  } catch {
    return undefined;
  }
}
