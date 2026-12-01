// AWS Signature Version 4 for the S3 API of R2, written for the Workers runtime (WebCrypto only).
//
// Two forms are made from one core:
//
//   signRequest   the signature of a request whose headers carry it (`Authorization`). Used by the tests against the vectors AWS publishes,
//                 which is the only way to know the core is right without an account.
//   presignUrl    the signature in the query string of a URL that anyone holding it may use until it expires. The payload is not signed
//                 (UNSIGNED-PAYLOAD): what the sender must say about the body is in headers that are signed (content-length, a checksum).
//
// S3 is signed with a path that is encoded once (not twice as other services do), and R2 takes region "auto" and service "s3".

const encoder = new TextEncoder();

export const ALGORITHM = "AWS4-HMAC-SHA256";
export const UNSIGNED_PAYLOAD = "UNSIGNED-PAYLOAD";
/** The sha256 of nothing: the payload hash of a request with no body. */
export const EMPTY_PAYLOAD_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

export interface SignInput {
  method: string;
  /** The host the request goes to, as it is sent (with a port only if it is not the default one). */
  host: string;
  /** The absolute path, not encoded: each segment is encoded here, once. */
  path: string;
  query?: Array<[string, string]>;
  /** The headers that are signed besides `host`, by name; names are lowercased and values trimmed here. */
  headers?: Record<string, string>;
  /** The hex sha256 of the body, or UNSIGNED_PAYLOAD. */
  payloadHash: string;
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  service: string;
  now: Date;
}

export interface Signed {
  canonicalRequest: string;
  stringToSign: string;
  signature: string;
  signedHeaders: string;
  scope: string;
  amzDate: string;
}

/** Percent-encoding of RFC 3986: only unreserved characters stay as they are. */
export function uriEncode(value: string, keepSlash = false): string {
  let out = "";
  for (const byte of encoder.encode(value)) {
    const c = String.fromCharCode(byte);
    if (/[A-Za-z0-9\-_.~]/.test(c) || (keepSlash && c === "/")) out += c;
    else out += "%" + byte.toString(16).toUpperCase().padStart(2, "0");
  }
  return out;
}

export function canonicalQuery(query: Array<[string, string]>): string {
  return query
    .map(([k, v]) => [uriEncode(k), uriEncode(v)] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(([k, v]) => k + "=" + v)
    .join("&");
}

function hex(bytes: ArrayBuffer | Uint8Array): string {
  let out = "";
  for (const b of bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)) out += b.toString(16).padStart(2, "0");
  return out;
}

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === "string" ? encoder.encode(data) : data;
  return hex(await crypto.subtle.digest("SHA-256", bytes as BufferSource));
}

async function hmac(key: Uint8Array, data: string): Promise<Uint8Array> {
  const imported = await crypto.subtle.importKey("raw", key as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", imported, encoder.encode(data)));
}

/** The key a day's, a region's and a service's requests are signed with. */
export async function signingKey(secretAccessKey: string, date: string, region: string, service: string): Promise<Uint8Array> {
  const dated = await hmac(encoder.encode("AWS4" + secretAccessKey), date);
  const regional = await hmac(dated, region);
  const serviced = await hmac(regional, service);
  return hmac(serviced, "aws4_request");
}

/** 20130524T000000Z */
export function amzDateOf(now: Date): string {
  return now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

const squeeze = (v: string): string => v.trim().replace(/\s+/g, " ");

/** Sign a request. The scope's date is the day of `now`. */
export async function signRequest(input: SignInput): Promise<Signed> {
  const amzDate = amzDateOf(input.now);
  const day = amzDate.slice(0, 8);
  const scope = day + "/" + input.region + "/" + input.service + "/aws4_request";
  const headers = new Map<string, string>([["host", squeeze(input.host)]]);
  for (const [name, value] of Object.entries(input.headers ?? {})) headers.set(name.toLowerCase(), squeeze(value));
  const names = [...headers.keys()].sort();
  const signedHeaders = names.join(";");
  const canonicalRequest = [
    input.method.toUpperCase(),
    uriEncode(input.path, true),
    canonicalQuery(input.query ?? []),
    names.map((n) => n + ":" + headers.get(n) + "\n").join(""),
    signedHeaders,
    input.payloadHash,
  ].join("\n");
  const stringToSign = [ALGORITHM, amzDate, scope, await sha256Hex(canonicalRequest)].join("\n");
  const key = await signingKey(input.secretAccessKey, day, input.region, input.service);
  const signature = hex(await hmac(key, stringToSign));
  return { canonicalRequest, stringToSign, signature, signedHeaders, scope, amzDate };
}

export interface PresignInput extends Omit<SignInput, "payloadHash" | "query"> {
  /** How long the URL works, in seconds (S3 allows 1 to 604800). */
  expiresS: number;
  query?: Array<[string, string]>;
}

/**
 * A URL that carries its own signature. The headers named in `headers` are signed: whoever uses the URL must send exactly those (with
 * `host`, which the URL gives), or the store refuses it.
 */
export async function presignUrl(input: PresignInput): Promise<string> {
  if (!Number.isInteger(input.expiresS) || input.expiresS < 1 || input.expiresS > 604_800) throw new RangeError("expiresS is 1 to 604800 seconds");
  const amzDate = amzDateOf(input.now);
  const scope = amzDate.slice(0, 8) + "/" + input.region + "/" + input.service + "/aws4_request";
  const names = ["host", ...Object.keys(input.headers ?? {}).map((n) => n.toLowerCase())].sort();
  const query: Array<[string, string]> = [
    ...(input.query ?? []),
    ["X-Amz-Algorithm", ALGORITHM],
    ["X-Amz-Credential", input.accessKeyId + "/" + scope],
    ["X-Amz-Date", amzDate],
    ["X-Amz-Expires", String(input.expiresS)],
    ["X-Amz-SignedHeaders", names.join(";")],
  ];
  const signed = await signRequest({ ...input, query, payloadHash: UNSIGNED_PAYLOAD });
  return "https://" + input.host + uriEncode(input.path, true) + "?" + canonicalQuery(query) + "&X-Amz-Signature=" + signed.signature;
}
