// The real tool server (bun src/index.ts code-mcp), started the way a space and `prime connect` start it: the tokens come in a file or on a pipe,
// and a shell run by a tool sees neither them nor any credential variable, nor the tool server's own environment or command line with one.

import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { codeMcpLaunch } from "../src/connect.ts";
import { GATEWAY_TOKEN_STDIN_ENV, selfCommand } from "../src/code-mcp-host.ts";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

const ENTRY = join(import.meta.dir, "..", "src", "index.ts");
const LOCAL = "localtok-VALUE-31415";
const GATEWAY = "gatewaytok-VALUE-27182";
/** Values that an environment of the tool server carries (an old launcher, a shell of the user): none may reach a tool's shell. */
const PLANTED: Record<string, string> = {
  PRIME_CHILD_DEVICE_TOKEN: "planted-child-VALUE-1",
  PRIME_SPACE_TOKEN: "planted-space-VALUE-2",
  PRIME_DEVICE_TOKEN: "planted-device-VALUE-3",
  PRIME_GATEWAY_TOKEN: "planted-gateway-VALUE-4",
  PRIME_FLEET_OPERATOR_TOKEN: "planted-operator-VALUE-5",
  PRIME_CALLER_KEY: "/planted/caller-VALUE-6.pem",
  PRIME_VAULT_KEY: "planted-vault-VALUE-7",
  PRIME_FLEET_OWNER_KEY: "planted-owner-VALUE-8",
};

const dirs: string[] = [];
const procs: Array<{ kill(): void; exited: Promise<number> }> = [];
afterEach(async () => {
  for (const p of procs.splice(0)) {
    p.kill();
    await p.exited;
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const scratch = (): string => {
  const d = mkdtempSync(join(tmpdir(), "prime-env-scrub-"));
  dirs.push(d);
  return d;
};

async function freePort(): Promise<number> {
  const s = Bun.serve({ port: 0, fetch: () => new Response("") });
  const port = s.port!;
  await s.stop(true);
  return port;
}

async function rpc(port: number, token: string, body: unknown): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + token }, body: JSON.stringify(body) });
}

async function waitReady(port: number, token: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    try {
      const r = await rpc(port, token, { jsonrpc: "2.0", id: 1, method: "ping" });
      if (r.status === 200) return;
    } catch {}
    await Bun.sleep(100);
  }
  throw new Error("code-mcp did not answer");
}

async function bash(port: number, token: string, cwd: string, command: string): Promise<string> {
  const r = await rpc(port, token, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "bash", arguments: { cwd, command } } });
  const reply = (await r.json()) as { result?: { content?: Array<{ text: string }> } };
  return reply.result?.content?.map((c) => c.text).join("\n") ?? "";
}

/** What the tool server's own process exposes to another process of the same user: its command line and its environment block. */
const SELF_VIEW =
  'if [ -r /proc/$PPID/environ ]; then tr "\\0" "\\n" < /proc/$PPID/environ; tr "\\0" "\\n" < /proc/$PPID/cmdline; else ps eww -o command= -p $PPID; fi';

/**
 * Whether a tool's shell can look at the tool server's command line and environment here (/proc on Linux, `ps eww` on macOS; a sandbox may refuse
 * it). Found out with a server that is given its token as an argument and a credential in its environment: if the view cannot show those, it
 * cannot show their absence either, and a test that expects nothing would pass for nothing.
 */
let viewWorks: Promise<boolean> | undefined;
function canSeeServer(): Promise<boolean> {
  viewWorks ??= (async () => {
    const dir = scratch();
    const port = await freePort();
    const proc = Bun.spawn(["bun", ENTRY, "code-mcp", "--port", String(port), "--bind", "127.0.0.1", "--token", LOCAL], {
      cwd: dir,
      env: { ...process.env, HOME: dir },
      stdout: "ignore",
      stderr: "ignore",
    });
    procs.push(proc);
    await waitReady(port, LOCAL);
    const seen = (await bash(port, LOCAL, dir, SELF_VIEW)).includes(LOCAL);
    if (!seen) console.warn("tool-env-scrub: this environment does not let a tool's shell read its parent's command line; the checks of it are skipped");
    return seen;
  })();
  return viewWorks;
}

/**
 * The `run` tool: JavaScript in a child of the tool server. It returns the part of that child's environment that matters here (a whole
 * environment is large, on Windows too large to come back as one reply): every variable named like prime's, a marker or a planted one,
 * or whose value is one of the planted values.
 */
async function runEnv(port: number, token: string): Promise<Record<string, string>> {
  const r = await rpc(port, token, { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "run", arguments: { code: "return Object.fromEntries(Object.entries(process.env).filter(([k, v]) => /PRIME|VALUE|MCP_CODE|VISIBLE/i.test(k + '=' + v)));" } } });
  const reply = (await r.json()) as { result?: { content?: Array<{ text: string }>; isError?: boolean } };
  const text = reply.result?.content?.map((c) => c.text).join("\n") ?? "";
  if (reply.result?.isError) throw new Error("the run tool failed: " + text.slice(0, 300));
  try {
    return JSON.parse(text) as Record<string, string>;
  } catch {
    throw new Error("the run tool did not answer with its environment: " + text.slice(0, 300));
  }
}

/** A gateway that records the device token each tunnel presents. */
function stubGateway(): { port: number; seen: Array<string | null>; registered: Promise<void>; stop(): Promise<void> } {
  const seen: Array<string | null> = [];
  let connected!: () => void;
  const registered = new Promise<void>((r) => (connected = r));
  const gw = Bun.serve({
    port: 0,
    fetch: (req, server) => {
      seen.push(req.headers.get("x-device-token"));
      connected();
      return server.upgrade(req) ? undefined : new Response("no", { status: 400 });
    },
    websocket: { message() {}, open() {} },
  });
  return { port: gw.port!, seen, registered, stop: async () => void (await gw.stop(true)) };
}

describe("the tool server started by a space's entrypoint", () => {
  test.skipIf(process.platform === "win32")("a tool's shell has no credential in its environment, even when the tool server was started with them in its own", async () => {
    const dir = scratch();
    const port = await freePort();
    const proc = Bun.spawn(["bun", ENTRY, "code-mcp", "--port", String(port), "--bind", "127.0.0.1", "--token-file", "-"], {
      cwd: dir,
      env: { ...process.env, HOME: dir, ...PLANTED, VISIBLE_SETTING: "kept" },
      stdin: "pipe",
      stdout: "ignore",
      stderr: "ignore",
    });
    procs.push(proc);
    proc.stdin.write(LOCAL + "\n");
    await proc.stdin.end();
    await waitReady(port, LOCAL);
    const env = await bash(port, LOCAL, dir, "env");
    expect(env).toContain("PATH=");
    for (const [name, value] of Object.entries(PLANTED)) {
      expect(env).not.toContain(name);
      expect(env).not.toContain(value);
    }
    expect(env).not.toContain(LOCAL);
    // a job that the tool starts is a child too
    const job = await bash(port, LOCAL, dir, "sh -c 'env' | cat");
    for (const value of Object.values(PLANTED)) expect(job).not.toContain(value);
  }, 60_000);

  test("the code of the run tool gets the server's environment without prime's credentials, and without the marker that asks for a token on stdin", async () => {
    const dir = scratch();
    const port = await freePort();
    const gw = stubGateway();
    try {
      // started as `prime connect` starts it (the marker is in its environment, the device code on its stdin), with credentials planted in it
      const launch = codeMcpLaunch(`ws://127.0.0.1:${gw.port}`, { deviceId: "acme-dev", token: GATEWAY }, port, ["--token", LOCAL]);
      const command = ["bun", ENTRY, ...launch.command.slice(selfCommand().length)];
      const proc = Bun.spawn(command, { cwd: dir, env: { ...launch.env, HOME: dir, ...PLANTED, VISIBLE_SETTING: "kept" }, stdin: "pipe", stdout: "ignore", stderr: "ignore" });
      procs.push(proc);
      proc.stdin.write(launch.input);
      await proc.stdin.end();
      await waitReady(port, LOCAL);
      const env = await runEnv(port, LOCAL);
      for (const [name, value] of Object.entries(PLANTED)) {
        expect(Object.keys(env)).not.toContain(name);
        expect(Object.values(env)).not.toContain(value);
      }
      expect(Object.keys(env)).not.toContain(GATEWAY_TOKEN_STDIN_ENV);
      expect(Object.keys(env)).not.toContain("PRIME_VAULT_FILE");
      expect(Object.values(env).join("\n")).not.toContain(GATEWAY);
      expect(Object.values(env).join("\n")).not.toContain(LOCAL);
      // what is not prime's own is the user's, and reaches the code (a host's GITHUB_TOKEN, AWS_*): the documented limit
      expect(env.VISIBLE_SETTING).toBe("kept");
    } finally {
      await gw.stop();
    }
  }, 60_000);

  test("a device code on the standard input, or in a file, is in no argument and no environment block of the tool server, and the gateway still gets it", async () => {
    const visible = process.platform === "win32" ? false : await canSeeServer();
    const dir = scratch();
    const port = await freePort();
    const gw = stubGateway();
    try {
      const tokenFile = join(dir, "token");
      writeFileSync(tokenFile, LOCAL + "\n", { mode: 0o400 });
      // as `prime connect` launches it: the credential on the pipe; the local token from a file
      const launch = codeMcpLaunch(`ws://127.0.0.1:${gw.port}`, { deviceId: "acme-dev", token: GATEWAY }, port, ["--token-file", tokenFile]);
      const command = ["bun", ENTRY, ...launch.command.slice(selfCommand().length)];
      expect(launch.command.join(" ")).not.toContain(GATEWAY);
      expect(launch.command.join(" ")).not.toContain(LOCAL);
      expect(JSON.stringify(launch.env)).not.toContain(GATEWAY);
      const proc = Bun.spawn(command, { cwd: dir, env: { ...launch.env, HOME: dir }, stdin: "pipe", stdout: "ignore", stderr: "ignore" });
      procs.push(proc);
      proc.stdin.write(launch.input);
      await proc.stdin.end();
      await waitReady(port, LOCAL);
      await Promise.race([gw.registered, Bun.sleep(20_000)]);
      expect(gw.seen).toEqual([GATEWAY]);
      if (visible) {
        const view = await bash(port, LOCAL, dir, SELF_VIEW);
        expect(view).toContain("code-mcp");
        expect(view).not.toContain(GATEWAY);
        expect(view).not.toContain(LOCAL);
        expect(await bash(port, LOCAL, dir, "env")).not.toContain(GATEWAY);
      }
    } finally {
      await gw.stop();
    }
  }, 60_000);

  test("a credential that connect's command line gives is the one used: the standard input is the lowest layer", async () => {
    const dir = scratch();
    const port = await freePort();
    const gw = stubGateway();
    try {
      const launch = codeMcpLaunch(`ws://127.0.0.1:${gw.port}`, { deviceId: "acme-dev", token: GATEWAY }, port, ["--token", LOCAL, "--gateway-token", "explicit-VALUE-5"]);
      const command = ["bun", ENTRY, ...launch.command.slice(selfCommand().length)];
      const proc = Bun.spawn(command, { cwd: dir, env: { ...launch.env, HOME: dir }, stdin: "pipe", stdout: "ignore", stderr: "ignore" });
      procs.push(proc);
      proc.stdin.write(launch.input);
      await proc.stdin.end();
      await waitReady(port, LOCAL);
      await Promise.race([gw.registered, Bun.sleep(20_000)]);
      expect(gw.seen).toEqual(["explicit-VALUE-5"]);
    } finally {
      await gw.stop();
    }
  }, 60_000);
});

describe("the help of the tool server is what the entrypoint reads to know the image has token files", () => {
  test("it lists both options in the form the entrypoint looks for", () => {
    const r = Bun.spawnSync(["bun", ENTRY, "code-mcp", "--help"], { stdout: "pipe", stderr: "pipe", env: { ...process.env, HOME: tmpdir() }, timeout: 30_000 });
    const help = r.stdout.toString();
    expect(help).toContain("--token-file <path>");
    expect(help).toContain("--gateway-token-file <path>");
    // the entrypoint's test for the first must not be satisfied by the second alone
    expect(help.replace("--gateway-token-file <path>", "")).toContain("--token-file <path>");
  });

  test("a token file that cannot be read stops the server, and the script run bare refuses a file flag it did not read", () => {
    const dir = scratch();
    const missing = Bun.spawnSync(["bun", ENTRY, "code-mcp", "--port", "0", "--token-file", join(dir, "none")], { stdout: "pipe", stderr: "pipe", env: { ...process.env, HOME: dir }, timeout: 30_000 });
    expect(missing.exitCode).not.toBe(0);
    expect(missing.stderr.toString()).toContain("cannot read");
    const bare = Bun.spawnSync(["bun", join(import.meta.dir, "..", "src", "code-mcp.ts"), "--port", "0", "--token-file", join(dir, "none")], { stdout: "pipe", stderr: "pipe", timeout: 30_000 });
    expect(bare.exitCode).toBe(2);
    expect(bare.stderr.toString()).toContain("read by 'prime code-mcp'");
  });
});

describe.skipIf(process.platform === "win32")("the probes the tool server makes when it starts", () => {
  test("are started without prime's credentials: a `sh` on the path that records its environment sees none of the planted ones", async () => {
    const dir = scratch();
    const bin = join(dir, "bin");
    mkdirSync(bin);
    const log = join(dir, "probe-env.log");
    // The probe for the shell is `sh -c "command -v bash"`, found by the PATH it is started with.
    writeFileSync(join(bin, "sh"), `#!/bin/sh\n{ echo "--- sh $*"; env; } >> '${log}'\nexec /bin/sh "$@"\n`);
    chmodSync(join(bin, "sh"), 0o755);
    const port = await freePort();
    const proc = Bun.spawn(["bun", ENTRY, "code-mcp", "--port", String(port), "--bind", "127.0.0.1", "--token", LOCAL], {
      cwd: dir,
      env: { ...process.env, HOME: dir, PATH: bin + ":" + process.env.PATH, ...PLANTED, VISIBLE_SETTING: "kept" },
      stdout: "ignore",
      stderr: "ignore",
    });
    procs.push(proc);
    await waitReady(port, LOCAL);
    expect(existsSync(log)).toBe(true);
    const seen = readFileSync(log, "utf8");
    expect(seen).toContain("command -v bash");
    // the probes are not tool calls: ordinary variables are still there, the credentials are not
    expect(seen).toContain("VISIBLE_SETTING=kept");
    for (const [name, value] of Object.entries(PLANTED)) {
      expect(seen).not.toContain(name);
      expect(seen).not.toContain(value);
    }
  }, 60_000);
});

describe("the metadata copy of an overwrite", () => {
  // Its environment cannot be read from outside (it is `cp`, which ends at once), so this is a check of the source: it is given the same
  // list of variables as every other child, not the whole environment. (The run tool's environment is checked by running it, above.)
  test("is started with the allowlisted environment", () => {
    const text = readFileSync(join(import.meta.dir, "..", "src", "code-mcp.ts"), "utf8");
    expect(text).not.toMatch(/env:\s*process\.env\b/);
    expect(text).not.toMatch(/\.\.\.process\.env/);
    expect(text).toContain("env: buildChildEnv({ ...metadataPaths })");
    expect(text).toContain("withoutSecretEnv(base)");
  });
});
