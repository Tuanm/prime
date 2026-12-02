// The real code-mcp, with a push root, behind a stub gateway that sends it frames the way the gateway does (the raw body and the call signature), and records
// every frame in both directions: what the gateway (and anyone who reads its logs) sees of a push.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { addCaller, parseCallSig, signCall, loadOrCreateCallerKey, type CallerKey } from "../../src/caller-key.ts";
import type { Device, SendOptions } from "./device-push-world.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const WORKER = join(ROOT, "src", "device-push-worker.ts");

export interface TunnelOptions {
  /** Extra code-mcp arguments. */
  args?: string[];
  /** `--push-root`: default a fresh directory; `null` for none; "config" the directory the callers file is in. */
  pushRoot?: string | null;
  /** Tools the test caller is limited to. */
  tools?: string[];
  env?: Record<string, string>;
  callerAuth?: string;
  /** `--activity-log` in the device's directory. */
  activityLog?: boolean;
}

export class TunnelDevice implements Device {
  readonly deviceId = "laptop";
  readonly dir = mkdtempSync(join(tmpdir(), "dpush-tunnel-"));
  readonly home = join(this.dir, "home");
  readonly root: string;
  readonly cfg = join(this.dir, "cfg");
  readonly callers = join(this.cfg, "callers.json");
  readonly stateDir = join(this.cfg, "caller-auth");
  readonly caller: CallerKey;
  readonly stderr: string[] = [];
  /** Every frame, as text, in both directions. */
  readonly wire: string[] = [];
  private spub: string | undefined;
  private socket: { send(text: string): void } | undefined;
  private readonly pending = new Map<string, (m: Record<string, any>) => void>();
  private n = 0;
  private proc!: ReturnType<typeof Bun.spawn>;
  private gw!: ReturnType<typeof Bun.serve>;

  constructor(private readonly options: TunnelOptions = {}) {
    mkdirSync(this.home, { recursive: true });
    mkdirSync(this.cfg, { recursive: true });
    this.root = options.pushRoot === "config" ? this.cfg : (options.pushRoot ?? join(this.dir, "root"));
    if (options.pushRoot !== null) mkdirSync(this.root, { recursive: true });
    this.caller = loadOrCreateCallerKey(join(this.dir, "caller.pem"));
    addCaller(this.callers, { pub: this.caller.publicKey, ...(options.tools ? { tools: options.tools } : {}) });
  }

  async start(): Promise<void> {
    let ready!: () => void;
    const connected = new Promise<void>((r) => (ready = r));
    this.gw = Bun.serve({
      port: 0,
      fetch(req, server) {
        if (server.upgrade(req, { data: undefined })) return undefined;
        return new Response("no", { status: 400 });
      },
      websocket: {
        open: (ws) => {
          this.socket = ws;
        },
        message: (_ws, data) => {
          const text = String(data);
          const m = JSON.parse(text) as Record<string, any>;
          if (m.type === "register") ready();
          else if (m.id && this.pending.has(m.id)) {
            this.wire.push(text);
            this.pending.get(m.id)!(m);
          }
        },
      },
    });
    const free = Bun.serve({ port: 0, fetch: () => new Response("") });
    const port = free.port;
    free.stop(true);
    const rootArgs = this.options.pushRoot === null ? [] : ["--push-root", this.root];
    this.proc = Bun.spawn(
      [
        "bun",
        join(ROOT, "src", "code-mcp.ts"),
        "--gateway",
        `ws://127.0.0.1:${this.gw.port}`,
        "--id",
        "laptop",
        "--port",
        String(port),
        "--bind",
        "127.0.0.1",
        "--caller-auth",
        this.options.callerAuth ?? "enforce",
        "--callers",
        this.callers,
        "--caller-state",
        this.stateDir,
        "--token",
        "t",
        ...rootArgs,
        ...(this.options.activityLog ? ["--activity-log", join(this.dir, "activity.jsonl")] : []),
        ...(this.options.args ?? []),
      ],
      {
        cwd: this.dir,
        env: { ...process.env, HOME: this.home, NODE_ENV: "test", PRIME_DEVICE_PUSH_WORKER_CMD: JSON.stringify([process.execPath, WORKER]), ...(this.options.env ?? {}) },
        stdout: "ignore",
        stderr: "pipe",
      },
    );
    void (async () => {
      const reader = (this.proc.stderr as ReadableStream<Uint8Array>).getReader();
      const dec = new TextDecoder();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        this.stderr.push(dec.decode(value));
      }
    })();
    await Promise.race([
      connected,
      this.proc.exited.then(() => {
        throw new Error(`code-mcp exited: ${this.stderr.join("")}`);
      }),
    ]);
  }

  replySpub(): string {
    if (!this.spub) throw new Error("no signed reply seen yet");
    return this.spub;
  }

  /** One frame, as the gateway sends it, and the device's reply frame. */
  frame(frame: Record<string, unknown>, timeoutMs = 60_000): Promise<Record<string, any>> {
    const id = `f${++this.n}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("no reply from code-mcp\n" + this.stderr.join(""))), timeoutMs);
      this.pending.set(id, (m) => {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve(m);
      });
      const text = JSON.stringify({ id, ...frame });
      this.wire.push(text);
      this.socket!.send(text);
    });
  }

  async send(request: unknown, opts: SendOptions): Promise<{ response: any; nonce: string }> {
    const raw = JSON.stringify(request);
    const sig = opts.noKey ? undefined : signCall(opts.key, "device:laptop", raw, opts.nonce ? { nonce: opts.nonce } : {});
    const sent = opts.tamper ? opts.tamper(raw) : raw;
    const m = await this.frame({ request, raw: sent, ...(sig ? { callerSig: sig } : {}) });
    const header = m.replySig as string | undefined;
    if (typeof header === "string") this.spub ??= header.split(".")[1];
    return { response: m.response ?? (typeof m.responseText === "string" ? JSON.parse(m.responseText) : undefined), nonce: sig ? parseCallSig(sig)!.nonce : "" };
  }

  /** A signed call that is not a push (a ping), and how long the answer took. */
  async ping(): Promise<number> {
    const t = performance.now();
    const { response } = await this.send({ jsonrpc: "2.0", id: ++this.n, method: "ping" }, { key: this.caller });
    if (response?.error) throw new Error("ping refused: " + JSON.stringify(response.error));
    return performance.now() - t;
  }

  stop(): void {
    try {
      this.proc.kill();
    } catch {
      // gone
    }
    this.gw?.stop(true);
    rmSync(this.dir, { recursive: true, force: true });
  }
}

export const writeTree = (root: string, files: Record<string, string>): void => {
  for (const [path, content] of Object.entries(files)) {
    const file = join(root, ...path.split("/"));
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, content);
  }
};
