// Transport: JSON-RPC over the gateway's relay (`POST {gateway}/device/{deviceId}`).
//
// The gateway tunnels the body to the device over its WebSocket and returns the
// device's JSON-RPC response verbatim. One command = one HTTP round trip unless
// the server insists on an MCP handshake first (see HandshakeMode).

import {
  AuthError,
  CliError,
  HttpError,
  NetworkError,
  McpError,
  OfflineError,
  TimeoutError,
} from "./errors.ts";
import { REPLY_SIG_HEADER, replyCertOf, verifyReplySig } from "./caller-auth.ts";
import { FleetAuthority } from "./fleet-reply-trust.ts";
import { CALLER_REFUSED_CODE, CALL_SIG_HEADER, type CallSigner, FLEET_PROBE_TOOL, methodNeedsSignature, parseCallSig, signCall, signTarget } from "./caller-key.ts";
import { checkDeviceKey, deviceKeyLabel, pinnedDeviceKey } from "./device-pins.ts";
import type { Target } from "./target.ts";
import {
  E2eeError,
  fetchVerifiedDeviceIdentity,
  openE2eeResponse,
  sealE2eeRequest,
  verifyDeviceIdentity,
  type DeviceIdentity,
  type SealedRequestState,
} from "./e2ee.ts";

export const MCP_PROTOCOL_VERSION = "2024-11-05";

/** Total attempts for a call, including the first one. */
export const MAX_ATTEMPTS = 3;

/**
 * Is this failure safe to retry?
 *
 * Only failures that provably happened *before* the request reached the tool:
 * a rate limit or a full pending queue are rejected at the gateway, and a 502
 * means the tunnel send itself failed. A timeout is NOT retryable - the tool
 * may still be running - and neither is a dropped connection, for the same
 * reason. Retrying those would duplicate side effects.
 */
export function isSafeToRetry(status: number, body: string): boolean {
  if (status === 429) return true; // rate limited, never forwarded
  if (status === 502) return true; // tunnel send failed
  if (status === 503) return /device busy/i.test(body); // pending queue full, never forwarded
  return false;
}

/** Exponential backoff with jitter, capped so a retry never stalls a batch. */
export function backoffFor(attempt: number): number {
  return Math.min(1000, 200 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 100);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * MCP servers SHOULD reject requests before `initialize`. Current code-mcp
 * devices do not enforce that, so paying a second round trip on every command
 * would be waste. `auto` therefore tries the direct call first and only
 * handshakes when the server actually complains about it.
 */
export type HandshakeMode = "auto" | "always" | "never";

export interface CallOptions {
  handshake?: HandshakeMode;
  timeoutMs?: number;
  /**
   * For a call to a fleet whose answer is acted on (push): the reply must be certified by the member the call was signed for, that is, signed
   * with a reply key that a live, non-viewer member of the pinned owner's roster certified. Without it a fleet's reply is only checked for a good
   * signature. `fresh` reads the roster again for the check. A reply that is not certified is refused: `UnauthenticatedReplyError`.
   */
  requireCertified?: { fresh: boolean; /** The call only reads: nothing ran that a repeat could do twice, so an error may say that nothing was acted on. */ readOnly?: boolean };
  /**
   * For a call to a device whose answer is acted on (device push): the reply must carry a good signature of the device's reply key, and that key must be the
   * one pinned for the device (or be pinned now, or be the one `connect --expect-key` named). A reply with none, a bad one, another key, or a pins file
   * that cannot be read is refused, pinned or not: `DeviceReplyError`. The key that signed is returned as `DetailedResult.replyKey`.
   */
  requireSignedReply?: boolean;
  /** `"throw"`: a 429 of the gateway is not retried here but thrown as a `RateLimitedError`, for a caller that paces itself. */
  rateLimit?: "throw";
}

/** What a call returns when its caller needs more than the result: the call's nonce and the member it was signed for. */
export interface DetailedResult {
  result: unknown;
  /** The nonce of the signature of the call that was answered. */
  nonce: string | undefined;
  /** The member of the fleet the call was signed for (and so the one whose answer this is), when the call named one. */
  member: string | undefined;
  /** With `requireSignedReply`: the raw 32-byte public key of the device's reply key that signed the reply (the one pinned for the device). */
  replyKey?: Buffer;
}

/** The gateway said 429 and the caller asked to be told (`rateLimit: "throw"`). */
export class RateLimitedError extends CliError {
  /** What the gateway said about its limit, when it said: the requests allowed per window and the window. */
  constructor(
    message: string,
    readonly retryAfterMs: number,
    readonly max?: number,
    readonly windowMs?: number,
  ) {
    super(message, "The gateway allows a fixed number of calls to an anonymous device in each window.");
    this.name = "RateLimitedError";
  }
}

/** What a 429 says: `retry-after` (seconds), and the limit in the hint of an anonymous device ("allow 30 requests per 60s"). */
export function parseRateLimit(retryAfter: string | null, text: string): { retryAfterMs: number; max?: number; windowMs?: number } {
  const secs = retryAfter !== null && /^\d+$/.test(retryAfter.trim()) ? Number(retryAfter.trim()) : undefined;
  let max: number | undefined;
  let windowMs: number | undefined;
  const m = /allow (\d{1,6}) requests per (\d{1,6})s/.exec(text);
  if (m) {
    max = Number(m[1]);
    windowMs = Number(m[2]) * 1000;
  }
  const retryAfterMs = Math.min(secs !== undefined ? secs * 1000 : (windowMs ?? 60_000), 15 * 60_000);
  return { retryAfterMs, ...(max !== undefined ? { max } : {}), ...(windowMs !== undefined ? { windowMs } : {}) };
}

/** A reply that `requireSignedReply` refused: nothing vouches for it, so the gateway may have made it. */
export class DeviceReplyError extends CliError {
  readonly reason: "unsigned" | "bad-signature" | "key-changed" | "key-unexpected" | "pins-unreadable" | "call-unsigned";
  constructor(reason: DeviceReplyError["reason"], message: string, hint?: string) {
    super(message, hint);
    this.reason = reason;
    this.name = "DeviceReplyError";
  }
}

/** A reply that `requireCertified` refused: no member of the owner's roster vouches for it. */
export class UnauthenticatedReplyError extends CliError {
  /**
   * `no-certificate`: the member's space answered with no certificate (its reply key was not certified yet: it is starting), which a moment cures;
   * `not-vouched`: the reply has one that no member of the owner's roster stands behind, which nothing cures.
   */
  readonly reason: "no-certificate" | "not-vouched" | "unspecified";
  constructor(message: string, hint?: string, reason: "no-certificate" | "not-vouched" | "unspecified" = "unspecified") {
    super(message, hint);
    this.reason = reason;
    this.name = "UnauthenticatedReplyError";
  }
}

export interface CallTrace {
  /** Wall-clock time for the last HTTP round trip, in milliseconds. */
  ms: number;
  method: string;
}

/** The reason a space gives for refusing a call (`error.data.reason` of its JSON-RPC answer), if the text is one. */
export function refusalReasonOf(text: string): string | undefined {
  try {
    const reason = (JSON.parse(text) as { error?: { data?: { reason?: unknown } } }).error?.data?.reason;
    return typeof reason === "string" ? reason.replace(/[^\w .:-]/g, "").slice(0, 60) : undefined;
  } catch {
    return undefined;
  }
}

/** How long the answer "this member is the one" is used for a call, and how long "this device does not say" is remembered. */
const FLEET_MEMBER_TTL_MS = 10_000;
const FLEET_LEGACY_TTL_MS = 60_000;

export class GatewayClient {
  readonly target: Target;
  private lastMs = 0;
  private lastAttemptCount = 0;
  private handshaken = false;
  private localSid?: string;
  private readonly signer: CallSigner | undefined;
  private readonly notice: (text: string) => void;
  private readonly noticed = new Set<string>();
  /** The member of the fleet that said it was the one answering, for a few seconds (see `fleetMember`). */
  private member: { at: number; id: string | null } | undefined;
  private authorityOf: FleetAuthority | undefined;
  private readonly injectedAuthority: FleetAuthority | undefined;

  /**
   * `signer` signs each call that needs it with this machine's caller key (see caller-key.ts), so a device
   * that only runs calls signed by a key it trusts accepts it. Without one the call goes out unsigned.
   * `notice` hears of what is wrong with a reply that is not refused.
   */
  private readonly e2ee: { identity?: DeviceIdentity; requireSignedReply?: boolean } | undefined;
  private readonly e2eeIdentityCache = new Map<string, { identity: DeviceIdentity & { x25519B64u: string; ed25519B64u: string; keyId: string }; at: number }>();

  constructor(
    target: Target,
    options: { signer?: CallSigner; notice?: (text: string) => void; authority?: FleetAuthority; e2ee?: { identity?: DeviceIdentity; requireSignedReply?: boolean } } = {},
  ) {
    this.target = target;
    this.injectedAuthority = options.authority;
    this.signer = options.signer;
    this.notice = options.notice ?? ((text) => process.stderr.write(`${text}\n`));
    this.e2ee = options.e2ee;
  }

  /** Resolve and verify a device's E2EE identity (cached briefly; fleet members are fetched by member id). */
  private async ensureE2eeIdentity(deviceId = this.target.deviceId): Promise<{ x25519B64u: string; ed25519B64u: string; keyId: string }> {
    const cached = this.e2eeIdentityCache.get(deviceId);
    if (cached && Date.now() - cached.at < 5 * 60_000) return cached.identity;
    let identity: DeviceIdentity & { x25519B64u: string; ed25519B64u: string; keyId: string };
    if (this.e2ee?.identity && deviceId === this.target.deviceId) {
      const verified = verifyDeviceIdentity(this.e2ee.identity);
      if (!verified) throw new E2eeError("bad-identity", "the device identity bundle signature does not verify");
      if (verified.deviceId !== deviceId) throw new E2eeError("wrong-device", "the device identity names another device");
      identity = { ...this.e2ee.identity, x25519B64u: verified.x25519B64u, ed25519B64u: verified.ed25519B64u, keyId: verified.keyId };
    } else {
      identity = await fetchVerifiedDeviceIdentity(this.target.gateway, deviceId);
    }
    this.e2eeIdentityCache.set(deviceId, { identity, at: Date.now() });
    return identity;
  }

  private invalidateE2eeIdentity(deviceId: string): void {
    this.e2eeIdentityCache.delete(deviceId);
  }

  get lastRoundTripMs(): number {
    return this.lastMs;
  }

  /** Attempts used by the most recent call (1 = no retry was needed). */
  get lastAttempts(): number {
    return this.lastAttemptCount;
  }

  set lastAttempts(value: number) {
    this.lastAttemptCount = value;
  }

  private endpoint(): string {
    // A call to a fleet goes through the gateway's fleet route, which sends
    // it to the member that holds the lease.
    if (this.target.fleet) {
      // The device in the path is the caller; the fleet says where the call
      // should go. The gateway sends it to the member holding the lease.
      const url = new URL(this.target.gateway + "/device/" + encodeURIComponent(this.target.deviceId));
      url.searchParams.set("fleet", this.target.fleet);
      return url.toString();
    }
    return `${this.target.gateway}/device/${encodeURIComponent(this.target.deviceId)}`;
  }

  /** A space answers MCP directly on loopback/the vmnet address; no tunnel. */
  private get isLocal(): boolean {
    return Boolean(this.target.localUrl);
  }

  private async localRpc(method: string, params: unknown, opts: CallOptions): Promise<unknown> {
    const timeoutMs = opts.timeoutMs ?? this.target.timeoutMs;
    const isNotification = method.startsWith("notifications/");
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: isNotification ? null : 1,
      method,
      ...(params === undefined ? {} : { params }),
    });
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json",
      "user-agent": "prime-cli",
    };
    if (this.target.deviceToken) headers.authorization = `Bearer ${this.target.deviceToken}`;
    if (this.localSid) headers["mcp-session-id"] = this.localSid;

    const signal = AbortSignal.timeout(timeoutMs);
    const started = performance.now();
    let response: Response;
    try {
      response = await fetch(`${this.target.localUrl}/mcp`, { method: "POST", headers, body, signal });
    } catch (err) {
      this.lastMs = Math.round(performance.now() - started);
      throw this.transportError(err, timeoutMs);
    }
    this.lastMs = Math.round(performance.now() - started);
    this.lastAttempts = 1;
    const sid = response.headers.get("mcp-session-id");
    if (sid) this.localSid = sid;
    if (response.status === 204) return undefined;
    const text = await response.text();
    if (!response.ok) throw this.httpError(response.status, text);
    const contentType = response.headers.get("content-type") ?? "";
    const payload = contentType.includes("text/event-stream") ? sseLastJson(text) : text;
    return this.parseBody(response.status, payload ?? text);
  }

  /**
   * A call for a fleet is signed for the one member that is to run it, so that a gateway that sends it to two members cannot have it
   * run twice. Which member that is, is asked first: a signed call that names no member (and so is run by none) calls a tool no
   * device has, and a device that checks signatures answers it with its own id. An older device does not answer that: it says
   * "unknown tool", and the call is signed as it was before (it names the fleet only). The answer is kept for FLEET_MEMBER_TTL_MS.
   */
  private async fleetMember(method: string, signal: AbortSignal): Promise<string | undefined> {
    if (!this.signer || !(this.target.fleet || this.target.fleetBuddy) || (!this.e2ee && !methodNeedsSignature(method))) return undefined;
    if (!this.authority().pinned() && this.authority().shouldSayUnpinned()) {
      const fleet = this.target.fleet ?? this.target.deviceId;
      this.once(`the replies of the fleet ${fleet} are not authenticated: a gateway can answer for a member. Pin the fleet's owner on this machine: prime fleets roster pin-caller ${fleet} --owner <fingerprint>`);
    }
    const now = Date.now();
    if (this.member && now - this.member.at < (this.member.id === null ? FLEET_LEGACY_TTL_MS : FLEET_MEMBER_TTL_MS)) return this.member.id ?? undefined;
    // A question that was not answered (the network, a 5xx, a 429, a body that is not JSON) is asked once more, and is not remembered:
    // only a device that has answered that it does not know the question is taken for an old one.
    for (let asked = 0; asked < 2; asked++) {
      const answer = await this.askMember(signal);
      if (answer === "failed") continue;
      this.member = { at: now, id: answer === "legacy" ? null : answer };
      return answer === "legacy" ? undefined : answer;
    }
    return undefined;
  }

  /** One question. "legacy": the device answered, and did not know it. "failed": no answer that says either. */
  private async askMember(signal: AbortSignal): Promise<string | "legacy" | "failed"> {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 0, method: "tools/call", params: { name: FLEET_PROBE_TOOL, arguments: {} } });
    const header = this.signer?.header("tools/call", { ...this.target, member: "" }, body);
    if (!header) return "failed";
    try {
      const response = await fetch(this.endpoint(), { method: "POST", headers: { ...this.baseHeaders(), [CALL_SIG_HEADER]: header }, body, signal });
      if (!response.ok) return "failed";
      const parsed = JSON.parse(await response.text()) as { jsonrpc?: unknown; error?: { code?: unknown; data?: { reason?: unknown; member?: unknown } } } | null;
      if (!parsed || typeof parsed !== "object" || parsed.jsonrpc !== "2.0") return "failed";
      const data = parsed.error?.data;
      if (data?.reason === "fleet-member" && typeof data.member === "string" && /^[A-Za-z0-9._-]{1,128}$/.test(data.member)) return data.member;
      // Refused for another reason (a key that is not allowed, a clock): the call says so again, and this is not "the device is old".
      if (parsed.error?.code === CALLER_REFUSED_CODE) return "failed";
      return "legacy";
    } catch {
      // The question is not the call: whatever went wrong, the call itself says so again.
      return "failed";
    }
  }

  /** What this machine can verify of the fleet's members (see fleet-reply-trust.ts): nothing, unless the fleet's owner is pinned here. */
  private authority(): FleetAuthority {
    const fleet = this.target.fleet ?? this.target.deviceId;
    this.authorityOf ??=
      this.injectedAuthority ??
      new FleetAuthority({ gateway: this.target.gateway, fleet, headers: () => ({ "x-prime-device": this.target.deviceId, ...(this.target.deviceToken ? { "x-device-token": this.target.deviceToken } : {}) }) });
    return this.authorityOf;
  }

  /** Forget which member answered: the primary moved. */
  private forgetMember(): void {
    this.member = undefined;
  }

  private baseHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      accept: "application/json",
      "user-agent": "prime-cli",
    };
    // Gateway credential (entry auth) and device credential are distinct: the
    // entry checks the first, the DeviceDO forwards the second to the device.
    if (this.target.gatewayToken) headers.authorization = `Bearer ${this.target.gatewayToken}`;
    if (this.target.deviceToken) headers["x-device-token"] = this.target.deviceToken;
    return headers;
  }

  private headers(method: string, body: string, member?: string): Record<string, string> {
    const headers = this.baseHeaders();
    // Signed over the exact string that is sent, and again on every attempt: a retry is a new call.
    const signature = this.signer?.header(method, member !== undefined ? { ...this.target, member } : this.target, body);
    if (signature) headers[CALL_SIG_HEADER] = signature;
    return headers;
  }

  /** Raw JSON-RPC call. Returns the `result`; throws McpError on a JSON-RPC error. */
  async rpc(method: string, params?: unknown, opts: CallOptions = {}): Promise<unknown> {
    return (await this.rpcDetailed(method, params, opts)).result;
  }

  /** Forget which member answered (the primary moved, or an answer said it is not the primary): the next call asks again. */
  resetMember(): void {
    this.forgetMember();
  }

  /** `callTool`, with the nonce of the call's signature and the member it was signed for (what a caller that opens a sealed answer needs). */
  async callToolDetailed(name: string, args: unknown, opts: CallOptions = {}): Promise<DetailedResult> {
    return this.withHandshake(() => this.rpcDetailed("tools/call", { name, arguments: args ?? {} }, opts), opts.handshake);
  }

  /** `rpc`, with the nonce of the call's signature and the member it was signed for. */
  async rpcDetailed(method: string, params?: unknown, opts: CallOptions = {}): Promise<DetailedResult> {
    if (this.isLocal) return { result: await this.localRpc(method, params, opts), nonce: undefined, member: undefined };
    const timeoutMs = opts.timeoutMs ?? this.target.timeoutMs;
    const isNotification = method.startsWith("notifications/");
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id: isNotification ? null : 1,
      method,
      ...(params === undefined ? {} : { params }),
    });

    // One signal for the whole call, not per attempt: --timeout is the budget
    // the user asked for, so retries must fit inside it rather than multiply it.
    const signal = AbortSignal.timeout(timeoutMs);
    const deadline = performance.now() + timeoutMs;
    this.lastAttempts = 0;

    const started = performance.now();
    let member = await this.fleetMember(method, signal);
    let retried = false;
    for (let attempt = 1; ; attempt++) {
      this.lastAttempts = attempt;
      let response: Response;
      let requestBody = body;
      let e2eeState: SealedRequestState | undefined;
      let headers: Record<string, string>;
      if (this.e2ee) {
        const key = this.signer?.callerKey();
        if (!key) throw new CliError("E2EE calls need this machine's caller key", "Run without --no-sign, or repair the caller key file.");
        const pool = Boolean(this.target.fleet || this.target.fleetBuddy);
        if (pool && !member) throw new CliError("E2EE fleet call needs the fleet's current member", "The fleet has no reachable primary; try again once one has the lease.");
        const targetDeviceId = member ?? this.target.deviceId;
        const identity = await this.ensureE2eeIdentity(targetDeviceId);
        e2eeState = sealE2eeRequest({
          deviceId: targetDeviceId,
          deviceX25519: identity.x25519B64u,
          clientKeyId: key.keyId,
          requestText: body,
          now: Date.now(),
        });
        requestBody = e2eeState.envelopeText;
        headers = this.baseHeaders();
        headers["content-type"] = "application/vnd.prime.e2ee+json";
        headers[CALL_SIG_HEADER] = signCall(key, signTarget(member !== undefined ? { ...this.target, member } : this.target), requestBody);
      } else {
        headers = this.headers(method, body, member);
      }
      try {
        response = await fetch(this.endpoint(), { method: "POST", headers, body: requestBody, signal });
      } catch (err) {
        this.lastMs = Math.round(performance.now() - started);
        // Never retried: a dropped connection may have reached the device, and
        // re-sending a side-effecting tool call would duplicate it.
        throw this.transportError(err, timeoutMs);
      }
      this.lastMs = Math.round(performance.now() - started);

      if (response.status === 204) return { result: undefined, nonce: undefined, member: undefined }; // notification acknowledged
      let text: string;
      try {
        text = await response.text();
      } catch (err) {
        // The connection dropped while the answer was coming: a transport failure like any other, not a raw error.
        this.lastMs = Math.round(performance.now() - started);
        throw this.transportError(err, timeoutMs);
      }

      if (!response.ok) {
        if (response.status === 429 && opts.rateLimit === "throw") {
          const said = parseRateLimit(response.headers.get("retry-after"), text);
          throw new RateLimitedError("rate limited by the gateway (429)", said.retryAfterMs, said.max, said.windowMs);
        }
        const error = this.httpError(response.status, text);
        if (attempt >= MAX_ATTEMPTS || !isSafeToRetry(response.status, text)) throw error;
        const backoffMs = backoffFor(attempt);
        if (performance.now() + backoffMs >= deadline) throw error;
        await sleep(backoffMs);
        continue;
      }
      let replyKey: Buffer | undefined;
      if (e2eeState && (this.target.fleet || this.target.fleetBuddy)) {
        // Fleet E2EE: the reply's Ed25519 key must be the primary member's
        // published E2EE identity, not just any space reply key.
        const replySig = response.headers.get(REPLY_SIG_HEADER);
        const nonce = parseCallSig(headers[CALL_SIG_HEADER] ?? "")?.nonce;
        const pub = replySig && nonce ? verifyReplySig(replySig, nonce, requestBody, text) : undefined;
        const memberIdentity = await this.ensureE2eeIdentity(member ?? this.target.deviceId);
        if (!replySig || !pub) throw new DeviceReplyError("unsigned", `${member ?? this.target.deviceId} answered an E2EE fleet call without a valid signature`);
        if (pub.toString("base64url") !== memberIdentity.ed25519B64u) {
          this.invalidateE2eeIdentity(member ?? this.target.deviceId);
          throw new DeviceReplyError("key-changed", `${member ?? this.target.deviceId} answered with a different E2EE identity key`);
        }
        replyKey = pub;
      } else {
        const strictReply = this.e2ee ? true : opts.requireSignedReply === true;
        replyKey = this.checkReply(headers[CALL_SIG_HEADER], requestBody, response.headers.get(REPLY_SIG_HEADER), text, strictReply);
      }
      if (opts.requireCertified) await this.requireCertified(headers[CALL_SIG_HEADER], requestBody, response.headers.get(REPLY_SIG_HEADER), text, member, opts.requireCertified.fresh, opts.requireCertified.readOnly === true);
      let resultText = text;
      if (e2eeState) {
        try {
          resultText = openE2eeResponse(e2eeState, text);
        } catch (err) {
          // The device may have rotated its E2EE encryption key (its answer is then a signed refusal that does not
          // open). Always refresh the cached identity for the next call; still surface a signed refusal if one came.
          this.invalidateE2eeIdentity(member ?? this.target.deviceId);
          let parsedPlain: unknown;
          try {
            parsedPlain = JSON.parse(text);
          } catch {
            throw err;
          }
          if (parsedPlain && typeof parsedPlain === "object" && "error" in (parsedPlain as Record<string, unknown>)) {
            resultText = text;
          } else {
            throw err;
          }
        }
      }
      try {
        return { result: this.parseBody(response.status, resultText), nonce: parseCallSig(headers[CALL_SIG_HEADER] ?? "")?.nonce, member, ...(replyKey ? { replyKey } : {}) };
      } catch (err) {
        if (err instanceof McpError && err.code === CALLER_REFUSED_CODE) {
          // Refused: the member that was named may not be the one the fleet sends calls to any more, so the next call asks again.
          this.forgetMember();
          // One more try, and only when it is certain that the call did not run anywhere: the member the call was made for says it is not the
          // primary, and proves it is that member (its certificate for the key of the reply is signed by the key the owner's roster names for it).
          // The call was made for that member alone, so no other can have run it. A refusal that no member of the roster signed (a gateway can
          // sign one with a key of its own) or that another member gave is not enough: the call may have run on the member it was made for.
          const reason = (err.data as { reason?: unknown } | undefined)?.reason;
          const replySig = response.headers.get(REPLY_SIG_HEADER);
          const nonce = parseCallSig(headers[CALL_SIG_HEADER] ?? "")?.nonce;
          if (!retried && member !== undefined && reason === "not-primary" && replySig !== null && nonce !== undefined && (await this.authority().certifiedBy(replySig, nonce, body, text, member, { fresh: true }))) {
            retried = true;
            member = await this.fleetMember(method, signal);
            if (member !== undefined) continue;
          }
        }
        throw err;
      }
    }
  }

  /**
   * The reply of a fleet's member that an answer is taken from: it must be certified (see `CallOptions.requireCertified`). A gateway that
   * relays the call can sign a reply of its own, and a pooled target's reply is otherwise only checked for a good signature.
   */
  private async requireCertified(callSig: string | undefined, requestBody: string, replySig: string | null, text: string, member: string | undefined, fresh: boolean, readOnly = false): Promise<void> {
    const fleet = this.target.fleet ?? (this.target.fleetBuddy ? this.target.deviceId : undefined);
    if (fleet === undefined) throw new CliError("an answer that needs the member's certificate was asked of something that is not a fleet");
    if (member === undefined) {
      throw new UnauthenticatedReplyError(
        `the fleet ${fleet} did not say which member runs the call, so its answer cannot be checked`,
        "The member that holds the lease runs a prime that is too old for push: prime update on that machine.",
      );
    }
    const nonce = parseCallSig(callSig ?? "")?.nonce;
    if (replySig !== null && replyCertOf(replySig) === undefined && nonce !== undefined) {
      // A reply that carries no certificate at all is not a forged one: the space made its reply key a moment ago and its member's agent has not certified it yet, or
      // the space refused the call before it could be (the reason it gave is shown).
      const said = refusalReasonOf(text);
      throw new UnauthenticatedReplyError(
        `${member} answered without a certificate: its space is not certified yet (it may still be starting)${said ? `; it says: ${said}` : ""}`,
        readOnly
          ? "Wait a few seconds and run it again. Nothing was acted on."
          : "The answer could not be verified, and the call may have run: look at what it does before you run it again.",
        "no-certificate",
      );
    }
    if (replySig === null || nonce === undefined || !(await this.authority().certifiedBy(replySig, nonce, requestBody, text, member, { fresh }))) {
      throw new UnauthenticatedReplyError(
        `unauthenticated answer from ${member}: no member of the owner's roster vouches for it, so the gateway may have made it`,
        this.authority().pinned()
          ? `${readOnly ? "Nothing was acted on" : "The answer could not be verified, and the call may have run: look at what it does before you run it again"}. Check that ${member} runs a current prime (prime update on it), and that its roster is the owner's.`
          : `The owner of ${fleet} is not pinned on this machine: prime fleets roster pin-caller ${fleet} --owner <fingerprint>`,
        "not-vouched",
      );
    }
  }

  /**
   * A device signs its reply to a signed call. Once a device has signed a reply, its key is pinned, and from then
   * on a reply of its that is unsigned, signed wrongly or signed by another key is not the device's answer, so it
   * is refused (the call may or may not have run, and the message says that: an answer the device signed, a refusal included, is never refused here). A device that has never signed is left alone: it
   * may be an older build. A fleet is answered by whichever member holds the lease, so its replies are checked
   * for a good signature only; their keys come from the fleet's roster, not from a first use.
   */
  private checkReply(callSig: string | undefined, requestBody: string, replySig: string | null, text: string, strict = false): Buffer | undefined {
    const { gateway, deviceId: device } = this.target;
    const pooled = Boolean(this.target.fleet || this.target.fleetBuddy);
    if (strict && pooled) throw new DeviceReplyError("unsigned", `${device} is a fleet: its replies are not checked as a device's`, "Use prime fleets push for a fleet.");
    if (!callSig) {
      if (strict) throw new DeviceReplyError("call-unsigned", "this call was not signed, so its reply cannot be checked", "This machine needs a caller key: prime devices callers");
      return undefined;
    }
    const nonce = parseCallSig(callSig)?.nonce;
    if (!nonce) {
      if (strict) throw new DeviceReplyError("call-unsigned", "this call's signature could not be read, so its reply cannot be checked");
      return undefined;
    }
    let pinned: string | undefined;
    let pinsBroken = false;
    if (!pooled) {
      try {
        pinned = pinnedDeviceKey(gateway, device);
      } catch (err) {
        pinsBroken = true;
        // A push does not go on without the pins: the key of the device cannot be told from the key of a gateway that answers for it.
        if (strict) throw new DeviceReplyError("pins-unreadable", `cannot check the keys pinned for devices: ${err instanceof Error ? err.message : String(err)}`, "Nothing was acted on by this answer. Fix or delete the pins file, then run it again.");
        this.once(`cannot check the keys pinned for devices: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const refuse = (what: string, reason: DeviceReplyError["reason"] = "key-changed"): never => {
      const message = `${device} ${what}; the answer is not shown because the gateway may have made it. The call may or may not have run: do not repeat it before checking`;
      const hint = pinned
        ? `The key pinned for ${device} is ${deviceKeyLabel(Buffer.from(pinned, "base64"))}. If the device really changed its key, run: prime devices callers --device ${device} --forget`
        : `No key is pinned for ${device} yet: ask its host for its reply key (prime devices callers --space <name>) and pin it: prime devices connect ${device} --expect-key <keyId>`;
      throw strict ? new DeviceReplyError(reason, message, hint) : new CliError(message, hint);
    };
    if (replySig === null) {
      if (pinned || strict) refuse("answered a signed call without signing its reply" + (pinned ? ", as it has before" : ""), "unsigned");
      return undefined;
    }
    const pub = verifyReplySig(replySig, nonce, requestBody, text);
    if (!pub) {
      if (pinned || strict) refuse("answered with a signature that does not match the reply", "bad-signature");
      this.once(`the reply from ${device} carries a signature that does not match it; the gateway may have changed the answer`);
      return undefined;
    }
    if (pooled || pinsBroken) return pub;
    try {
      const verdict = checkDeviceKey(gateway, device, pub);
      if (verdict === "changed") refuse(`answered with a different key (${deviceKeyLabel(pub)}) from the one it first used`);
      if (verdict === "unexpected") refuse(`answered with a key (${deviceKeyLabel(pub)}) that is not the one named with --expect-key`, "key-unexpected");
      if (verdict === "pinned" && strict) {
        this.notice(`prime: pinned ${deviceKeyLabel(pub)} for ${device}; compare it with \`prime devices callers --space <name>\` on the space's host`);
      }
    } catch (err) {
      if (err instanceof CliError) throw err;
      if (strict) throw new DeviceReplyError("pins-unreadable", `cannot pin the key of ${device}: ${err instanceof Error ? err.message : String(err)}`, "Nothing was acted on by this answer. Fix the pins file, then run it again.");
      this.once(`cannot pin the key of ${device}: ${err instanceof Error ? err.message : String(err)}`);
    }
    return pub;
  }

  private once(text: string): void {
    if (this.noticed.has(text)) return;
    this.noticed.add(text);
    this.notice(`prime: warning: ${text}`);
  }

  private parseBody(status: number, text: string): unknown {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new CliError(
        `gateway returned a non-JSON response (HTTP ${status})`,
        text.length > 0 ? `Body: ${text.slice(0, 200)}` : undefined,
      );
    }

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new CliError(`gateway returned an unexpected JSON response (HTTP ${status})`, "Expected a JSON-RPC object; nothing was acted on.");
    }
    const envelope = parsed as { result?: unknown; error?: { code?: number; message?: string; data?: unknown } };
    if (envelope.error) {
      throw new McpError(
        typeof envelope.error.code === "number" ? envelope.error.code : -32000,
        envelope.error.message ?? "device returned an error",
        envelope.error.data,
      );
    }
    return envelope.result;
  }

  /** Run `fn` directly, retrying once after an `initialize` handshake if needed. */
  async withHandshake<T>(fn: () => Promise<T>, mode: HandshakeMode = "auto"): Promise<T> {
    if (mode === "never") return fn();
    if (mode === "always") {
      await this.handshake();
      return fn();
    }
    try {
      return await fn();
    } catch (err) {
      if (!this.handshaken && isInitializationComplaint(err)) {
        await this.handshake();
        return fn();
      }
      throw err;
    }
  }

  async handshake(opts: CallOptions = {}): Promise<void> {
    if (this.handshaken) return;
    await this.rpc(
      "initialize",
      {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "prime-cli", version: "0.1.0" },
      },
      opts,
    );
    this.handshaken = true;
    // Best-effort notification; a device that does not implement it is fine.
    try {
      await this.rpc("notifications/initialized", {}, opts);
    } catch {}
  }

  async listTools(opts: CallOptions = {}): Promise<{ name: string; description?: string; inputSchema?: unknown }[]> {
    const result = (await this.withHandshake(() => this.rpc("tools/list", {}, opts), opts.handshake)) as
      | { tools?: unknown }
      | undefined;
    const tools = result && typeof result === "object" && Array.isArray((result as { tools?: unknown }).tools)
      ? ((result as { tools: unknown[] }).tools as Record<string, unknown>[])
      : [];
    return tools
      .filter((t) => t && typeof t === "object" && typeof t.name === "string")
      .map((t) => ({
        name: t.name as string,
        description: typeof t.description === "string" ? t.description : undefined,
        inputSchema: t.inputSchema,
      }));
  }

  async callTool(name: string, args: unknown, opts: CallOptions = {}): Promise<unknown> {
    return this.withHandshake(
      () => this.rpc("tools/call", { name, arguments: args ?? {} }, opts),
      opts.handshake,
    );
  }

  private transportError(err: unknown, timeoutMs: number): Error {
    const message = err instanceof Error ? err.message : String(err);
    const name = err instanceof Error ? err.name : "";
    if (name === "TimeoutError" || name === "AbortError" || /timed? ?out|abort/i.test(message)) {
      return new TimeoutError(
        `request timed out after ${timeoutMs} ms`,
        "Raise it with --timeout <ms>, or set a longer TIMEOUT_MS on the gateway.",
      );
    }
    const where = this.isLocal ? `the space's MCP server at ${this.target.localUrl}` : `the gateway at ${this.target.gateway}`;
    return new NetworkError(
      `cannot reach ${where}: ${message}`,
      this.isLocal
        ? "Check that the space is running ('prime spaces list') and retry."
        : "Check the URL, your network, and any proxy; a 401/404 from the gateway means it is reachable but rejected the request.",
    );
  }

  private httpError(status: number, text: string): Error {
    const detail = errorDetail(text);
    switch (status) {
      case 401:
        return new AuthError(
          "unauthorized" + (detail ? `: ${detail}` : ""),
          this.isLocal
            ? "The space's token does not match its config entry; 'prime spaces delete' and create it again."
            : "Check --gateway-token (gateway credential) and --token (device credential). Run 'prime devices connect' to update them.",
        );
      case 404:
        return new HttpError(
          404,
          (this.isLocal ? "space MCP endpoint not found (404)" : "gateway endpoint not found (404)") + (detail ? `: ${detail}` : ""),
          this.isLocal
            ? "The space process may still be booting; 'prime spaces list' shows its state."
            : "Verify the gateway URL - it should be the Worker origin, e.g. https://prime.tuanm.workers.dev",
        );
      case 405:
        return new HttpError(405, "gateway rejected the request method (405)");
      case 413:
        return new HttpError(413, "arguments too large for the gateway (413)", "MAX_BODY_BYTES caps the relayed body.");
      case 429:
        return new CliError("rate limited by the gateway (429)", "Retry shortly, or raise RATE_LIMIT_MAX on the gateway.");
      case 503:
        // A call that addressed a fleet gets the fleet's own answer: which
        // member holds the lease, and that it cannot be reached.
        if (!this.isLocal && this.target.fleet) {
          // The gateway names the member that holds the lease and says its link is down: that is the first line, as it said it.
          const said = fleetRefusal(text);
          return new OfflineError(
            said ? (said.error.startsWith("the fleet's ") ? said.error : `the fleet's primary is not reachable: ${said.error}`) : "the fleet's primary is not reachable right now",
            said?.hint ?? "The member that holds the lease is not connected. A member whose link to the gateway stays down loses the lease after a minute; retry in a moment.",
          );
        }
        return new OfflineError(
          this.isLocal ? "space is not running" : detail === "device busy" ? "device is busy (too many in-flight requests)" : "device is offline",
          this.isLocal
            ? `The container for "${this.target.deviceId}" is stopped. Run 'prime spaces start <name>'.`
            : `No live tunnel for "${this.target.deviceId}". Start the device (e.g. the Browser MCP extension) and confirm it shows Connected, then retry.`,
        );
      case 502:
        // The leg to the device dropped: a transport failure like a reset one (a push does not give up on it, and does not tell the device to let go).
        return new NetworkError("device send failed (502)", "The tunnel dropped mid-request; retry.");
      case 504:
        return new TimeoutError("gateway timed out waiting for the device (504)");
      default:
        return new HttpError(status, `gateway error HTTP ${status}${detail ? `: ${detail}` : ""}`);
    }
  }
}

/** The refusal a gateway gave a call to a fleet, as its own `error` and `hint` (not joined, so the first line is the gateway's message). */
function fleetRefusal(text: string): { error: string; hint?: string } | undefined {
  try {
    const parsed = JSON.parse(text) as { error?: unknown; hint?: unknown };
    if (typeof parsed.error !== "string" || parsed.error === "") return undefined;
    return { error: parsed.error.slice(0, 300), ...(typeof parsed.hint === "string" && parsed.hint !== "" ? { hint: parsed.hint.slice(0, 300) } : {}) };
  } catch {
    return undefined;
  }
}

function errorDetail(text: string): string | undefined {
  if (!text) return undefined;
  try {
    const parsed = JSON.parse(text) as { error?: unknown; hint?: unknown };
    if (typeof parsed.error === "string") {
      return typeof parsed.hint === "string" ? `${parsed.error} - ${parsed.hint}` : parsed.error;
    }
  } catch {}
  return text.slice(0, 200);
}

/** Last JSON object in an SSE body (what MCP Streamable HTTP may reply with). */
function sseLastJson(text: string): string | undefined {
  const chunks = text
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter(Boolean);
  for (let i = chunks.length - 1; i >= 0; i--) {
    try {
      JSON.parse(chunks[i]!);
      return chunks[i];
    } catch {}
  }
  return chunks[chunks.length - 1];
}

/** Did the device reject us for not having initialized the session? */
function isInitializationComplaint(err: unknown): boolean {
  if (err instanceof McpError) {
    if (err.code === -32002) return true; // "Server not initialized"
    return /initiali[sz]/i.test(err.message);
  }
  return false;
}
