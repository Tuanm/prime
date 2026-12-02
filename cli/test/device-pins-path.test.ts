// Where the device pins file is: PRIME_DEVICE_KEYS, else beside the config file.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { devicePinsPath } from "../src/device-pins.ts";

const NAMES = ["PRIME_DEVICE_KEYS", "PRIME_CONFIG"];
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const n of NAMES) {
    saved[n] = process.env[n];
    delete process.env[n];
  }
});
afterEach(() => {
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
