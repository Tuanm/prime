// Self-update: `prime update` (alias `prime upgrade`).
//
// The CLI ships as a self-contained binary with no package manager behind it, so
// this is the only way to move forward without re-downloading by hand.
//
// The flow is: list the repo's releases, keep the ones tagged `prime-v*`, pick the
// highest by SemVer, and if it beats the running version, download that release's
// asset for this platform together with its SHA256SUMS, verify the digest, and
// swap the file in atomically.
//
// On the checksum: it is fetched from the same origin as the asset, so by itself it proves only
// that the download is intact. What makes a release trustworthy is its signature: the release
// carries RELEASE (its version and the hash of its SHA256SUMS) and RELEASE.sig, made with a key that
// is not on the release pipeline (see release-key.ts), and the update checks both before it trusts
// the checksums. A release older than the running build may predate signing and is installed with a
// warning; a release that is not older must be signed.

import { accessSync, chmodSync, constants, existsSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { CliError, UsageError } from "./errors.ts";
import { bold, dim, green, yellow } from "./output.ts";
import { SIGNED_SINCE, isPreSigningRelease, parseReleaseFile, sha256OfBytes, verifyReleaseSignature } from "./release-key.ts";
import { compareVersions, isValidVersion } from "./version.ts";

export const TAG_PREFIX = "prime-v";
// Renamed from Tuanm/prime; GitHub redirects the old name, which
// is what releases up to 26.10.19+3 still ask for.
export const DEFAULT_REPO = "Tuanm/prime";
export const DEFAULT_API_BASE = "https://api.github.com";

export interface ReleaseAsset {
  name: string;
  url: string;
  size: number;
}

export interface Release {
  tag: string;
  version: string;
  prerelease: boolean;
  htmlUrl: string;
  assets: ReleaseAsset[];
}

export interface InstallTarget {
  path: string;
  kind: "binary" | "bundle" | "source";
}

export interface UpdateOptions {
  check?: boolean;
  force?: boolean;
  version?: string;
  to?: string;
  json?: boolean;
  quiet?: boolean;
  /**
   * Where progress goes as it happens.
   *
   * The update spends its time on the network - listing releases, downloading a
   * hundred megabytes, hashing it - and it used to say nothing until the end,
   * which reads as a hang. Each step is announced as it starts.
   */
  note?: (text: string) => void;
}

export interface UpdateOutcome {
  current: string;
  latest: string;
  update_available: boolean;
  target: string;
  kind: InstallTarget["kind"];
  updated: boolean;
  installed_version?: string;
  asset?: string;
  release_url?: string;
  /** How the release was checked: "verified" (signed by the release key) or "unsigned" (an older release made before signing). */
  signature?: "verified" | "unsigned";
}

// ---- pure helpers (unit tested) -------------------------------------------

/** "prime-v26.10.3" -> "26.10.3"; undefined when the tag is not a CLI release. */
export function versionFromTag(tag: string, prefix = TAG_PREFIX): string | undefined {
  if (!tag.startsWith(prefix)) return undefined;
  const version = tag.slice(prefix.length);
  return isValidVersion(version) ? version : undefined;
}

export function osName(platform: string): string | undefined {
  if (platform === "darwin") return "darwin";
  if (platform === "linux") return "linux";
  if (platform === "win32") return "windows";
  return undefined;
}

export function archName(arch: string): string | undefined {
  if (arch === "arm64") return "arm64";
  if (arch === "x64") return "x64";
  return undefined;
}

/** The release asset this machine would install, e.g. prime-26.10.3-darwin-arm64. */
export function assetNameFor(version: string, kind: "binary" | "bundle", platform: string, arch: string): string {
  if (kind === "bundle") return `prime-${version}.js`;
  const os = osName(platform);
  const cpu = archName(arch);
  if (!os || !cpu) {
    throw new CliError(
      `no prebuilt binary for ${platform}/${arch}`,
      "Download the JS bundle from the release page and run it with Bun instead.",
    );
  }
  return `prime-${version}-${os}-${cpu}${os === "windows" ? ".exe" : ""}`;
}

/** Does this destination path want the JS bundle rather than a native binary? */
export function kindForTarget(target: string, installationKind: InstallTarget["kind"]): "binary" | "bundle" {
  if (/\.m?js$/i.test(target)) return "bundle";
  return installationKind === "bundle" ? "bundle" : "binary";
}

/** Highest version among releases, ignoring prereleases unless nothing else exists. */
export function selectLatest(releases: Release[]): Release | undefined {
  const stable = releases.filter((r) => !r.prerelease);
  const pool = stable.length > 0 ? stable : releases;
  let best: Release | undefined;
  for (const release of pool) {
    if (!best || compareVersions(release.version, best.version) > 0) best = release;
  }
  return best;
}

/** Parse a SHA256SUMS file (the `<hex>  <name>` format sha256sum emits). */
export function parseChecksums(text: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of text.split("\n")) {
    const match = /^([0-9a-f]{64})\s+\*?(.+?)\s*$/.exec(line);
    if (match) out.set(match[2]!, match[1]!);
  }
  return out;
}

export function sha256Hex(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

// ---- environment ----------------------------------------------------------

/** An environment override, where empty or blank means "not set". */
function envOr(name: string, fallback: string): string {
  const value = process.env[name]?.trim();
  return value ? value : fallback;
}

export function apiBase(): string {
  return envOr("MCP_CLI_API_BASE", DEFAULT_API_BASE).replace(/\/+$/, "");
}

export function repoSlug(): string {
  return envOr("MCP_CLI_REPO", DEFAULT_REPO);
}

/**
 * Where this process was installed from.
 *
 * A compiled binary reports its own path in `process.execPath`, but its
 * `argv[1]` is a virtual `/$bunfs/...` entrypoint. Under `bun prime.js` it is the
 * other way round: execPath is the Bun runtime and argv[1] is the script.
 */
export function currentInstall(script: string = process.argv[1] ?? "", execPath: string = process.execPath): InstallTarget {
  // A compiled binary's entry lives in Bun's virtual filesystem: /$bunfs/... on
  // POSIX, B:/~BUN/... on Windows. The Windows form used to be missed (and it
  // can even "exist"), so a Windows .exe was mistaken for a source checkout and
  // every update was refused.
  const isEmbedded = script.includes("$bunfs") || /^[A-Za-z]:[\\/]~BUN[\\/]/.test(script) || !existsSync(script);
  if (isEmbedded) return { path: execPath, kind: "binary" };
  if (script.endsWith(".js") || script.endsWith(".mjs")) return { path: script, kind: "bundle" };
  return { path: script, kind: "source" };
}

// ---- network --------------------------------------------------------------

function requestHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "user-agent": "prime-cli",
  };
  if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  return headers;
}

const MAX_METADATA_BYTES = 1024 * 1024;
const MAX_INDEX_BYTES = 2 * 1024 * 1024;
const MAX_ASSET_BYTES = 512 * 1024 * 1024;

/** Read a response body while capping its size, so a stalled or endless mirror cannot exhaust memory. */
async function readResponseBytes(response: Response, maxBytes: number, what: string): Promise<Uint8Array> {
  const declared = Number(response.headers.get("content-length") || 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new CliError(`${what} is larger than this client accepts (${declared} bytes)`);
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  // When the length is known a single buffer is filled in place (no second full-size copy for a large asset).
  let direct = Number.isFinite(declared) && declared > 0 && declared <= maxBytes ? new Uint8Array(declared) : null;
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    if (total + value.byteLength > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new CliError(`${what} is larger than this client accepts`);
    }
    if (direct && total + value.byteLength <= direct.length) {
      direct.set(value, total);
      total += value.byteLength;
    } else {
      if (direct) {
        chunks.push(direct.subarray(0, total));
        direct = null;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  }
  if (direct) return total === direct.length ? direct : direct.slice(0, total);
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

export async function fetchReleases(): Promise<Release[]> {
  const url = `${apiBase()}/repos/${repoSlug()}/releases?per_page=50`;
  let response: Response;
  try {
    response = await fetch(url, { headers: requestHeaders(), signal: AbortSignal.timeout(30_000) });
  } catch (err) {
    throw new CliError(
      `cannot reach the release index: ${err instanceof Error ? err.message : String(err)}`,
      "Check your network or proxy. Set MCP_CLI_API_BASE to use a mirror.",
    );
  }
  if (response.status === 403 || response.status === 429) {
    throw new CliError(
      "GitHub rate limit reached while listing releases (403)",
      "Set GITHUB_TOKEN to raise the limit, or retry later.",
    );
  }
  if (!response.ok) {
    throw new CliError(`release index returned HTTP ${response.status}`, `${apiBase()}/repos/${repoSlug()}/releases`);
  }

  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(await readResponseBytes(response, MAX_INDEX_BYTES, "release index"))) as unknown;
  } catch (err) {
    if (err instanceof CliError) throw err;
    throw new CliError("unexpected response from the release index");
  }
  if (!Array.isArray(body)) throw new CliError("unexpected response from the release index");

  const releases: Release[] = [];
  for (const item of body as Record<string, unknown>[]) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    if (item.draft === true) continue;
    const tag = typeof item.tag_name === "string" ? item.tag_name : undefined;
    if (!tag) continue;
    const version = versionFromTag(tag);
    if (!version) continue;
    const assets = Array.isArray(item.assets)
      ? (item.assets as Record<string, unknown>[])
          .filter((a) => a && typeof a.name === "string" && typeof a.browser_download_url === "string")
          .map((a) => ({ name: a.name as string, url: a.browser_download_url as string, size: Number(a.size ?? 0) }))
      : [];
    releases.push({
      tag,
      version,
      prerelease: item.prerelease === true,
      htmlUrl: typeof item.html_url === "string" ? item.html_url : "",
      assets,
    });
  }
  return releases;
}

async function download(url: string, what: string, maxBytes = MAX_ASSET_BYTES): Promise<Uint8Array> {
  let response: Response;
  try {
    response = await fetch(url, { headers: requestHeaders(), redirect: "follow", signal: AbortSignal.timeout(300_000) });
  } catch (err) {
    throw new CliError(`cannot download ${what}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!response.ok) throw new CliError(`cannot download ${what}: HTTP ${response.status}`, url);
  try {
    return await readResponseBytes(response, maxBytes, what);
  } catch (err) {
    if (err instanceof CliError) throw new CliError(`cannot download ${what}: ${err.message}`);
    throw new CliError(`cannot download ${what}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ---- install --------------------------------------------------------------

/**
 * After a Windows self-update the previous binary is left beside the new one as
 * "<exe>.old" (it was running, so it could only be renamed). Remove it once it
 * is no longer in use - the next run of the new binary. Best effort.
 */
export function removeStaleWindowsBinary(execPath: string = process.execPath): void {
  if (process.platform !== "win32") return;
  try {
    withFileRetry(() => rmSync(`${execPath}.old`, { force: true }), { attempts: 4 });
  } catch {}
}

/**
 * Windows keeps a handle on a binary that just ran - the loader, Defender
 * scanning it, the shell's indexer - so renaming or replacing it fails with
 * EBUSY/EPERM/EACCES for a moment. Retry those briefly; anything else (ENOENT,
 * EROFS, EXDEV, ...) is a real answer and is thrown at once.
 */
const TRANSIENT_FS_CODES = new Set(["EBUSY", "EPERM", "EACCES", "ENOTEMPTY"]);

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function withFileRetry<T>(
  fn: () => T,
  opts: { attempts?: number; delayMs?: number; sleep?: (ms: number) => void } = {},
): T {
  const attempts = Math.max(1, opts.attempts ?? 12);
  const base = opts.delayMs ?? 40;
  const sleep = opts.sleep ?? sleepSync;
  for (let i = 0; ; i++) {
    try {
      return fn();
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (i >= attempts - 1 || !code || !TRANSIENT_FS_CODES.has(code)) throw err;
      sleep(Math.min(1_000, base * 2 ** i));
    }
  }
}

function installBytes(target: string, bytes: Uint8Array, mode: number): void {
  const dir = dirname(target);
  try {
    accessSync(dir, constants.W_OK);
  } catch {
    throw new CliError(
      `${dir} is not writable`,
      `Re-run with the privileges that own it, e.g. sudo prime update, or install elsewhere with --to <path>.`,
    );
  }

  const tmp = `${target}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(tmp, bytes, { mode, flag: "wx" });
    chmodSync(tmp, mode);
    // Windows will not overwrite or delete a running .exe, but it will rename
    // one: move the running file aside and put the new build in its place. The
    // leftover is removed on a later run (see removeStaleWindowsBinary).
    if (process.platform === "win32" && existsSync(target)) {
      const aside = `${target}.old`;
      try {
        withFileRetry(() => rmSync(aside, { force: true }));
      } catch {}
      withFileRetry(() => renameSync(target, aside));
    }
    // Atomic within the same filesystem; retried while Windows still holds the
    // file it is replacing.
    withFileRetry(() => renameSync(tmp, target));
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {}
    throw new CliError(`cannot install into ${target}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// ---- the signature --------------------------------------------------------

/**
 * Check that the release's SHA256SUMS is the one the release key signed.
 *
 * A release from SIGNED_SINCE on must be signed, whatever the running version is. A release below it may predate
 * signing and is installed with a warning, if it is older than the running build (a rollback to a release from before
 * signing); a release with only half of the pair is never accepted.
 */
export async function verifySignedRelease(
  release: Release,
  sumsBytes: Uint8Array,
  current: string,
  say: (text: string) => void = () => {},
): Promise<"verified" | "unsigned"> {
  const releaseAsset = release.assets.find((a) => a.name === "RELEASE");
  const signatureAsset = release.assets.find((a) => a.name === "RELEASE.sig");
  const refuse = (why: string): CliError =>
    new CliError(
      `release ${release.version} is not signed by the prime release key; nothing was installed (${why})`,
      "A release is signed by its publisher after it is built. If this one was just made, wait for the signature; if not, do not install it.",
    );
  if (!releaseAsset && !signatureAsset) {
    if (isPreSigningRelease(release.version) && compareVersions(release.version, current) < 0) {
      say("warning: release " + release.version + " was made before releases were signed and carries no signature; installing it unverified");
      return "unsigned";
    }
    throw refuse(
      compareVersions(release.version, SIGNED_SINCE) >= 0
        ? `releases from ${SIGNED_SINCE} on are always signed, and it has no RELEASE and RELEASE.sig`
        : isPreSigningRelease(release.version)
          ? "it has no RELEASE and RELEASE.sig, and it is not older than this build"
          : `it has no RELEASE and RELEASE.sig, and ${release.version} is not a release that was published before releases were signed`,
    );
  }
  if (!releaseAsset || !signatureAsset) throw refuse(`it has ${releaseAsset ? "RELEASE" : "RELEASE.sig"} but not ${releaseAsset ? "RELEASE.sig" : "RELEASE"}`);

  say("verifying the release signature");
  const releaseBytes = await download(releaseAsset.url, "RELEASE", MAX_METADATA_BYTES);
  const signature = await download(signatureAsset.url, "RELEASE.sig", MAX_METADATA_BYTES);
  if (!verifyReleaseSignature(releaseBytes, signature)) throw refuse("the signature does not match any release key");
  const info = parseReleaseFile(new TextDecoder().decode(releaseBytes));
  if (!info) throw refuse("RELEASE is malformed");
  if (info.version !== release.version) throw refuse(`it was signed as version ${info.version}`);
  if (info.sha256sums !== sha256OfBytes(sumsBytes)) throw refuse("SHA256SUMS is not the one that was signed");
  return "verified";
}

// ---- the command ----------------------------------------------------------

export async function runUpdate(current: string, options: UpdateOptions): Promise<UpdateOutcome> {
  const installation = currentInstall();
  const target = options.to ?? installation.path;

  // Refuse to clobber a source checkout: `prime update` replaces a binary or the
  // published .js bundle, not your working tree. Only when it would actually
  // write - `--check` is read-only and must work anywhere.
  if (!options.check && !options.to && installation.kind === "source") {
    throw new CliError(
      `refusing to update ${target}`,
      "That looks like a source checkout (a .ts entrypoint). Install a release artifact and update that instead.",
    );
  }

  const say = (text: string): void => {
    if (options.note) options.note("  " + text);
  };
  say("checking " + repoSlug() + " for the newest release");
  const releases = await fetchReleases();
  if (releases.length === 0) {
    throw new CliError(
      "no CLI releases found",
      `Looked for tags matching ${TAG_PREFIX}* in ${repoSlug()}. Publish one with: git tag ${TAG_PREFIX}<version>.`,
    );
  }

  // An explicit --version installs exactly that release; otherwise take the newest.
  let chosen: Release | undefined;
  if (options.version) {
    if (!isValidVersion(options.version)) {
      throw new UsageError(`invalid --version "${options.version}"`, "Use a date like 26.10.4.");
    }
    chosen = releases.find((r) => r.version === options.version);
    if (!chosen) {
      throw new CliError(
        `release ${options.version} not found`,
        `Available: ${releases.map((r) => r.version).slice(0, 8).join(", ")}`,
      );
    }
  } else {
    chosen = selectLatest(releases);
  }
  if (!chosen) throw new CliError("could not determine the newest release");

  const comparison = compareVersions(chosen.version, current);
  const updateAvailable = comparison > 0;
  const outcome: UpdateOutcome = {
    current,
    latest: chosen.version,
    update_available: updateAvailable,
    target,
    kind: installation.kind,
    updated: false,
    release_url: chosen.htmlUrl,
  };

  if (options.check) return outcome;
  if (!updateAvailable && !options.force) return outcome;

  // The destination decides: `--to install/prime.js` asks for the bundle even when
  // this process is a compiled binary.
  const kind = kindForTarget(target, installation.kind);
  const assetName = assetNameFor(chosen.version, kind, process.platform, process.arch);
  const asset = chosen.assets.find((a) => a.name === assetName);
  if (!asset) {
    throw new CliError(
      `release ${chosen.version} has no asset ${assetName}`,
      `Available: ${chosen.assets.map((a) => a.name).join(", ") || "(none)"}`,
    );
  }

  // The checksums come first, and are trusted only once the release's signature has vouched for them.
  const checksums = chosen.assets.find((a) => a.name === "SHA256SUMS");
  if (!checksums) {
    throw new CliError(
      `release ${chosen.version} publishes no SHA256SUMS`,
      "Refusing to install a download that cannot be verified.",
    );
  }
  const sumsBytes = await download(checksums.url, "SHA256SUMS", MAX_METADATA_BYTES);
  outcome.signature = await verifySignedRelease(chosen, sumsBytes, current, say);
  const expected = parseChecksums(new TextDecoder().decode(sumsBytes)).get(assetName);
  if (!expected) {
    throw new CliError(`SHA256SUMS has no entry for ${assetName}`, "Refusing to install an unverifiable download.");
  }

  say("downloading " + assetName + (asset.size ? " (" + (asset.size / 1_048_576).toFixed(1) + " MB)" : ""));
  const bytes = await download(asset.url, assetName);
  say("verifying the checksum");
  const actual = sha256Hex(bytes);
  if (expected !== actual) {
    throw new CliError(
      `checksum mismatch for ${assetName}`,
      `expected ${expected}, got ${actual}. The download is corrupt; nothing was installed.`,
    );
  }

  say("installing into " + target);
  installBytes(target, bytes, 0o755);
  outcome.updated = true;
  outcome.installed_version = chosen.version;
  outcome.asset = assetName;
  return outcome;
}

/**
 * The command that makes the new build move the fleet's spaces, or undefined when there is no installed build to ask
 * (an install from source is not replaced by an update). A compiled binary is run itself; a bundle is run by the runtime
 * that runs this process.
 */
export function refreshCommandAfterUpdate(
  outcome: Pick<UpdateOutcome, "kind" | "target" | "updated">,
  configPath: string,
  runtime: string,
  options: { compiled?: boolean; flags?: string[] } = {},
): { argv: string[]; env: Record<string, string> } | undefined {
  if (!outcome.updated) return undefined;
  const tail = ["spaces", "refresh-fleet", "--config", configPath, ...(options.flags ?? [])];
  if (outcome.kind === "source") return undefined;
  // The destination decides, as it does for the asset: `--to prime.js` from a compiled binary installs a bundle.
  if (kindForTarget(outcome.target, outcome.kind) !== "bundle") return { argv: [outcome.target, ...tail], env: {} };
  // A compiled binary that installs a bundle has no runtime of its own to run it with but itself, which is one when asked to be (BUN_BE_BUN).
  return { argv: [runtime, outcome.target, ...tail], env: options.compiled ? { BUN_BE_BUN: "1" } : {} };
}

/** Human-readable report for the update command. */
export function renderUpdate(outcome: UpdateOutcome): string {
  const lines: string[] = [];
  lines.push(`  current   ${bold(outcome.current)}`);
  lines.push(`  latest    ${bold(outcome.latest)}`);

  if (outcome.updated) {
    lines.push(`  installed ${green(outcome.installed_version ?? outcome.latest)} -> ${outcome.target}`);
    if (outcome.kind === "bundle") lines.push(dim("  (run it with: bun " + outcome.target + ")"));
    if (outcome.signature === "unsigned") lines.push(yellow("  not verified: this release was made before releases were signed"));
  } else if (outcome.update_available) {
    lines.push(`  ${yellow("update available")} ${dim("run 'prime update' without --check to install it")}`);
  } else {
    lines.push(`  ${green("already up to date")}`);
  }
  if (outcome.release_url) lines.push(dim(`  ${outcome.release_url}`));
  return lines.join("\n");
}
