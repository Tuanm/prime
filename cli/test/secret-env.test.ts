// Credentials are handed to the tool server in a file or on a pipe, and no child of it is given one in its environment.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { effectiveCodeMcpArgv, resolveSecretFlags } from "../src/code-mcp-host.ts";
import { emptyConfig, saveConfig } from "../src/config.ts";
import { runForeground } from "../src/connect.ts";
import { CODE_MCP_OPTIONS, mergeOptions, parseCodeMcpArgs, toCodeMcpArgv } from "../src/code-mcp-options.ts";
import { SECRET_ENV_NAMES, isSecretEnvName, readSecretFile, secretFromText, withoutSecretEnv } from "../src/secret-env.ts";
import { applyTestTimeout } from "./setup";

applyTestTimeout();

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "prime-secret-env-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const noStdin = async (): Promise<string> => {
  throw new Error("the standard input was read");
};

describe("which variables hold a credential", () => {
  test("every variable the CLI reads a credential from is one, by name or by pattern", () => {
    for (const name of [
      "PRIME_CHILD_DEVICE_TOKEN", "PRIME_SPACE_TOKEN", "PRIME_DEVICE_TOKEN", "PRIME_GATEWAY_TOKEN", "PRIME_FLEET_OPERATOR_TOKEN",
      "PRIME_WITNESS_ADMIN_TOKEN", "PRIME_VAULT_KEY", "PRIME_VAULT_KEY_FILE", "PRIME_VAULT_FILE", "PRIME_CALLER_KEY", "PRIME_FLEET_OWNER_KEY",
      "PRIME_FLEET_WITNESS_ADMIN_FILE",
    ]) {
      expect(SECRET_ENV_NAMES).toContain(name);
      expect(isSecretEnvName(name)).toBe(true);
    }
    // a name nobody listed, but that is named like a credential
    expect(isSecretEnvName("PRIME_NEW_API_TOKEN")).toBe(true);
    expect(isSecretEnvName("PRIME_SOMETHING_SECRET")).toBe(true);
    expect(isSecretEnvName("prime_child_device_token")).toBe(true);
  });

  test("ordinary variables are not", () => {
    for (const name of ["PATH", "HOME", "PRIME_DEVICE_KEYS", "PRIME_FLEET_SECRET_GATE", "PRIME_SPACE", "PRIME_CONFIG", "PRIME_TIMEOUT_MS", "PRIME_GATEWAY_URL", "NODE_USE_SYSTEM_CA", "TOKENIZER_HOME"]) {
      expect(isSecretEnvName(name)).toBe(false);
    }
  });

  test("an environment is copied without the credentials and without undefined values", () => {
    const env = withoutSecretEnv({ PATH: "/bin", PRIME_CHILD_DEVICE_TOKEN: "gw", PRIME_SPACE_TOKEN: "sp", PRIME_CALLER_KEY: "/k", PRIME_VAULT_FILE: "/v", HOME: "/h", GONE: undefined });
    expect(env).toEqual({ PATH: "/bin", HOME: "/h" });
  });
});

describe("a secret file", () => {
  test("is read as one value without its line break", () => {
    const file = join(dir, "t");
    writeFileSync(file, "abc123\n", { mode: 0o400 });
    expect(readSecretFile(file)).toBe("abc123");
    const crlf = join(dir, "u");
    writeFileSync(crlf, "abc123\r\n");
    expect(readSecretFile(crlf)).toBe("abc123");
  });

  test("a file that is missing, empty or not a single line is an error, never an empty token", () => {
    expect(() => readSecretFile(join(dir, "none"))).toThrow(/cannot read/);
    const file = join(dir, "t");
    writeFileSync(file, "\n");
    expect(() => readSecretFile(file)).toThrow(/empty/);
    expect(() => secretFromText("a\nb\n", "x")).toThrow(/single line/);
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("an unreadable file is an error that names the file", () => {
    const file = join(dir, "t");
    writeFileSync(file, "abc");
    chmodSync(file, 0o000);
    expect(() => readSecretFile(file)).toThrow(/cannot read .*t: EACCES/);
  });
});

describe("--token-file and --gateway-token-file", () => {
  test("are options of code-mcp, so the help, the config and the command line know them", () => {
    expect(CODE_MCP_OPTIONS["token-file"]).toBe("string");
    expect(CODE_MCP_OPTIONS["gateway-token-file"]).toBe("string");
    expect(toCodeMcpArgv(parseCodeMcpArgs(["--token-file", "/run/prime/token"]).options)).toEqual(["--token-file", "/run/prime/token"]);
  });

  test("each is replaced by the flag it stands for, with the file's value, in both spellings", async () => {
    const a = join(dir, "a");
    const b = join(dir, "b");
    writeFileSync(a, "local-secret\n");
    writeFileSync(b, "gateway-secret\n");
    expect(await resolveSecretFlags(["--bind", "0.0.0.0", "--token-file", a, `--gateway-token-file=${b}`, "--port", "7777"], noStdin)).toEqual([
      "--bind", "0.0.0.0", "--token", "local-secret", "--gateway-token", "gateway-secret", "--port", "7777",
    ]);
    expect(await resolveSecretFlags(["--port", "1"], noStdin)).toEqual(["--port", "1"]);
  });

  test("- reads the standard input, once", async () => {
    expect(await resolveSecretFlags(["--gateway-token-file", "-", "--id", "d"], async () => "from-pipe\n")).toEqual(["--gateway-token", "from-pipe", "--id", "d"]);
    await expect(resolveSecretFlags(["--token-file", "-", "--gateway-token-file", "-"], async () => "x\n")).rejects.toThrow(/only one credential/);
    await expect(resolveSecretFlags(["--token-file", "-"], async () => "")).rejects.toThrow(/empty/);
  });

  test("a file flag with no path, or with a file that cannot be read, is refused: the server never starts with no token", async () => {
    await expect(resolveSecretFlags(["--token-file"], noStdin)).rejects.toThrow(/needs a path/);
    await expect(resolveSecretFlags(["--token-file", "--port", "1"], noStdin)).rejects.toThrow(/needs a path/);
    await expect(resolveSecretFlags(["--token-file", join(dir, "none")], noStdin)).rejects.toThrow(/cannot read/);
  });

  test("given with its plain flag in one command line, the file is the one used (no error), in either order and spelling", async () => {
    const a = join(dir, "a");
    writeFileSync(a, "from-file\n");
    expect(await resolveSecretFlags(["--token", "plain", "--token-file", a, "--port", "1"], noStdin)).toEqual(["--token", "from-file", "--port", "1"]);
    expect(await resolveSecretFlags(["--token-file", a, "--token=plain"], noStdin)).toEqual(["--token", "from-file"]);
    expect(await resolveSecretFlags(["--gateway-token", "plain", `--gateway-token-file=${a}`, "--token", "other"], noStdin)).toEqual(["--gateway-token", "from-file", "--token", "other"]);
  });
});

describe("a credential and its file form across the config, the service overrides and the command line", () => {
  test("a later layer replaces the other spelling of an earlier one: the command line wins over the config, whichever form each uses", () => {
    expect(toCodeMcpArgv(mergeOptions({ token: "config-secret", port: "1" }, {}, { "token-file": "/f" }))).toEqual(["--port", "1", "--token-file", "/f"]);
    expect(toCodeMcpArgv(mergeOptions({ "token-file": "/config-f" }, {}, { token: "cli-secret" }))).toEqual(["--token", "cli-secret"]);
    expect(toCodeMcpArgv(mergeOptions({ "gateway-token": "g" }, { "gateway-token-file": "/o" }, {}))).toEqual(["--gateway-token-file", "/o"]);
    expect(toCodeMcpArgv(mergeOptions({ "gateway-token-file": "/o" }, {}, { "gateway-token": "x" }))).toEqual(["--gateway-token", "x"]);
  });

  test("a config with a token and a --token-file on the command line (or the other way round) starts: the command line wins, not an error", async () => {
    const file = join(dir, "t");
    writeFileSync(file, "file-secret\n");
    const config = join(dir, "config.yaml");
    const c = emptyConfig();
    c.codeMcp = { token: "config-secret", "gateway-token": "config-gw" };
    saveConfig(config, c);
    const viaFile = effectiveCodeMcpArgv(["--token-file", file, "--gateway-token-file", file], { service: false }, config).argv;
    expect(viaFile).not.toContain("--token");
    expect(await resolveSecretFlags(viaFile, noStdin)).toEqual(["--token", "file-secret", "--gateway-token", "file-secret"]);
    const c2 = emptyConfig();
    c2.codeMcp = { "token-file": file };
    saveConfig(config, c2);
    const viaValue = effectiveCodeMcpArgv(["--token", "cli-secret"], { service: false }, config).argv;
    expect(await resolveSecretFlags(viaValue, noStdin)).toEqual(["--token", "cli-secret"]);
  });

  test("a layer that does not mention either leaves the earlier one alone, and the two settings are separate", () => {
    expect(toCodeMcpArgv(mergeOptions({ token: "t", "gateway-token": "g" }, { port: "2" }))).toEqual(toCodeMcpArgv({ port: "2", token: "t", "gateway-token": "g" }));
    expect(toCodeMcpArgv(mergeOptions({ token: "t", "gateway-token": "g" }, { "token-file": "/f" }))).toEqual(toCodeMcpArgv({ "token-file": "/f", "gateway-token": "g" }));
  });
});

describe("prime connect's child", () => {
  const BUN = process.execPath;

  test("is given the credential on a pipe that is closed after it, and exits with its own code", async () => {
    const out = join(dir, "got");
    // the child reads its standard input to the end (which only comes when the pipe is closed) and writes what it read
    const code = await runForeground([BUN, "-e", 'await Bun.write(process.env.OUT, await Bun.stdin.text()); process.exit(3)'], { ...process.env, OUT: out }, "pipe-secret\n");
    expect(code).toBe(3);
    expect(readFileSync(out, "utf8")).toBe("pipe-secret\n");
  });

  test("a child that ends before it reads is not a crash of connect", async () => {
    expect(await runForeground([BUN, "-e", "process.exit(4)"], { ...process.env }, "x".repeat(200_000))).toBe(4);
  });
});
