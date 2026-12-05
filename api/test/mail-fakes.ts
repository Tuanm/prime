// What the mail tests stand in for: a Durable Object's SQLite storage (a real SQLite, through bun:sqlite), an R2 bucket, and a
// Durable Object namespace that hands out real MailboxDO / RegistryDO instances in the same process. Nothing here touches the
// network, a file or the real Cloudflare account.

import { Database } from "bun:sqlite";
import { installStreamPolyfill, removeStreamPolyfill } from "./stream-polyfill";

/** The stream the Workers runtime has and Bun does not. Installed for the length of one test file (`beforeAll`), then removed. */
export { installStreamPolyfill, removeStreamPolyfill };

type Row = Record<string, unknown>;

/** The surface of `ctx.storage.sql` the mailbox uses, over an in-memory SQLite. */
export function fakeSql(state: { db: Database }) {
  return {
    exec(query: string, ...bindings: unknown[]) {
      const rows = state.db.query(query).all(...(bindings as never[])) as Row[];
      const cursor = {
        toArray: () => rows,
        one: () => {
          if (rows.length !== 1) throw new Error("expected exactly one row, got " + rows.length);
          return rows[0]!;
        },
        [Symbol.iterator]: () => rows[Symbol.iterator](),
        rowsRead: rows.length,
        rowsWritten: 0,
        columnNames: rows[0] ? Object.keys(rows[0]) : [],
      };
      return cursor;
    },
  };
}

export interface FakeCtx {
  ctx: unknown;
  state: { db: Database; alarm: number | null; deletedAll: number; kv: Map<string, unknown> };
}

/** A Durable Object context with SQL storage, an alarm and a key-value store. */
export function fakeCtx(): FakeCtx {
  const state = { db: new Database(":memory:"), alarm: null as number | null, deletedAll: 0, kv: new Map<string, unknown>() };
  const sql = fakeSql(state);
  const waiting: Promise<unknown>[] = [];
  const blocking: Promise<unknown>[] = [];
  const ctx = {
    storage: {
      sql,
      transactionSync<T>(fn: () => T): T {
        return fn();
      },
      async getAlarm() {
        return state.alarm;
      },
      async setAlarm(at: number | Date) {
        state.alarm = typeof at === "number" ? at : at.getTime();
      },
      async deleteAlarm() {
        state.alarm = null;
      },
      async deleteAll() {
        state.db.close();
        state.db = new Database(":memory:");
        state.kv.clear();
        state.alarm = null;
        state.deletedAll++;
      },
      async get<T>(key: string): Promise<T | undefined> {
        return structuredClone(state.kv.get(key)) as T | undefined;
      },
      async put(key: string, value: unknown): Promise<void> {
        state.kv.set(key, structuredClone(value));
      },
      async delete(key: string): Promise<boolean> {
        return state.kv.delete(key);
      },
      async list<T>(): Promise<Map<string, T>> {
        return new Map(state.kv as Map<string, T>);
      },
    },
    blockConcurrencyWhile(fn: () => Promise<unknown>) {
      const running = fn();
      blocking.push(running);
      return running;
    },
    /** Wait for the work a constructor handed to blockConcurrencyWhile. */
    async ready() {
      await Promise.all(blocking);
    },
    waitUntil(p: Promise<unknown>) {
      waiting.push(p);
    },
    async settle() {
      await Promise.all(waiting.splice(0));
    },
  };
  return { ctx, state };
}

export interface FakeBucket {
  objects: Map<string, Uint8Array>;
  /** When each object was stored (the clock the tests move). */
  uploaded: Map<string, number>;
  puts: string[];
  gets: string[];
  deletes: string[];
  lists: number;
  failPut: boolean;
  put(key: string, value: ReadableStream<Uint8Array> | Uint8Array | string, options?: unknown): Promise<{ size: number }>;
  get(key: string, options?: { range?: { offset: number; length: number } }): Promise<null | { body: ReadableStream<Uint8Array>; size: number; arrayBuffer(): Promise<ArrayBuffer> }>;
  delete(keys: string | string[]): Promise<void>;
  list(options?: { prefix?: string; limit?: number; cursor?: string }): Promise<{ objects: { key: string; uploaded: Date }[]; truncated: boolean; cursor?: string }>;
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/** An in-memory R2 bucket that records what was asked of it. */
export function fakeBucket(): FakeBucket {
  const bucket: FakeBucket = {
    objects: new Map(),
    uploaded: new Map(),
    puts: [],
    gets: [],
    deletes: [],
    lists: 0,
    failPut: false,
    async put(key, value) {
      bucket.puts.push(key);
      if (bucket.failPut) throw new Error("r2 down");
      const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value instanceof Uint8Array ? value : await readAll(value);
      bucket.objects.set(key, bytes);
      bucket.uploaded.set(key, Date.now());
      return { size: bytes.byteLength };
    },
    async get(key, options) {
      bucket.gets.push(key);
      const whole = bucket.objects.get(key);
      if (!whole) return null;
      const bytes = options?.range ? whole.slice(options.range.offset, options.range.offset + options.range.length) : whole;
      return {
        body: new Response(bytes).body!,
        size: bytes.byteLength,
        arrayBuffer: async () => bytes.slice().buffer,
      };
    },
    async delete(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) {
        bucket.deletes.push(k);
        bucket.objects.delete(k);
      }
    },
    async list(options) {
      bucket.lists++;
      const keys = [...bucket.objects.keys()].filter((k) => !options?.prefix || k.startsWith(options.prefix)).sort();
      const limit = options?.limit ?? 1000;
      const from = Number(options?.cursor ?? 0) || 0;
      const page = keys.slice(from, from + limit);
      const more = keys.length > from + limit;
      return { objects: page.map((key) => ({ key, uploaded: new Date(bucket.uploaded.get(key) ?? Date.now()) })), truncated: more, ...(more ? { cursor: String(from + limit) } : {}) };
    },
  };
  return bucket;
}

/** A DO namespace over a constructor: one instance per name, made on first use. */
export function fakeNamespace<T extends { fetch(request: Request): Promise<Response> }>(make: (name: string) => T) {
  const instances = new Map<string, T>();
  const calls: string[] = [];
  const get = (name: string): T => {
    let instance = instances.get(name);
    if (!instance) {
      instance = make(name);
      instances.set(name, instance);
    }
    return instance;
  };
  return {
    instances,
    /** The paths asked of the objects of this namespace, in order. */
    calls,
    idFromName: (name: string) => name,
    get: (id: string) => {
      const target = get(id);
      return {
        // The DO stubs of the runtime take a URL or a Request.
        fetch: (input: string | Request, init?: RequestInit) => {
          const request = input instanceof Request ? input : new Request(input, init);
          calls.push(new URL(request.url).pathname);
          return target.fetch(request);
        },
      };
    },
    peek: get,
  };
}

/** A message as bytes: header lines, a blank line, a body. Lines end in CRLF as on the wire. */
export function rfc822(headers: Record<string, string>, body: string): Uint8Array {
  const head = Object.entries(headers).map(([k, v]) => k + ": " + v).join("\r\n");
  return new TextEncoder().encode(head + "\r\n\r\n" + body);
}

export function streamOf(bytes: Uint8Array, chunk = 7): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at >= bytes.byteLength) return controller.close();
      controller.enqueue(bytes.slice(at, at + chunk));
      at += chunk;
    },
  });
}
