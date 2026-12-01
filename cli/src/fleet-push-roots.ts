// Where `prime serve` lets a push read from (design §2.11, "Push roots"), and the rule the CLI shares about what is never read.
//
// A client that spawns `prime serve` decides its working directory, and often it is `/` or the home directory: a push tool that read from there
// would let a caller of the fleet take the machine. So the default root is the directory `prime serve` started in, and there is no push tool at all
// when that is a filesystem root, the home directory, or a directory that contains it, unless `--push-root` says where. A server that listens on a port
// has no authentication: it offers the tool only to someone who named a root.

import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";

import { PushError } from "./fleet-push-messages.ts";
import { defaultRootAllowed, isInside, isSensitive, resolveSource, PathError } from "./push/paths.ts";

export type PushRoots = { roots: string[]; off?: undefined } | { roots?: undefined; off: string };

export interface RootOptions {
  cwd: string;
  home?: string;
  /** The values of `--push-root`. */
  flags: readonly string[];
  /** `--port`: Streamable HTTP, where nothing authenticates the client. */
  http: boolean;
  /** `PRIME_FLEET_PUSH=off`. */
  disabled?: boolean;
}

/**
 * The real path, as the system spells it. On Windows the native call also gives the long form of a short name (`RUNNER~1`) and the case the
 * directory has on disk, so that two spellings of one place compare equal.
 */
function real(p: string): string {
  return realpathSync.native(p);
}

/** Paths of a system that does not tell upper from lower case are compared in one case. */
const foldCase = (p: string): string => (process.platform === "win32" || process.platform === "darwin" ? p.toLowerCase() : p);

/** The roots a push tool reads from, or the reason it is not offered. */
export function pushRoots(opts: RootOptions): PushRoots {
  if (opts.disabled) return { off: "prime serve: push is off (PRIME_FLEET_PUSH=off)" };
  const home = safeReal(opts.home ?? homedir());
  if (opts.flags.length > 0) {
    const roots: string[] = [];
    for (const f of opts.flags) {
      const abs = isAbsolute(f) ? f : resolve(opts.cwd, f);
      try {
        roots.push(real(abs));
      } catch {
        return { off: `prime serve: push is off: --push-root ${f} does not exist` };
      }
    }
    return { roots: [...new Set(roots)] };
  }
  if (opts.http) return { off: "prime serve: push is off: a server on a port has no authentication; pass --push-root <dir> to name where it may read" };
  const cwd = safeReal(opts.cwd);
  if (!defaultRootAllowed(foldCase(cwd), foldCase(home))) return { off: `prime serve: push is off: started in ${cwd}, which is too broad a push root; pass --push-root <dir>` };
  return { roots: [cwd] };
}

function safeReal(p: string): string {
  try {
    return real(p);
  } catch {
    return resolve(p);
  }
}

/** What no push reads from, whoever asks: this tool's own state, and the places keys are kept. */
export function refuseSensitive(realSrc: string, home: string = homedir()): void {
  const homes = new Set([resolve(home), safeReal(home)]);
  for (const h of homes) {
    if (isSensitive(foldCase(realSrc), foldCase(h))) throw new PushError("sensitive-directory", "sensitive directory: a push never reads from ~/.prime, ~/.ssh or ~/.gnupg");
  }
}

/** A source for `prime serve`: a real path that is a root or inside one, and not a sensitive directory. */
export function resolveToolSource(src: string, roots: readonly string[], cwd: string, home?: string): string {
  let r: string;
  try {
    // The source in the spelling the roots have (real, native), so the comparison of the two is a comparison of names.
    let given = isAbsolute(src) ? src : resolve(cwd, src);
    try {
      given = real(given);
    } catch {
      // not there: resolveSource says so
    }
    r = resolveSource(given, roots, cwd);
  } catch (err) {
    if (err instanceof PathError && err.code === "escape") {
      throw new PushError("outside-push-root", `outside push root: ${src} is not inside ${roots.length === 1 ? roots[0] : "one of " + roots.join(", ")}`, "prime serve reads only from the directory it started in, or --push-root.");
    }
    if (err instanceof PathError) throw new PushError("not-found", `${src} does not exist`);
    throw err;
  }
  refuseSensitive(r, home);
  return r;
}

/** A source for the command line: a person typed it, so it may be anywhere but the sensitive places. */
export function resolveCliSource(src: string, cwd: string, home?: string): string {
  let r: string;
  try {
    r = real(isAbsolute(src) ? src : resolve(cwd, src));
  } catch {
    throw new PushError("not-found", `${src} does not exist`);
  }
  refuseSensitive(r, home);
  return r;
}

export { isInside };
