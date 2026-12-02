// Where the device pins file and the push store are: the env override, else beside the config file.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

import { parseArgs } from "../src/args.ts";
import { useConfigPath } from "../src/config.ts";
import { makeCtx } from "../src/context.ts";
import { checkDeviceKey, devicePinsPath, pinnedDeviceKey } from "../src/device-pins.ts";
import { pushHome } from "../src/fleet-push-store.ts";

const NAMES = ["PRIME_DEVICE_KEYS", "PRIME_CONFIG", "PRIME_PUSH_DIR"];
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  useConfigPath(undefined);
  for (const n of NAMES) {
    saved[n] = process.env[n];
    delete process.env[n];
  }
});
afterEach(() => {
  useConfigPath(undefined);
  for (const n of NAMES) {
    if (saved[n] === undefined) delete process.env[n];
    else process.env[n] = saved[n];
  }
});

test("with no override the file is ~/.prime/device-keys.json", () => {
  expect(devicePinsPath()).toBe(join(homedir(), ".prime", "device-keys.json"));
});

test("a scratch PRIME_CONFIG keeps its pins beside it, not in ~/.prime", () => {
  const dir = join(tmpdir(), "acme-scratch");
  process.env.PRIME_CONFIG = join(dir, "config.yaml");
  expect(devicePinsPath()).toBe(join(dir, "device-keys.json"));
});

test("a config under ~/.prime keeps the old path", () => {
  process.env.PRIME_CONFIG = join(homedir(), ".prime", "other.yaml");
  expect(devicePinsPath()).toBe(join(homedir(), ".prime", "device-keys.json"));
});

test("PRIME_DEVICE_KEYS wins over the config", () => {
  process.env.PRIME_CONFIG = join(tmpdir(), "acme-scratch", "config.yaml");
  process.env.PRIME_DEVICE_KEYS = ` ${join(tmpdir(), "acme-pins.json")} `;
  expect(devicePinsPath()).toBe(join(tmpdir(), "acme-pins.json"));
});

test("the push store (resume files, stat cache) is ~/.prime/push by default, beside a scratch config, and PRIME_PUSH_DIR wins", () => {
  expect(pushHome()).toBe(join(homedir(), ".prime", "push"));
  const dir = join(tmpdir(), "acme-scratch");
  process.env.PRIME_CONFIG = join(dir, "config.yaml");
  expect(pushHome()).toBe(join(dir, "push"));
  process.env.PRIME_CONFIG = join(homedir(), ".prime", "other.yaml");
  expect(pushHome()).toBe(join(homedir(), ".prime", "push"));
  process.env.PRIME_CONFIG = join(dir, "config.yaml");
  process.env.PRIME_PUSH_DIR = join(tmpdir(), "acme-push");
  expect(pushHome()).toBe(join(tmpdir(), "acme-push"));
});

// A user whose config was always somewhere else kept pins and the push store (with the secret K that names the chunks) in ~/.prime: they are not lost.
describe("a config that is not in ~/.prime, for a user who has files in ~/.prime", () => {
  let home: string;
  let scratch: string;
  let realHome: string | undefined;
  const cwd = process.cwd();
  beforeEach(() => {
    useConfigPath(undefined);
    realHome = process.env.HOME;
    home = realpathSync(mkdtempSync(join(tmpdir(), "acme-home-")));
    scratch = join(home, "elsewhere");
    process.env.HOME = home;
    mkdirSync(join(home, ".prime", "push"), { recursive: true, mode: 0o700 });
    // a config that exists elsewhere: the user's own, not a scratch directory made up for a run
    mkdirSync(scratch, { recursive: true });
    writeFileSync(join(scratch, "config.yaml"), "");
  });
  afterEach(() => {
    if (realHome === undefined) delete process.env.HOME;
    else process.env.HOME = realHome;
    process.chdir(cwd);
    rmSync(home, { recursive: true, force: true });
  });

  test("the pins of ~/.prime are copied once beside the config: the device stays pinned, and ~/.prime is never written", () => {
    const legacy = join(home, ".prime", "device-keys.json");
    const pub = Buffer.alloc(32, 7);
    checkDeviceKey("https://gw.acme.test", "laptop", pub, legacy);
    const before = readFileSync(legacy, "utf8");
    process.env.PRIME_CONFIG = join(scratch, "config.yaml");
    const path = devicePinsPath();
    expect(path).toBe(join(scratch, "device-keys.json"));
    // pinned already: a changed key is refused, it is not pinned afresh
    expect(pinnedDeviceKey("https://gw.acme.test", "laptop", path)).toBe(pub.toString("base64"));
    expect(checkDeviceKey("https://gw.acme.test", "laptop", Buffer.alloc(32, 9), path)).toBe("changed");
    // a new device is pinned in the new place only
    checkDeviceKey("https://gw.acme.test", "tablet", Buffer.alloc(32, 3), path);
    expect(readFileSync(legacy, "utf8")).toBe(before);
    expect(JSON.parse(readFileSync(path, "utf8"))["tablet@https://gw.acme.test"]).toBeDefined();
    // once it is there it is not copied again
    rmSync(legacy);
    expect(devicePinsPath()).toBe(path);
    expect(pinnedDeviceKey("https://gw.acme.test", "tablet", path)).toBeDefined();
  });

  test("with nothing in ~/.prime, or for a config in ~/.prime, nothing is copied", () => {
    rmSync(join(home, ".prime", "push"), { recursive: true });
    process.env.PRIME_CONFIG = join(scratch, "config.yaml");
    expect(existsSync(devicePinsPath())).toBe(false);
    expect(existsSync(pushHome())).toBe(false);
    writeFileSync(join(home, ".prime", "device-keys.json"), "{}\n");
    process.env.PRIME_CONFIG = join(home, ".prime", "config.yaml");
    expect(devicePinsPath()).toBe(join(home, ".prime", "device-keys.json"));
    expect(readdirSync(join(home, ".prime")).sort()).toEqual(["device-keys.json"]);
  });

  test("the push store (the secret K, the resume files) is copied once with its modes, and ~/.prime/push is never written", () => {
    const old = join(home, ".prime", "push");
    writeFileSync(join(old, "acme@0123456789abcdef.key"), "K".repeat(32), { mode: 0o600 });
    writeFileSync(join(old, "pppppppppppppppppppppp.json"), "{}", { mode: 0o600 });
    const names = readdirSync(old).sort();
    process.env.PRIME_CONFIG = join(scratch, "config.yaml");
    const dir = pushHome();
    expect(dir).toBe(join(scratch, "push"));
    expect(readdirSync(dir).sort()).toEqual(names);
    expect(readFileSync(join(dir, "acme@0123456789abcdef.key"), "utf8")).toBe("K".repeat(32));
    if (process.platform !== "win32") expect(statSync(join(dir, "acme@0123456789abcdef.key")).mode & 0o777).toBe(0o600);
    // what is written now is written beside the config
    writeFileSync(join(dir, "new.json"), "{}");
    expect(readdirSync(old).sort()).toEqual(names);
    // not copied again over what is there
    writeFileSync(join(dir, "acme@0123456789abcdef.key"), "other");
    expect(pushHome()).toBe(dir);
    expect(readFileSync(join(dir, "acme@0123456789abcdef.key"), "utf8")).toBe("other");
    expect(readdirSync(dir).filter((n) => n.includes("copy-"))).toEqual([]);
  });

  test("--config moves the files beside the config as PRIME_CONFIG does", () => {
    useConfigPath(join(scratch, "other.yaml"));
    expect(devicePinsPath()).toBe(join(scratch, "device-keys.json"));
    expect(pushHome()).toBe(join(scratch, "push"));
    useConfigPath(undefined);
    expect(devicePinsPath()).toBe(join(homedir(), ".prime", "device-keys.json"));
  });
});

describe("what is copied, and what is not", () => {
  let home: string;
  let scratch: string;
  let realHome: string | undefined;
  const cwd = process.cwd();
  beforeEach(() => {
    useConfigPath(undefined);
    for (const n of NAMES) delete process.env[n];
    realHome = process.env.HOME;
    home = realpathSync(mkdtempSync(join(tmpdir(), "acme-home-")));
    scratch = join(home, "elsewhere");
    process.env.HOME = home;
    mkdirSync(join(home, ".prime", "push"), { recursive: true, mode: 0o755 });
    writeFileSync(join(home, ".prime", "device-keys.json"), '{"laptop@https://gw.acme.test":"AAAA"}\n', { mode: 0o644 });
    writeFileSync(join(home, ".prime", "push", "acme@0123456789abcdef.key"), "K", { mode: 0o644 });
    mkdirSync(scratch, { recursive: true });
  });
  afterEach(() => {
    useConfigPath(undefined);
    process.chdir(cwd);
    if (realHome === undefined) delete process.env.HOME;
    else process.env.HOME = realHome;
    rmSync(home, { recursive: true, force: true });
  });

  test("a config that is not there (a scratch directory made up for a run) gets nothing: not the pins, not the push store, not a marker", () => {
    process.env.PRIME_CONFIG = join(scratch, "config.yaml");
    expect(devicePinsPath()).toBe(join(scratch, "device-keys.json"));
    expect(pushHome()).toBe(join(scratch, "push"));
    expect(readdirSync(scratch)).toEqual([]);
  });

  test("what is copied is for its owner only, whatever the modes were", () => {
    if (process.platform === "win32") return;
    writeFileSync(join(scratch, "config.yaml"), "");
    process.env.PRIME_CONFIG = join(scratch, "config.yaml");
    const pins = devicePinsPath();
    const store = pushHome();
    expect(statSync(pins).mode & 0o777).toBe(0o600);
    expect(statSync(store).mode & 0o777).toBe(0o700);
    expect(statSync(join(store, "acme@0123456789abcdef.key")).mode & 0o777).toBe(0o600);
  });

  test("the copy does not follow a link: what one points at is not chmodded", () => {
    if (process.platform === "win32") return;
    const outside = join(home, "outside.txt");
    writeFileSync(outside, "x", { mode: 0o644 });
    symlinkSync(outside, join(home, ".prime", "push", "link"));
    writeFileSync(join(scratch, "config.yaml"), "");
    process.env.PRIME_CONFIG = join(scratch, "config.yaml");
    pushHome();
    expect(statSync(outside).mode & 0o777).toBe(0o644);
  });

  test("deleting the copy does not bring the old pins back: a marker records that it was made", () => {
    writeFileSync(join(scratch, "config.yaml"), "");
    process.env.PRIME_CONFIG = join(scratch, "config.yaml");
    const pins = devicePinsPath();
    expect(existsSync(pins)).toBe(true);
    expect(existsSync(`${pins}.migrated`)).toBe(true);
    rmSync(pins);
    expect(devicePinsPath()).toBe(pins);
    expect(existsSync(pins)).toBe(false);
    rmSync(pushHome(), { recursive: true });
    expect(existsSync(pushHome())).toBe(false);
  });

  test("a relative config path is made absolute first: the copy goes to where the config is, never into whatever directory the command runs in", () => {
    const cwdDir = join(home, "work");
    mkdirSync(cwdDir, { recursive: true });
    process.chdir(cwdDir);
    // no config file at that path: nothing is copied into the directory the command runs in
    process.env.PRIME_CONFIG = "x.yaml";
    expect(isAbsolute(devicePinsPath())).toBe(true);
    expect(devicePinsPath()).toBe(join(realpathSync(cwdDir), "device-keys.json"));
    expect(readdirSync(cwdDir)).toEqual([]);
    // a config file there: it is the config's own directory, and the path is absolute
    writeFileSync(join(cwdDir, "x.yaml"), "");
    expect(isAbsolute(pushHome())).toBe(true);
    expect(readdirSync(pushHome()).sort()).toEqual(["acme@0123456789abcdef.key"]);
  });

  test("a copy that fails says so on stderr, leaves nothing half made, and starts empty", () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    writeFileSync(join(scratch, "config.yaml"), "");
    process.env.PRIME_CONFIG = join(scratch, "config.yaml");
    chmodSync(join(home, ".prime", "device-keys.json"), 0o000);
    const lines: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((text: string) => (lines.push(String(text)), true)) as typeof process.stderr.write;
    try {
      expect(devicePinsPath()).toBe(join(scratch, "device-keys.json"));
    } finally {
      process.stderr.write = write;
      chmodSync(join(home, ".prime", "device-keys.json"), 0o600);
    }
    expect(lines.join("")).toMatch(/could not copy .*device-keys\.json.*each device is pinned afresh/);
    expect(readdirSync(scratch).sort()).toEqual(["config.yaml"]);
  });

  test("--config given to a command (makeCtx) moves the files as PRIME_CONFIG does, and a command without it puts them back", () => {
    writeFileSync(join(scratch, "other.yaml"), "");
    makeCtx(parseArgs(["--config", join(scratch, "other.yaml")], []));
    expect(devicePinsPath()).toBe(join(scratch, "device-keys.json"));
    expect(pushHome()).toBe(join(scratch, "push"));
    makeCtx(parseArgs([], []));
    expect(devicePinsPath()).toBe(join(homedir(), ".prime", "device-keys.json"));
  });
});
