// What a space image says about itself: its OCI labels (the image contract of `prime-space`).
//
//   dev.tuanm.prime.version        the CLI version the image was built for
//   dev.tuanm.prime.space.variant  full | slim
//   dev.tuanm.prime.space.tools    the commands the image provides, separated by spaces
//
// The labels are read once per image digest and runtime (one `image inspect`), and kept in a file beside the config. An image that
// has none (every image made before the contract) is remembered as such, and the CLI keeps probing it the way it always did.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { runtimeExec, type RuntimeInfo } from "./spaces.ts";

export type SpaceVariant = "full" | "slim";

/** The label names of the image contract. */
export const LABEL_VERSION = "dev.tuanm.prime.version";
export const LABEL_VARIANT = "dev.tuanm.prime.space.variant";
export const LABEL_TOOLS = "dev.tuanm.prime.space.tools";

/** What an image says of itself; `version`, `variant` and `tools` are absent on an image without the labels. */
export interface ImageMeta {
  digest: string;
  version?: string;
  variant?: SpaceVariant;
  tools?: string[];
}

/**
 * The first version whose images carry the labels and have every `prime code-mcp` option the entrypoint passes. Raise it whenever the entrypoint
 * starts to pass an option that the images of an earlier version do not know: an image labelled with an older version is then asked again.
 */
export const FLAGS_SINCE = "26.12.5";

/** What an image can be asked to have: `flags` (the image is at least `FLAGS_SINCE`, so every option is there and no `--help` probe is needed) and `tools` (the tools label is a complete answer). */
export type ImageFeature = "flags" | "tools";

const SHA256 = /^sha256:[0-9a-f]{64}$/;
const DIGEST_IN_REF = /@(sha256:[0-9a-f]{64})$/;

/** The labels as the contract defines them, from a label map; every field is optional. */
export function parseImageLabels(labels: unknown): Pick<ImageMeta, "version" | "variant" | "tools"> {
  const out: Pick<ImageMeta, "version" | "variant" | "tools"> = {};
  if (labels === null || typeof labels !== "object" || Array.isArray(labels)) return out;
  const map = labels as Record<string, unknown>;
  const version = map[LABEL_VERSION];
  if (typeof version === "string" && version.trim() !== "") out.version = version.trim();
  const variant = map[LABEL_VARIANT];
  if (variant === "full" || variant === "slim") out.variant = variant;
  const tools = map[LABEL_TOOLS];
  if (typeof tools === "string") out.tools = tools.split(/\s+/).filter((t) => t !== "");
  return out;
}

/** Find the label map and the digest in the output of `image inspect` (podman, docker and Apple's `container` shape it differently). */
export function parseInspect(raw: string): { digest?: string; labels?: unknown } | undefined {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return undefined;
  }
  let labels: unknown;
  let digest: string | undefined;
  let id: string | undefined;
  const walk = (node: unknown, depth: number): void => {
    if (depth > 8 || node === null || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      const k = key.toLowerCase();
      if (k === "labels" && labels === undefined && value !== null && typeof value === "object" && !Array.isArray(value)) {
        const keys = Object.keys(value as object);
        if (keys.some((name) => name.startsWith("dev.tuanm.prime."))) labels = value;
      } else if (k === "digest" && digest === undefined && typeof value === "string" && SHA256.test(value)) {
        digest = value;
      } else if (k === "id" && id === undefined && typeof value === "string") {
        id = /^[0-9a-f]{64}$/.test(value) ? "sha256:" + value : value;
      }
      walk(value, depth + 1);
    }
  };
  walk(json, 0);
  const found = digest ?? (id !== undefined && SHA256.test(id) ? id : undefined);
  if (found === undefined && labels === undefined) return undefined;
  return { ...(found !== undefined ? { digest: found } : {}), ...(labels !== undefined ? { labels } : {}) };
}

// ---- the cache --------------------------------------------------------------

/** The file the labels are kept in: beside the config, shared by every space. */
export function imageStorePath(configPath: string): string {
  return join(dirname(configPath), "space-images.json");
}

interface StoredMeta {
  version?: string;
  variant?: SpaceVariant;
  tools?: string[];
}

/** A stored entry as the labels would give it, or undefined when it is not one (a wrong type, an unknown variant): an entry that is not valid counts as missing. */
function validStored(entry: unknown): StoredMeta | undefined {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return undefined;
  const e = entry as Record<string, unknown>;
  const out: StoredMeta = {};
  if (e.version !== undefined) {
    if (typeof e.version !== "string" || e.version.trim() === "") return undefined;
    out.version = e.version;
  }
  if (e.variant !== undefined) {
    if (e.variant !== "full" && e.variant !== "slim") return undefined;
    out.variant = e.variant;
  }
  if (e.tools !== undefined) {
    if (!Array.isArray(e.tools) || e.tools.some((t) => typeof t !== "string" || t === "" || /\s/.test(t))) return undefined;
    out.tools = e.tools as string[];
  }
  return out;
}

function loadStore(configPath: string): Record<string, StoredMeta> {
  const out: Record<string, StoredMeta> = {};
  try {
    const parsed = JSON.parse(readFileSync(imageStorePath(configPath), "utf8")) as { images?: Record<string, unknown> };
    if (parsed && typeof parsed === "object" && parsed.images && typeof parsed.images === "object" && !Array.isArray(parsed.images)) {
      for (const [key, entry] of Object.entries(parsed.images)) {
        const valid = validStored(entry);
        if (valid !== undefined) out[key] = valid;
      }
    }
  } catch {}
  return out;
}

function saveStore(configPath: string, images: Record<string, StoredMeta>): void {
  const file = imageStorePath(configPath);
  try {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const tmp = file + "." + process.pid + ".tmp";
    writeFileSync(tmp, JSON.stringify({ version: 1, images }, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, file);
  } catch {
    // The cache is an optimisation: a store that cannot be written costs one more inspect next time.
  }
}

/** What this process has already read: `<runtime>|<image reference>` to its labels. */
const known = new Map<string, ImageMeta>();

function refKey(kind: string, image: string): string {
  return kind + "|" + image;
}

function toMeta(digest: string, stored: StoredMeta): ImageMeta {
  return {
    digest,
    ...(stored.version !== undefined ? { version: stored.version } : {}),
    ...(stored.variant !== undefined ? { variant: stored.variant } : {}),
    ...(stored.tools !== undefined ? { tools: stored.tools } : {}),
  };
}

/** Forget what this process has read (tests). */
export function forgetImageMeta(): void {
  known.clear();
}

/**
 * The labels of an image this process has already read, or undefined: nothing is run and no file is read, so it can be called where the code is
 * synchronous (building the container's command). Undefined means "not known", which keeps every probe a start has always made.
 */
export function cachedImageMeta(runtime: Pick<RuntimeInfo, "kind">, image: string): ImageMeta | undefined {
  return known.get(refKey(runtime.kind, image));
}

/**
 * The labels of an image, read once per digest and runtime. An image named by digest is answered from the cache without running anything; a tag
 * costs one `image inspect` (a tag can move, the digest it names is what the cache is keyed by). An image that cannot be inspected gives
 * undefined (nothing is cached, nothing is assumed).
 */
export function readImageMeta(runtime: RuntimeInfo, image: string, configPath: string): ImageMeta | undefined {
  const rk = refKey(runtime.kind, image);
  const named = DIGEST_IN_REF.exec(image)?.[1];
  const store = loadStore(configPath);
  if (named !== undefined) {
    const hit = store[runtime.kind + ":" + named];
    if (hit !== undefined) {
      const meta = toMeta(named, hit);
      known.set(rk, meta);
      return meta;
    }
  }
  const inspect = runtimeExec(runtime, ["image", "inspect", image], 30_000);
  if (inspect.code !== 0) return undefined;
  const parsed = parseInspect(inspect.out);
  const digest = named ?? parsed?.digest;
  if (digest === undefined) return undefined;
  const hit = store[runtime.kind + ":" + digest];
  if (hit !== undefined) {
    const meta = toMeta(digest, hit);
    known.set(rk, meta);
    return meta;
  }
  const labels = parseImageLabels(parsed?.labels);
  store[runtime.kind + ":" + digest] = labels;
  saveStore(configPath, store);
  const meta = toMeta(digest, labels);
  known.set(rk, meta);
  return meta;
}

// ---- what an image has ------------------------------------------------------

/** Compare dotted numeric versions ("26.12.4", "26.12.5-dev"): the suffix after "-" is ignored. */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string): number[] => v.split("-")[0]!.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** Was this image built for a CLI of at least `version`? False for an image without the version label. */
export function imageAtLeast(meta: ImageMeta | undefined, version: string): boolean {
  return meta?.version !== undefined && compareVersions(meta.version, version) >= 0;
}

/** Does the image answer for itself? An image without the labels never does. */
export function imageHas(meta: ImageMeta | undefined, feature: ImageFeature): boolean {
  if (meta === undefined) return false;
  if (feature === "flags") return imageAtLeast(meta, FLAGS_SINCE);
  return meta.tools !== undefined;
}

/** The commands of `wanted` the image does not provide, from its tools label; undefined when the image has no tools label (nothing is known). */
export function absentTools(meta: ImageMeta | undefined, wanted: readonly string[]): string[] | undefined {
  if (meta?.tools === undefined) return undefined;
  const have = new Set(meta.tools);
  return wanted.filter((tool) => !have.has(tool));
}

// ---- pruning ----------------------------------------------------------------

/** The repository the images of the spaces are published to; only images of it are ever considered for removal. */
export const SPACE_IMAGE_REPO = "ghcr.io/tuanm/prime-space";

/** An image as the runtime lists it. */
export interface ImageRow {
  id: string;
  /** `repository:tag` names. */
  names: string[];
  /** `repository@sha256:...` names. */
  digests: string[];
  /** Seconds since the epoch, 0 when the runtime does not say. */
  created: number;
  size?: number;
}

function normaliseRef(ref: string): string {
  return ref.replace(/^docker\.io\/(library\/)?/, "");
}

function repoOf(ref: string): string {
  const at = ref.indexOf("@");
  const base = at === -1 ? ref : ref.slice(0, at);
  const slash = base.lastIndexOf("/");
  const colon = base.indexOf(":", slash + 1);
  return normaliseRef(colon === -1 ? base : base.slice(0, colon));
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v !== "" && !v.startsWith("<none>")) : [];
}

function rowsFromJson(raw: string): Array<Record<string, unknown>> {
  const text = raw.trim();
  if (text === "") return [];
  try {
    const parsed = JSON.parse(text) as unknown;
    if (Array.isArray(parsed)) return parsed.filter((r): r is Record<string, unknown> => r !== null && typeof r === "object");
    if (parsed !== null && typeof parsed === "object") return [parsed as Record<string, unknown>];
  } catch {}
  const rows: Array<Record<string, unknown>> = [];
  for (const line of text.split(/\r?\n/)) {
    try {
      const row = JSON.parse(line) as unknown;
      if (row !== null && typeof row === "object") rows.push(row as Record<string, unknown>);
    } catch {}
  }
  return rows;
}

/** The images a runtime lists (`images --format json` for podman, `image ls --format {{json .}}` for docker, `image list --format json` for Apple's `container`). */
export function parseImageList(kind: string, raw: string): ImageRow[] {
  const out: ImageRow[] = [];
  for (const row of rowsFromJson(raw)) {
    if (kind === "podman") {
      const id = typeof row.Id === "string" ? row.Id : typeof row.ID === "string" ? row.ID : undefined;
      if (id === undefined) continue;
      out.push({
        id: id.replace(/^sha256:/, ""),
        names: strings(row.Names ?? row.RepoTags),
        digests: strings(row.RepoDigests),
        created: typeof row.Created === "number" ? row.Created : 0,
        ...(typeof row.Size === "number" ? { size: row.Size } : {}),
      });
    } else if (kind === "docker") {
      const id = typeof row.ID === "string" ? row.ID : undefined;
      if (id === undefined || typeof row.Repository !== "string" || row.Repository === "<none>") continue;
      const tag = typeof row.Tag === "string" && row.Tag !== "<none>" ? ":" + row.Tag : "";
      const digest = typeof row.Digest === "string" && row.Digest.startsWith("sha256:") ? [row.Repository + "@" + row.Digest] : [];
      const created = typeof row.CreatedAt === "string" ? Math.floor(Date.parse(row.CreatedAt) / 1000) : 0;
      out.push({ id: id.replace(/^sha256:/, ""), names: tag ? [row.Repository + tag] : [], digests: digest, created: Number.isFinite(created) ? created : 0 });
    } else {
      // Apple's `container image list --format json`: a row is the image's description (`reference`, `descriptor.digest`), or wraps it in `configuration`.
      const conf = row.configuration !== null && typeof row.configuration === "object" ? (row.configuration as Record<string, unknown>) : {};
      const descriptor = (value: Record<string, unknown>): string | undefined => {
        const d = value.descriptor !== null && typeof value.descriptor === "object" ? (value.descriptor as Record<string, unknown>).digest : undefined;
        return typeof d === "string" ? d : undefined;
      };
      const str = (...values: unknown[]): string | undefined => values.find((v): v is string => typeof v === "string" && v !== "");
      const reference = str(row.reference, row.name, conf.reference, conf.name, row.id);
      const digest = str(row.digest, descriptor(row), descriptor(conf));
      if (reference === undefined) continue;
      const byDigest = reference.includes("@sha256:");
      out.push({
        id: (digest ?? str(row.id) ?? reference).replace(/^sha256:/, ""),
        names: byDigest ? [] : [reference],
        digests: byDigest ? [reference] : digest !== undefined ? [repoOf(reference) + "@" + digest] : [],
        created: typeof row.created === "number" ? row.created : 0,
      });
    }
  }
  return out;
}

export type KeepReason = "in-use" | "current";

export interface PrunePlan {
  keep: Array<{ image: ImageRow; reason: KeepReason }>;
  remove: ImageRow[];
}

export interface PruneInput {
  /** `image` of every space of this runtime, as the config records it. */
  spaceImages: readonly string[];
  /** The ids of the images the spaces' containers (running or stopped) were made from, as the runtime says. */
  containerImageIds: readonly string[];
  /** The references of this build's images, by variant (its tag, and its digest when the build names one). */
  current: { full: readonly string[]; slim: readonly string[] };
}

function sameId(a: string, b: string): boolean {
  const x = a.replace(/^sha256:/, "");
  const y = b.replace(/^sha256:/, "");
  return x.length >= 12 && y.length >= 12 && (x.startsWith(y) || y.startsWith(x));
}

function hasRef(row: ImageRow, ref: string): boolean {
  const wanted = normaliseRef(ref);
  return row.names.some((n) => normaliseRef(n) === wanted) || row.digests.some((d) => normaliseRef(d) === wanted);
}

/**
 * Which `prime-space` images may go. Only images that are all of that repository are looked at. An image any space refers to (by its reference, or
 * as the image its container was made from, running or not) is kept; so is the image a build names by digest, and the newest image of each
 * variant that carries this version's tag. Everything else of the repository is removable.
 */
export function planPrune(rows: readonly ImageRow[], input: PruneInput): PrunePlan {
  const candidates = rows.filter((row) => {
    const refs = [...row.names, ...row.digests];
    return refs.length > 0 && refs.every((ref) => repoOf(ref) === SPACE_IMAGE_REPO);
  });
  const reasons = new Map<ImageRow, KeepReason>();
  for (const row of candidates) {
    if (input.spaceImages.some((ref) => hasRef(row, ref)) || input.containerImageIds.some((id) => sameId(row.id, id))) reasons.set(row, "in-use");
  }
  for (const variant of ["full", "slim"] as const) {
    // An image the build names by digest is exactly what it will run: kept whatever its age.
    const digestRefs = input.current[variant].filter((ref) => ref.includes("@sha256:"));
    for (const row of candidates) if (!reasons.has(row) && digestRefs.some((ref) => hasRef(row, ref))) reasons.set(row, "current");
    // A tag may have moved: only the newest image that carries this version's tag is the current one.
    const tagRefs = input.current[variant].filter((ref) => !ref.includes("@sha256:"));
    const matching = candidates.filter((row) => tagRefs.some((ref) => hasRef(row, ref)));
    if (matching.length > 0) {
      const newest = matching.reduce((a, b) => (b.created > a.created ? b : a));
      if (!reasons.has(newest)) reasons.set(newest, "current");
    }
  }
  const keep: PrunePlan["keep"] = [];
  const remove: ImageRow[] = [];
  for (const row of candidates) {
    const reason = reasons.get(row);
    if (reason !== undefined) keep.push({ image: row, reason });
    else remove.push(row);
  }
  return { keep, remove };
}

/** What to hand to the runtime to remove an image: its names (an image with several is untagged name by name, and goes with the last), or its id when it has none. */
export function removalTargets(row: ImageRow): string[] {
  return row.names.length > 0 ? row.names : [row.id];
}
