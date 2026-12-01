// The `push` tool of `prime serve` for a fleet: `<fleet>__push` (design §2.11). It reads files of the machine that runs `prime serve`, limited to
// the push roots, and copies them into the fleet primary's work dir through the same core as `prime fleets push`.
//
// A push can take longer than a client waits for a tool call, so a call that is not done after `wait_s` answers `running` with the push id; the push
// goes on in the background and `push {resume: <id>}` waits for it again (or, after `prime serve` itself was restarted, carries on from the resume
// file). While the call waits, a client that sent a progress token is told how far it is.

import { PushError } from "./fleet-push-messages.ts";
import { pushToFleet, type PushDeps, type PushProgress, type PushResult } from "./fleet-push.ts";
import { renderResult } from "./fleet-push-cli.ts";
import { resolveToolSource } from "./fleet-push-roots.ts";

export const PUSH_TOOL_NAME = "push";
const DEFAULT_WAIT_S = 50;
const MIN_WAIT_S = 5;
const MAX_WAIT_S = 3600;
const PROGRESS_EVERY_MS = 5000;

export const PUSH_TOOL: Record<string, unknown> & { name: string } = {
  name: PUSH_TOOL_NAME,
  description:
    "Copy a file or directory FROM THE MACHINE RUNNING `prime serve` (limited to its push roots: the directory prime serve was started in, or --push-root) into the fleet's primary work dir, then publish a fleet snapshot. Reads local files of that machine, not the client's. Ignored, nested-repo and secret-looking files are skipped and listed. Returns counts and the snapshot seq.",
  inputSchema: {
    type: "object",
    required: ["src", "dest"],
    properties: {
      src: { type: "string" },
      dest: { type: "string" },
      delete: { type: "boolean", default: false },
      dry_run: { type: "boolean", default: false },
      exclude: { type: "array", items: { type: "string" } },
      force: { type: "boolean", default: false },
      resume: { type: "string" },
      wait_s: { type: "integer", minimum: MIN_WAIT_S, maximum: MAX_WAIT_S, default: DEFAULT_WAIT_S },
    },
  },
};

export interface ToolResult {
  content: Array<{ type: "text"; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface PushToolOptions {
  roots: readonly string[];
  cwd: string;
  home?: string;
  /** What a push needs for this fleet, for this call (its source rules and its progress). */
  open: (fleet: string, io: { resolveSrc: (src: string) => string; onProgress: (p: PushProgress) => void; note: (t: string) => void }) => Promise<PushDeps>;
  note: (text: string) => void;
  /** Sends a progress notification to the client that asked (stdio). */
  progress?: (token: string | number, p: { progress: number; total: number; message: string }) => void;
}

interface Run {
  fleet: string;
  settled: Promise<{ result?: PushResult; error?: unknown }>;
  pushId: string;
  last: PushProgress | undefined;
  done: boolean;
}

const ID_RE = /^[A-Za-z0-9_-]{22}$/;

export class PushTool {
  private readonly runs = new Map<string, Run>();
  constructor(private readonly opts: PushToolOptions) {}

  async call(fleet: string, args: unknown, progressToken?: string | number): Promise<ToolResult> {
    try {
      return await this.run(fleet, args, progressToken);
    } catch (err) {
      return toolError(fleet, err);
    }
  }

  private async run(fleet: string, raw: unknown, token: string | number | undefined): Promise<ToolResult> {
    const a = validate(raw);
    let run: Run | undefined;
    if (a.resume !== undefined) {
      run = this.runs.get(a.resume);
      if (run && run.fleet !== fleet) run = undefined;
    }
    if (!run) run = await this.start(fleet, a);
    return this.wait(run, a.waitS, token);
  }

  private async start(fleet: string, a: Args): Promise<Run> {
    const run: Run = { fleet, settled: undefined as never, pushId: a.resume ?? "", last: undefined, done: false };
    const roots = this.opts.roots;
    const deps = await this.opts.open(fleet, {
      resolveSrc: (src) => resolveToolSource(src, roots, this.opts.cwd, this.opts.home),
      onProgress: (p) => {
        run.last = p;
        if (p.pushId && run.pushId !== p.pushId) {
          if (run.pushId) this.runs.delete(run.pushId);
          run.pushId = p.pushId;
          this.runs.set(p.pushId, run);
        }
      },
      note: this.opts.note,
    });
    run.settled = pushToFleet(deps, {
      src: a.src ?? "",
      dest: a.dest ?? "",
      ...(a.delete ? { delete: true } : {}),
      ...(a.dryRun ? { dryRun: true } : {}),
      ...(a.force ? { force: true } : {}),
      ...(a.exclude.length > 0 ? { exclude: a.exclude } : {}),
      ...(a.resume !== undefined ? { resume: a.resume } : {}),
    }).then(
      (result) => ({ result }),
      (error: unknown) => ({ error }),
    ).finally(() => {
      run.done = true;
      if (run.pushId) setTimeout(() => this.runs.delete(run.pushId), 10 * 60_000).unref();
    });
    return run;
  }

  private async wait(run: Run, waitS: number, token: string | number | undefined): Promise<ToolResult> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let ticker: ReturnType<typeof setInterval> | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), waitS * 1000);
    });
    if (token !== undefined && this.opts.progress) {
      const send = this.opts.progress;
      ticker = setInterval(() => {
        const p = run.last;
        if (p) send(token, { progress: p.bytesDone, total: p.bytesTotal, message: p.message });
      }, PROGRESS_EVERY_MS);
    }
    try {
      const first = await Promise.race([run.settled, timeout]);
      if (first === "timeout") return running(run);
      if (first.error !== undefined) throw first.error;
      return done(run.fleet, first.result!);
    } finally {
      if (timer) clearTimeout(timer);
      if (ticker) clearInterval(ticker);
    }
  }
}

interface Args {
  src?: string;
  dest?: string;
  delete: boolean;
  dryRun: boolean;
  force: boolean;
  exclude: string[];
  resume?: string;
  waitS: number;
}

function validate(raw: unknown): Args {
  if (raw === undefined || raw === null) raw = {};
  if (typeof raw !== "object" || Array.isArray(raw)) throw new PushError("usage", "push: the arguments must be an object");
  const o = raw as Record<string, unknown>;
  const bool = (k: string): boolean => {
    const v = o[k];
    if (v === undefined) return false;
    if (typeof v !== "boolean") throw new PushError("usage", `push: ${k} must be true or false`);
    return v;
  };
  const text = (k: string): string | undefined => {
    const v = o[k];
    if (v === undefined) return undefined;
    if (typeof v !== "string") throw new PushError("usage", `push: ${k} must be a string`);
    return v;
  };
  let exclude: string[] = [];
  if (o.exclude !== undefined) {
    if (!Array.isArray(o.exclude) || o.exclude.some((e) => typeof e !== "string")) throw new PushError("usage", "push: exclude must be a list of strings");
    exclude = o.exclude as string[];
  }
  const waitRaw = o.wait_s;
  if (waitRaw !== undefined && (typeof waitRaw !== "number" || !Number.isInteger(waitRaw))) throw new PushError("usage", "push: wait_s must be a whole number of seconds");
  const waitS = Math.min(MAX_WAIT_S, Math.max(MIN_WAIT_S, (waitRaw as number | undefined) ?? DEFAULT_WAIT_S));
  const resume = text("resume");
  if (resume !== undefined && !ID_RE.test(resume)) throw new PushError("usage", "push: resume is the id of a push that was started");
  const src = text("src");
  const dest = text("dest");
  if (resume === undefined && (src === undefined || src === "" || dest === undefined)) throw new PushError("usage", "push: src and dest are required");
  return { ...(src !== undefined ? { src } : {}), ...(dest !== undefined ? { dest } : {}), delete: bool("delete"), dryRun: bool("dry_run"), force: bool("force"), exclude, ...(resume !== undefined ? { resume } : {}), waitS };
}

function running(run: Run): ToolResult {
  const p = run.last;
  const sc = { ok: true, status: "running", pushId: run.pushId, phase: p?.phase ?? "scan", bytesDone: p?.bytesDone ?? 0, bytesTotal: p?.bytesTotal ?? 0 };
  return {
    content: [{ type: "text", text: `push ${run.pushId} is still running (${p?.message ?? "starting"}). Call push with {"resume":"${run.pushId}"} to wait for it again.` }],
    structuredContent: sc,
  };
}

function done(fleet: string, r: PushResult): ToolResult {
  return { content: [{ type: "text", text: renderResult(fleet, r) }], structuredContent: { ...r } };
}

function toolError(fleet: string, err: unknown): ToolResult {
  if (err instanceof PushError) {
    const again = err.pushId ? `\nThe push can be carried on: call push with {"resume":"${err.pushId}"}.` : "";
    const text = (err.hint ? `${err.message}\n${err.hint}` : err.message) + again;
    return { content: [{ type: "text", text: `prime serve: ${fleet}: push: ${text}` }], structuredContent: { ok: false, code: err.code, error: err.message, ...(err.hint ? { hint: err.hint } : {}), ...(err.pushId ? { pushId: err.pushId } : {}) }, isError: true };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { content: [{ type: "text", text: `prime serve: ${fleet}: push: ${message}` }], structuredContent: { ok: false, code: "error", error: message }, isError: true };
}
