// Where the device pins file and the push store are: the env override, else beside the config file.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { useConfigPath } from "../src/config.ts";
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
  beforeEach(() => {
    useConfigPath(undefined);
    realHome = process.env.HOME;
    home = realpathSync(mkdtempSync(join(tmpdir(), "acme-home-")));
    scratch = join(home, "elsewhere");
    process.env.HOME = home;
    mkdirSync(join(home, ".prime", "push"), { recursive: true, mode: 0o700 });
  });
  afterEach(() => {
    if (realHome === undefined) delete process.env.HOME;
    else process.env.HOME = realHome;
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
