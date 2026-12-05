// A whole gateway in one process for the mail tests: the real RegistryDO and MailboxDO classes, in-memory storage, an in-memory
// bucket and a send_email binding that records what it was asked to send. Requests go through the real route handlers.
//
// The device map the routes read is cached for two seconds per isolate, so the clock here is skewed forward after a change to the
// registry (`tick`), instead of the tests sleeping.

import { mock } from "bun:test";

mock.module("cloudflare:workers", () => ({
  DurableObject: class {
    ctx: unknown;
    env: unknown;
    constructor(ctx: unknown, env: unknown) {
      this.ctx = ctx;
      this.env = env;
    }
  },
}));
const { RegistryDO } = await import("../src/registry-do");
const { MailboxDO } = await import("../src/mail-do");
const { MailTempIndexDO } = await import("../src/mail-temp-do");
const { handleMail, handleEmail, sweepMail, resetMailAliasCache } = await import("../src/mail-routes");
const { handleMailAdmin } = await import("../src/mail-admin");
const { handleFiles } = await import("../src/files-routes");
const { loadConfig } = await import("../src/config");
const { invalidateDisabledCache } = await import("../src/device-state");
const { fakeBucket, fakeCtx, fakeNamespace, streamOf, installStreamPolyfill, removeStreamPolyfill } = await import("./mail-fakes");

export const PEPPER = "mail-world-test-pepper-0123456789abcdef";
export const DOMAIN = "mail.example.com";

const realNow = Date.now.bind(Date);
let skew = 0;

/** Start the skewed clock (in `beforeAll`) and put the stream polyfill in place. Date.now is global, so `restoreWorld` must follow (`afterAll`). */
export function installWorld(): void {
  skew = 0;
  Date.now = () => realNow() + skew;
  installStreamPolyfill();
}
export function restoreWorld(): void {
  Date.now = realNow;
  removeStreamPolyfill();
}

/** Move the clock forward, so that caches kept for a few seconds have expired. */
export function tick(ms = 10_000): void {
  skew += ms;
  invalidateDisabledCache();
  resetMailAliasCache();
}

export interface SentMail {
  from: string;
  to: string[];
  cc?: string[];
  subject: string;
  text: string;
  headers?: Record<string, string>;
}

export interface Rejection {
  reason: string;
}

export async function makeWorld(vars: Record<string, string | undefined> = {}) {
  // What a previous world's isolate remembered (aliases, inbound answers, admitted temporary names) is not this world's.
  resetMailAliasCache();
  const bucket = fakeBucket();
  const sent: SentMail[] = [];
  const outcome: { error?: unknown } = {};
  const registryCtx = new Map<string, ReturnType<typeof fakeCtx>>();
  const boxes = new Map<string, ReturnType<typeof fakeCtx>>();

  const env: Record<string, unknown> = {
    TOKEN_PEPPER: PEPPER,
    MAIL_DOMAIN: DOMAIN,
    MAIL_BUCKET: bucket,
    MAIL_OUT: {
      send: async (message: SentMail) => {
        if (outcome.error) throw outcome.error;
        sent.push(structuredClone(message));
        return { messageId: "<cf-" + sent.length + "@example.invalid>" };
      },
    },
    ...vars,
  };
  const registries = fakeNamespace((name) => {
    const fake = fakeCtx();
    registryCtx.set(name, fake);
    const reg = new RegistryDO(fake.ctx as never, env as never);
    return reg as unknown as { fetch(r: Request): Promise<Response> };
  });
  const mailboxes = fakeNamespace((name) => {
    const fake = fakeCtx();
    boxes.set(name, fake);
    return new MailboxDO(fake.ctx as never, env as never) as unknown as { fetch(r: Request): Promise<Response> };
  });
  const tempCtx = new Map<string, ReturnType<typeof fakeCtx>>();
  const temp = fakeNamespace((name) => {
    const fake = fakeCtx();
    tempCtx.set(name, fake);
    return new MailTempIndexDO(fake.ctx as never, env as never) as unknown as { fetch(r: Request): Promise<Response>; alarm(): Promise<void> };
  });
  env.REGISTRY = registries;
  if (!("MAILBOX" in vars)) env.MAILBOX = mailboxes;
  if (!("MAIL_TEMP_INDEX" in vars)) env.MAIL_TEMP_INDEX = temp;
  registries.peek("global");
  await (registryCtx.get("global")!.ctx as { ready(): Promise<void> }).ready();

  const registry = async (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") => {
    const res = await registries.get("global").fetch("https://registry" + path, {
      method,
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, any> };
  };

  const tokens = new Map<string, string>();
  const register = async (deviceId: string) => {
    const token = "token-" + deviceId;
    tokens.set(deviceId, token);
    const res = await registry("/upsert", { deviceId, token });
    if (res.status !== 200) throw new Error("register failed " + res.status);
    tick();
    return { deviceId, token };
  };
  const registerAnonymous = async () => {
    const res = await registry("/anon/create", { ip: "203.0.113.9" });
    tick();
    return { deviceId: res.json.deviceId as string, token: res.json.token as string };
  };

  const limiter = { allowed: true, allow() { return this.allowed; } };

  /** A request to /api/mail* as a device (Basic), or with no credential. */
  const api = async (
    method: string,
    path: string,
    opts: { as?: { deviceId: string; token: string } | null; cookie?: string | null; body?: unknown; rawBody?: string; headers?: Record<string, string>; contentType?: string } = {},
  ) => {
    const headers: Record<string, string> = { ...opts.headers };
    if (opts.as) headers.authorization = "Basic " + btoa(opts.as.deviceId + ":" + opts.as.token);
    if (opts.cookie) headers.cookie = opts.cookie;
    if (opts.body !== undefined || opts.rawBody !== undefined) headers["content-type"] = "application/json";
    // A content type given outright replaces it ("" leaves the request without one).
    if (opts.contentType !== undefined) {
      if (opts.contentType === "") delete headers["content-type"];
      else headers["content-type"] = opts.contentType;
    }
    const request = new Request("https://gw.example.test" + path, {
      method,
      headers,
      body: opts.rawBody ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body)),
    });
    const response = await handleMail({ request, env: env as never, url: new URL(request.url), limiter });
    if (!response) return { status: 0, json: {} as Record<string, any>, text: "", response: null as Response | null, headers: new Headers() };
    const text = await response.clone().text();
    let json: Record<string, any> = {};
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: response.status, json, text, response, headers: response.headers };
  };

  /** The page's own sign-in (POST /api/session, which /files uses), and what a request through it looks like afterwards. */
  const session = async (body: unknown, opts: { https?: boolean } = {}) => {
    const request = new Request((opts.https === false ? "http" : "https") + "://gw.example.test/api/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const response = await handleFiles({ request, env: env as never, url: new URL(request.url), cfg: loadConfig(env as never), limiter });
    if (!response) throw new Error("/api/session was not handled");
    const setCookie = response.headers.get("set-cookie");
    return { status: response.status, json: (await response.json().catch(() => ({}))) as Record<string, any>, cookie: setCookie ? setCookie.split(";")[0]! : null, setCookie };
  };
  /** A request to /mails (the page), as a browser makes it. */
  const page = async (method: string, path = "/mails", opts: { cookie?: string | null; as?: { deviceId: string; token: string } | null } = {}) => {
    const headers: Record<string, string> = {};
    if (opts.cookie) headers.cookie = opts.cookie;
    if (opts.as) headers.authorization = "Basic " + btoa(opts.as.deviceId + ":" + opts.as.token);
    const request = new Request("https://gw.example.test" + path, { method, headers });
    const response = await handleMail({ request, env: env as never, url: new URL(request.url), limiter });
    if (!response) return { status: 0, text: "", headers: new Headers(), response: null as Response | null };
    return { status: response.status, text: method === "HEAD" ? "" : await response.clone().text(), headers: response.headers, response };
  };

  /** A request to /admin/api/mail*, as the handler sees it once Access has let it through (that check is index.ts's, tested with the worker). */
  const admin = async (method: string, path: string, opts: { body?: unknown; headers?: Record<string, string> } = {}) => {
    const request = new Request("https://gw.example.test" + path, {
      method,
      headers: { ...(opts.body !== undefined ? { "content-type": "application/json" } : {}), ...opts.headers },
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    });
    const response = await handleMailAdmin({ request, env: env as never, url: new URL(request.url) });
    if (!response) return { status: 0, json: {} as Record<string, any>, text: "", response: null as Response | null, headers: new Headers() };
    const text = await response.clone().text();
    let json: Record<string, any> = {};
    try {
      json = JSON.parse(text);
    } catch {}
    return { status: response.status, json, text, response, headers: response.headers };
  };

  /** Mail arriving from Email Routing. */
  const deliver = async (to: string, bytes: Uint8Array, opts: { from?: string; rawSize?: number } = {}) => {
    const rejects: string[] = [];
    const message = {
      to,
      from: opts.from ?? "sender@example.org",
      raw: bytes.byteLength ? streamOf(bytes, 11) : new ReadableStream({ start: (c) => c.close() }),
      rawSize: opts.rawSize ?? bytes.byteLength,
      headers: new Headers(),
      setReject: (reason: string) => rejects.push(reason),
    };
    let thrown: unknown = null;
    try {
      await handleEmail(message as never, env as never);
    } catch (error) {
      thrown = error;
    }
    return { rejects, thrown };
  };

  const aliasOf = async (device: { deviceId: string; token: string }) => (await api("GET", "/api/mail", { as: device })).json.alias as string;

  return {
    env,
    bucket,
    sent,
    outcome,
    registry,
    register,
    registerAnonymous,
    limiter,
    api,
    admin,
    session,
    page,
    deliver,
    aliasOf,
    sweep: () => sweepMail(env as never),
    boxes,
    mailboxes,
    registries,
    temp,
    box: (alias: string) => boxes.get(alias)!,
    /** The temporary-address index's own storage (its alarm). */
    tempState: () => tempCtx.get("global")!.state,
    /** Fire a temporary box's own alarm, as the runtime does when it is due. */
    boxAlarm: (alias: string) => (mailboxes.peek(alias) as unknown as { alarm(): Promise<void> }).alarm(),
    indexAlarm: () => (temp.peek("global") as unknown as { alarm(): Promise<void> }).alarm(),
  };
}
