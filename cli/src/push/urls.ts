// Which URLs a device uses for a push object, and which headers it sends. The URL comes from the gateway, so it is checked.
//
// A URL is used only if it is one of:
//  - https, no userinfo, the default port, a host that is `<32 hex>[.eu|.fedramp].r2.cloudflarestorage.com`, and the path
//    `/<bucket>/c/<fleet>/<id>` (or `/d/`) that the requested name `c-<id>` (or `d-<id>`) means;
//  - the gateway's own configured origin, with the path exactly `/fleets/<fleet>/push-obj/<name>`.
//
// No IP literals and no other host. There is no pinning of the R2 account host: a pin adds neither confidentiality (the bucket holds only
// ciphertext) nor integrity (the signed cipherSha256 is checked end to end), only a failure mode per device. A request is made with
// `redirect: "error"`, and only the headers below are sent.

export const R2_HOST_RE = /^[0-9a-f]{32}(?:\.(?:eu|fedramp))?\.r2\.cloudflarestorage\.com$/;
export const DEFAULT_PUSH_BUCKET = "prime-push";
const NAME_RE = /^([cd])-([0-9a-f]{64})$/;
const FLEET_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

export type UrlKind = "r2" | "gateway";

export interface UrlPolicy {
  /** The gateway's configured origin, e.g. `https://prime.example.dev`. */
  gatewayOrigin: string;
  fleet: string;
  /** The gateway's `PUSH_R2_BUCKET`. */
  bucket?: string;
  /** Hosts (`host:port`) a test's local stand-in for R2 listens on; they take the place of the R2 host check. Never set outside tests. */
  testHosts?: readonly string[];
}

export class UrlRefused extends Error {
  readonly code = "url-refused";
  constructor(message: string) {
    super(message);
    this.name = "UrlRefused";
  }
}

export type UrlVerdict = { ok: true; url: URL; kind: UrlKind } | { ok: false; reason: string };

const no = (reason: string): UrlVerdict => ({ ok: false, reason });

function isIpLiteral(hostname: string): boolean {
  if (hostname.startsWith("[") || hostname.includes(":")) return true; // IPv6
  // An IPv4 address in any spelling the URL parser normalizes to dotted decimal; also all-digit hosts.
  return /^[0-9.]+$/.test(hostname) || /^0x[0-9a-f]+$/i.test(hostname);
}

/** Check a URL the gateway gave for `name` (`c-<hex>` or `d-<hex>`). */
export function checkPushUrl(raw: unknown, name: string, policy: UrlPolicy): UrlVerdict {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 4096) return no("no URL");
  const named = NAME_RE.exec(name);
  if (!named) return no("not an object name");
  if (!FLEET_RE.test(policy.fleet)) return no("not a fleet name");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return no("not a URL");
  }
  if (url.username !== "" || url.password !== "") return no("userinfo in the URL");
  if (url.hash !== "") return no("a fragment in the URL");

  // The gateway's own push-obj path.
  let gateway: URL | undefined;
  try {
    gateway = new URL(policy.gatewayOrigin);
  } catch {
    gateway = undefined;
  }
  if (gateway && url.origin === gateway.origin && url.origin !== "null") {
    if (url.pathname !== `/fleets/${policy.fleet}/push-obj/${name}`) return no("not the gateway's push-obj path for this object");
    if (url.search !== "") return no("a query on the push-obj URL");
    return { ok: true, url, kind: "gateway" };
  }

  const bucket = policy.bucket ?? DEFAULT_PUSH_BUCKET;
  const wantedPath = `/${bucket}/${named[1]}/${policy.fleet}/${named[2]}`;
  const testHost = policy.testHosts?.includes(url.host) === true;
  if (testHost) {
    if (url.pathname !== wantedPath) return no("not the object's path");
    return { ok: true, url, kind: "r2" };
  }
  if (url.protocol !== "https:") return no("not https");
  if (url.port !== "") return no("not the default port");
  if (isIpLiteral(url.hostname)) return no("an IP address, not a host name");
  if (!R2_HOST_RE.test(url.hostname)) return no("not an R2 storage host");
  if (url.pathname !== wantedPath) return no("not the object's path");
  return { ok: true, url, kind: "r2" };
}

/** `checkPushUrl`, throwing. */
export function assertPushUrl(raw: unknown, name: string, policy: UrlPolicy): { url: URL; kind: UrlKind } {
  const v = checkPushUrl(raw, name, policy);
  if (!v.ok) throw new UrlRefused(`the gateway gave a URL for ${name} that is not allowed: ${v.reason}`);
  return { url: v.url, kind: v.kind };
}

// ---- headers ---------------------------------------------------------------------------------

/** The request headers a URL's kind may be sent: the ones the gateway offers are cut down to these. */
const ALLOWED: Record<UrlKind, readonly string[]> = {
  r2: ["content-length", "x-amz-checksum-sha256", "content-md5"],
  gateway: ["content-length", "x-prime-sha256"],
};

const HEADER_VALUE = /^[\x20-\x7e]{1,256}$/;

/** What an offered header set is cut down to: allowlisted names (lowercased) with plain values. Anything else is dropped, not sent. */
export function allowedHeaders(kind: UrlKind, offered: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (typeof offered !== "object" || offered === null || Array.isArray(offered)) return out;
  for (const [name, value] of Object.entries(offered as Record<string, unknown>)) {
    const lower = name.toLowerCase();
    if (!ALLOWED[kind].includes(lower)) continue;
    if (typeof value !== "string" || !HEADER_VALUE.test(value)) continue;
    out[lower] = value;
  }
  return out;
}

/** The base64 of a hex SHA-256: the form of `x-amz-checksum-sha256`. */
export function sha256HexToBase64(hex: string): string {
  return Buffer.from(hex, "hex").toString("base64");
}
